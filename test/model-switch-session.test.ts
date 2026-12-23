import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { catalogContentChecksum, makeAgyProfile, makeClaudeProfile, makeCodexProfile,
  type AdapterCatalogCandidate } from "@seam/adapters";
import { upgradeCatalogCandidate } from "../packages/adapters/src/model-catalog.js";
import { ModelCatalogService } from "../packages/core/src/core/model-catalog/service.js";
import { ModelCatalogStore } from "../packages/core/src/core/model-catalog/store.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { createOrdinaryAgyFixture } from "./helpers/agy-runtime-fixture.js";
import { localBridgeWiring } from "./local-bridge-fixture.js";
import type { Logger } from "../packages/core/src/lib/logger.js";

// Real adapter catalog sources: the shared fixture names its own mode, which hid #1342.
const logger = pino({ level: "silent" }) as unknown as Logger;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });
const temporary = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-model-switch-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const staticModels = [{ modelId: "one", name: "One" }, { modelId: "two", name: "Two" }];
const claude = () => makeClaudeProfile({ cliPath: "false", defaultModel: "one", staticModels }).catalog!.fetch();
const ollama = () => makeCodexProfile({ id: "ollama-cloud", provider: "ollama-cloud", cliPath: "false",
  defaultModel: "one", staticModels }).catalog!.fetch();

function agyFixture(dir: string) {
  const fixtureDir = fileURLToPath(new URL("./fixtures/agy-native-capabilities/", import.meta.url));
  const invocations = path.join(dir, "invocations.ndjson");
  const fixture = createOrdinaryAgyFixture({ source: path.join(fixtureDir, "fake-native-agy.mjs"), cwd: dir,
    environment: { SEAM_AGY_CAPABILITY_FIXTURE_DIR: fixtureDir, SEAM_AGY_CAPABILITY_INVOCATIONS: invocations } });
  cleanups.push(() => fixture.cleanup());
  const profile = makeAgyProfile({ runtime: fixture.runtime, dataDir: dir,
    defaultModel: "fixture-native-model", exposeGlobalStaging: false });
  return { profile, invocations };
}

const modes = (candidate: AdapterCatalogCandidate) => [...new Set(candidate.models.map(model => model.applicationMode))];
/** The same catalog as an adapter before version 5 wrote it. */
const older = (candidate: AdapterCatalogCandidate): AdapterCatalogCandidate => ({ ...candidate, adapterVersion: 4,
  models: candidate.models.map(model => ({ ...model, applicationMode: "freshSession" })) });

describe("each adapter names how a model change applies (#1342)", () => {
  it("claude and agy reload; a codex-harness profile starts fresh", async () => {
    expect(modes(await claude())).toEqual(["reload"]);
    expect(modes(await agyFixture(temporary()).profile.catalog.fetch())).toEqual(["reload"]);
    expect(modes(await ollama())).toEqual(["freshSession"]);
  });

  it.each([["claude", "reload"], ["ollama-cloud", "freshSession"]] as const)(
    "%s rows stored by an older build read as %s before any refresh", async (agentId, mode) => {
      const old = older(agentId === "claude" ? await claude() : await ollama());
      const store = new ModelCatalogStore(path.join(temporary(), "seam.db"));
      cleanups.push(() => store.close());
      const scopeKey = `binding:${agentId}@local`;
      const checksum = catalogContentChecksum(old);
      store.publish({ scopeKey, checksum, candidate: old, publishedAt: old.fetchedAt, observation: {
        bindingKey: `${agentId}@local`, agentId, location: "local", scopeKey, checksum, adapterVersion: 4,
        schemaVersion: old.schemaVersion, cliVersion: null, sourceVersion: null, source: old.source,
        fetchedAt: old.fetchedAt, drift: null } });
      const binding = { agentId, location: "local" };
      const catalog = new ModelCatalogService({ store, logger, bindings: () => [binding], fetch: async () => old });
      expect(catalog.model(binding, "two")?.applicationMode).toBe(mode);
    });

  it.each(["anthropic", "claude-compatible", "vertex", "google-antigravity", "google-cloud"])(
    "older %s rows read as reload", async provider => {
      const old = older(await claude());
      const row = upgradeCatalogCandidate({ ...old, scope: { ...old.scope, provider } });
      expect(modes(row!)).toEqual(["reload"]);
    });

  it("a fetch from an older bridge reads as reload", async () => {
    const old = older(await claude());
    const store = new ModelCatalogStore(path.join(temporary(), "seam.db"));
    cleanups.push(() => store.close());
    const binding = { agentId: "claude", location: "remote" };
    const catalog = new ModelCatalogService({ store, logger, bindings: () => [binding], fetch: async () => old });
    await catalog.refresh(binding);
    expect(catalog.model(binding, "two")?.applicationMode).toBe("reload");
  });
});

