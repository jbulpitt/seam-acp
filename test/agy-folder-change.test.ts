// AGY keeps a conversation in the folder it was started in (#1302).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pino } from "pino";
import { afterEach, expect, it } from "vitest";
import { makeAgyProfile } from "@seam/adapters";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { createOrdinaryAgyFixture } from "./helpers/agy-runtime-fixture.js";
import { localBridgeWiring } from "./local-bridge-fixture.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

const fixtures = fileURLToPath(new URL("./fixtures/agy-native-capabilities/", import.meta.url));
const logger = pino({ level: "silent" });
const MODEL = "fixture-native-model";
const ID = "discord:agy-thread";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

/** A saved AGY conversation in `folder`, run by the real adapter behind the bridge's spawn. */
async function fixture(agent: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "seam-agy-folder-"));
  const folder = path.join(root, "thread"), workspace = path.join(root, "workspace");
  for (const dir of [folder, workspace]) fs.mkdirSync(dir);
  const managed = createOrdinaryAgyFixture({
    source: path.join(fixtures, "fake-native-agy.mjs"),
    version: "agy fixture 1.1.28",
    cwd: root,
    environment: {
      SEAM_AGY_CAPABILITY_FIXTURE_DIR: fixtures,
      SEAM_AGY_CAPABILITY_INVOCATIONS: path.join(root, "invocations.jsonl"),
    },
  });
  const profile = makeAgyProfile({ id: agent, runtime: managed.runtime, dataDir: root, defaultModel: MODEL,
    initialSettingsFile: path.join(root, "settings.json"), exposeGlobalStaging: false });
  const store = new SessionStore(path.join(root, "sessions.db"));
  const now = new Date().toISOString();
  store.upsert({ id: ID, platform: "discord", channelRef: "agy-thread", parentRef: null, agentId: agent,
    acpSessionId: "", repoPath: folder, configJson: "{}", createdUtc: now, updatedUtc: now });
  const routers: SessionRouter[] = [];
  const makeRouter = () => {
    const router = new SessionRouter({ store, logger, profiles: [profile], modelCatalog: fixtureModelCatalog([profile]),
      defaultAgentId: agent, defaultModel: MODEL, defaultCwd: root,
      // As the bridge reports it: the harness is what keeps a renamed agent's id through a save.
      profileMetadata: () => ({ displayName: agent, defaultModel: MODEL, sessionManagement: null, harness: "agy" }),
      seamMcp: localBridgeWiring(profile, workspace) });
    routers.push(router);
    return router;
  };
  const notices: string[] = [];
  /** What a message does with a saved conversation. */
  const resume = (router: SessionRouter) => {
    const orch = Object.assign(Object.create(Orchestrator.prototype), { store, router, logger,
      adapter: { sendMessage: async (_channel: unknown, text: string) => { notices.push(text); } } });
    return orch.acquireRecordedRuntime(store.get(ID)!, "agy-turn", store.get(ID)!.acpSessionId);
  };
  cleanups.push(async () => {
    for (const router of routers) await router.disposeAll();
    store.close();
    managed.cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const first = makeRouter();
  await first.getOrStartRuntime(store.get(ID)!);
  const saved = store.get(ID)!.acpSessionId;
  expect(saved).toBeTruthy();
  return { root, folder, store, first, makeRouter, resume, saved, notices };
}

it.each(["agy", "agy-work"].flatMap(agent => ["save", "restart"].map(how => ({ agent, how }))))(
  "$agent starts a fresh conversation in a folder changed by a $how", async ({ agent, how }) => {
    const f = await fixture(agent);
    const moved = path.join(f.root, "moved");
    fs.mkdirSync(moved);
    let router = f.first;
    const before = router.describeConfig(f.store.get(ID)!);
    if (how === "restart") await router.disposeAll();
    f.store.upsert({ ...f.store.get(ID)!, repoPath: moved });
    // What a proposal card warns about before Apply.
    expect(router.startsNewConversation(before, router.describeConfig(f.store.get(ID)!))).toBe(true);
    if (how === "restart") router = f.makeRouter();
    else await router.applySavedRuntimeSelection(f.store.get(ID)!, before);
    // The id is still saved, as AGY keeps it; only loading it shows the folder is wrong.
    expect(f.store.get(ID)!.acpSessionId).toBe(f.saved);

    const runtime = await f.resume(router);

    expect(f.store.get(ID)!.acpSessionId).not.toBe(f.saved);
    expect(f.store.get(ID)!.acpSessionId).toBe(runtime.getSessionInfo()?.sessionId);
    expect(f.notices).toEqual([expect.stringContaining("belongs to the old folder")]);
    expect(f.notices[0]).toContain(`belongs to cwd ${f.folder}`);
  }, 30_000);

it.each(["agy", "agy-work"])("%s keeps its conversation while its folder is missing on the host", async agent => {
  const f = await fixture(agent);
  await f.first.disposeAll();
  fs.renameSync(f.folder, `${f.folder}.away`);

  await expect(f.resume(f.makeRouter())).rejects.toThrow("isn't on this host right now");
  expect(f.store.get(ID)!.acpSessionId).toBe(f.saved);
  expect(f.notices).toEqual([]);

  fs.renameSync(`${f.folder}.away`, f.folder);
  const runtime = await f.resume(f.makeRouter());
  expect(runtime.getSessionInfo()?.sessionId).toBe(f.saved);
  expect(f.store.get(ID)!.acpSessionId).toBe(f.saved);
}, 30_000);
