// AGY keeps a conversation in the folder it was started in (#1302).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pino } from "pino";
import { expect, it } from "vitest";
import { makeAgyProfile } from "@seam/adapters";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { createOrdinaryAgyFixture } from "./helpers/agy-runtime-fixture.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

const fixtures = fileURLToPath(new URL("./fixtures/agy-native-capabilities/", import.meta.url));
const logger = pino({ level: "silent" });
const MODEL = "fixture-native-model";

it.each(["agy", "agy-work"].flatMap(agent => ["save", "restart"].map(how => ({ agent, how }))))(
  "$agent starts a fresh conversation in a folder changed by a $how", async ({ agent, how }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seam-agy-folder-"));
    const moved = path.join(root, "moved");
    fs.mkdirSync(moved);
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
    const id = "discord:agy-thread";
    store.upsert({ id, platform: "discord", channelRef: "agy-thread", parentRef: null, agentId: agent,
      acpSessionId: "", repoPath: root, configJson: "{}", createdUtc: now, updatedUtc: now });
    const routers: SessionRouter[] = [];
    const makeRouter = () => {
      const router = new SessionRouter({ store, logger, profiles: [profile], modelCatalog: fixtureModelCatalog([profile]),
        defaultAgentId: agent, defaultModel: MODEL, defaultCwd: root });
      routers.push(router);
      return router;
    };
    try {
      let router = makeRouter();
      await router.getOrStartRuntime(store.get(id)!);
      const saved = store.get(id)!.acpSessionId;
      expect(saved).toBeTruthy();

      const before = router.describeConfig(store.get(id)!);
      if (how === "restart") await router.disposeAll();
      store.upsert({ ...store.get(id)!, repoPath: moved });
      if (how === "restart") router = makeRouter();
      else await router.applySavedRuntimeSelection(store.get(id)!, before);
      // The id is still saved, as AGY keeps it; only loading it shows the folder is wrong.
      expect(store.get(id)!.acpSessionId).toBe(saved);

      const notices: string[] = [];
      const orch = Object.assign(Object.create(Orchestrator.prototype), { store, router, logger,
        adapter: { sendMessage: async (_channel: unknown, text: string) => { notices.push(text); } } });
      const runtime = await orch.acquireRecordedRuntime(store.get(id)!, "agy-turn", saved);

      expect(store.get(id)!.acpSessionId).not.toBe(saved);
      expect(store.get(id)!.acpSessionId).toBe(runtime.getSessionInfo()?.sessionId);
      expect(notices).toEqual([expect.stringContaining("belongs to the old folder")]);
      expect(notices[0]).toContain(`belongs to cwd ${root}`);
    } finally {
      for (const router of routers) await router.disposeAll();
      store.close();
      managed.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