async function agyThread() {
  const dir = temporary();
  const { profile, invocations } = agyFixture(dir);
  const candidate = await profile.catalog.fetch();
  const db = path.join(dir, "seam.db");
  const catalogs = new ModelCatalogStore(db), sessions = new SessionStore(db);
  cleanups.push(() => { catalogs.close(); sessions.close(); });
  const binding = { agentId: "agy", location: "local" };
  const catalog = new ModelCatalogService({ store: catalogs, logger, bindings: () => [binding],
    scope: () => profile.catalog.scope(), fetch: async () => structuredClone(candidate) });
  await catalog.refresh(binding);
  const router = new SessionRouter({ logger, store: sessions, profiles: [profile], modelCatalog: catalog,
    defaultAgentId: "agy", defaultModel: "fixture-native-model", defaultCwd: dir, seamMcp: localBridgeWiring(profile) });
  cleanups.push(() => router.disposeAll());
  const id = router.ensureSessionRecord({ platform: "discord", channelRef: "thread", cwd: dir }).id;
  const record = () => sessions.get(id)!;
  const first = await router.getOrStartRuntime(record());
  await first.prompt("capability-turn-one"); await first.idle();
  const file = path.join(dir, "agy-sessions.json");
  const document = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const stored = () => document().sessions[record().acpSessionId];
  /** Save only a new model, then apply it the way every settings path does. */
  const switchModel = async (model: string) => {
    const before = router.describeConfig(record());
    sessions.upsert({ ...record(), configJson: sessions.writeConfig({ ...sessions.readConfig(record()), model }) });
    await router.transitionWhenIdle(id, () => router.applySavedRuntimeSelection(record(), before));
  };
  const lastTurn = () => fs.readFileSync(invocations, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .findLast(row => row.prompt?.includes("capability-turn-two"));
  return { router, record, first, file, document, stored, switchModel, lastTurn };
}

describe.sequential("an agy thread changes only its model", () => {
  const low = "fixture-native-model-low";
  const served = (turn: { args: string[] }) => turn.args[turn.args.indexOf("--model") + 1];

  it.each(["idle", "replying"] as const)("keeps its session and conversation when %s", async when => {
    const h = await agyThread();
    const session = h.record().acpSessionId, conversation = h.stored().cascadeId;
    expect(conversation).toBeTruthy();
    const running = when === "replying" ? h.first.prompt("capability-turn-one") : undefined;
    if (running) await vi.waitFor(() => expect(h.first.busy).toBe(true));
    await h.switchModel(low);
    if (running) { await running; await h.first.idle(); }

    const second = await h.router.getOrStartRuntime(h.record());
    expect(second).not.toBe(h.first);
    expect(second.getSessionInfo()?.sessionId).toBe(session);
    await second.prompt("capability-turn-two"); await second.idle();
    expect(h.record().acpSessionId).toBe(session);
    expect(h.stored()).toMatchObject({ cascadeId: conversation, modelId: low });
    expect(h.lastTurn().resumedConversation).toBe(conversation);
    expect(served(h.lastTurn())).toBe("Fixture Native Model (Low)");
  }, 45_000);

  it("can switch away from a stored model that left the catalog", async () => {
    const h = await agyThread();
    const session = h.record().acpSessionId, conversation = h.stored().cascadeId;
    const document = h.document();
    document.sessions[session].modelId = "fixture-retired-model";
    fs.writeFileSync(h.file, JSON.stringify(document));
    await h.switchModel(low);
    const second = await h.router.getOrStartRuntime(h.record());
    await second.prompt("capability-turn-two"); await second.idle();
    expect(h.record().acpSessionId).toBe(session);
    expect(h.stored()).toMatchObject({ cascadeId: conversation, modelId: low });
    expect(served(h.lastTurn())).toBe("Fixture Native Model (Low)");
  }, 45_000);
});
