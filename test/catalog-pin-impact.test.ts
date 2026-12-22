import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { asLocalAdapter, type AdapterCatalogCandidate, type CatalogModel } from "@seam/adapters";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { SessionRouter } from "../packages/core/src/core/session-router.js";
import { ModelCatalogService } from "../packages/core/src/core/model-catalog/service.js";
import { ModelCatalogStore, type StoredCatalogSnapshot } from "../packages/core/src/core/model-catalog/store.js";
import { catalogPinImpact, catalogPinReferences, type CatalogPinReference } from "../packages/core/src/core/model-catalog/pin-impact.js";
import type { Config } from "../packages/core/src/config.js";
import type { Preset } from "../packages/core/src/core/types.js";
import type { ScheduledPrompt } from "../packages/core/src/core/scheduled-prompts/types.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

const logger = pino({ level: "silent" }) as any;
const binding = { agentId: "fixture", location: "local" };
const profiles = ["fixture", "other"].map(id => asLocalAdapter({
  id, defaultModel: "old", spawn: () => { throw new Error("no provider fixture"); },
}));
const seed = fixtureModelCatalog(profiles).models(binding)[0]!;
function model(id: string, over: Partial<CatalogModel> = {}): CatalogModel {
  return { ...seed, id, runtimeId: id, displayName: id, aliases: [],
    bindings: seed.bindings.map(row => ({ ...row, model: id, rawModel: id })), ...over };
}
function snapshot(ids: string[], generation: number): StoredCatalogSnapshot {
  const candidate: AdapterCatalogCandidate = {
    schemaVersion: 1, scope: { fingerprint: "f".repeat(64), provider: "fixture" },
    models: ids.map((id, i) => model(id, { default: i === 0 })), source: "fixture", adapterVersion: 1,
    fetchedAt: "2026-12-22T00:00:00.000Z",
  };
  return { generation, candidate, scopeKey: "fixture", checksum: String(generation), publishedAt: candidate.fetchedAt };
}
const pin: CatalogPinReference = { kind: "thread", id: "thread-a", ...binding, model: "old", source: "thread preset" };
const event = () => ({ binding, previous: snapshot(["old", "new"], 1), snapshot: snapshot(["new"], 2) });

describe("catalog publication pin impact", () => {
  it("reports known removed pins only on the matching agent and host", () => {
    const report = catalogPinImpact(event(), () => [pin,
      { ...pin, id: "manual", model: "custom-unlisted" },
      { ...pin, id: "other-agent", agentId: "other" },
      { ...pin, id: "other-host", location: "remote" },
      { ...pin, id: "follows-default", model: "default" },
    ]);
    expect(report).toMatchObject({ binding: "fixture@local", previousGeneration: 1, generation: 2,
      affectedReferences: 1, affectedModels: ["old"], references: [expect.objectContaining({ id: "thread-a" })] });
  });

  it("does not scan pins on first publication, another scope, or an additive update", () => {
    const read = vi.fn(() => [pin]);
    expect(catalogPinImpact({ binding, snapshot: snapshot(["new"], 1) }, read)).toBeNull();
    const changed = event();
    changed.snapshot.candidate.scope.fingerprint = "e".repeat(64);
    expect(catalogPinImpact(changed, read)).toBeNull();
    expect(catalogPinImpact({ ...event(), snapshot: snapshot(["old", "new", "extra"], 2) }, read)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("includes peers only when publication identifies their shared operational scope", () => {
    const shared = { ...event(), affectedBindings: [binding, { ...binding, location: "shared-peer" }] };
    const report = catalogPinImpact(shared, () => [
      { ...pin, id: "shared", location: "shared-peer" },
      { ...pin, id: "independent", location: "another-host" },
    ])!;
    expect(report.references.map(ref => ref.id)).toEqual(["shared"]);
  });

  it("honors aliases, reports a removed known alias, and reports explicit retirement once", () => {
    const aliased = event();
    aliased.snapshot.candidate.models[0]!.aliases = ["old"];
    expect(catalogPinImpact(aliased, () => [pin])).toBeNull();
    const removedAlias = { ...event(), snapshot: snapshot(["old", "new"], 2) };
    removedAlias.previous.candidate.models[0]!.aliases = ["old-alias"];
    expect(catalogPinImpact(removedAlias, () => [{ ...pin, model: "old-alias" }])?.affectedReferences).toBe(1);
    const retired = event();
    retired.snapshot.candidate.models.push(model("old", { lifecycle: "retired", default: false }));
    expect(catalogPinImpact(retired, () => [pin])?.affectedReferences).toBe(1);
    expect(catalogPinImpact({ ...retired, previous: retired.snapshot }, () => [pin])).toBeNull();
  });

  it("bounds rendered references while retaining the complete count", () => {
    const report = catalogPinImpact(event(), () => Array.from({ length: 101 }, (_, i) => ({ ...pin, id: String(i) })))!;
    expect(report.affectedReferences).toBe(101);
    expect(report.references).toHaveLength(100);
    expect(report.omittedReferences).toBe(1);
  });

  it("reads normal effective settings without mutating sessions, schedules or presets", () => {
    const store = new SessionStore(":memory:");
    try {
      const config: Pick<Config, "threadPresets" | "channelPresets" | "REPOS_ROOT" | "DEFAULT_AGENT"> = {
        REPOS_ROOT: process.cwd(), DEFAULT_AGENT: "fixture", channelPresets: new Map(),
        threadPresets: new Map([
          ["masked", { model: { value: "new" } }],
          ["effective", { model: { value: "old" } }],
          ["dormant", { agent: { value: "fixture" }, model: { value: "old" } }],
        ]),
      };
      const router = new SessionRouter({ logger, store, profiles, modelCatalog: fixtureModelCatalog(profiles),
        defaultAgentId: "fixture", defaultModel: "new", defaultCwd: process.cwd(), ...config });
      for (const id of ["masked", "effective", "canary"]) {
        const record = router.ensureSessionRecord({ platform: "discord", channelRef: id, parentRef: "project", cwd: process.cwd() });
        store.upsert({ ...record, configJson: JSON.stringify({ model: id === "effective" ? "new" : "old",
          ...(id === "canary" ? { role: "canary" } : {}) }) });
      }
      const preset: Preset = { id: "preset", name: "fixture", projectRef: "project", description: null,
        agentId: "fixture", model: "old", effort: null, repoPath: null, instructions: "PRIVATE_INSTRUCTIONS",
        role: null, disableThreadPrefix: null, permission: null, toolsAllow: null, toolsExclude: null,
        statusCardStyle: null, createdBy: "fixture", createdUtc: "now", updatedUtc: "now" };
      store.upsertPreset(preset);
      const schedule: ScheduledPrompt = { id: "schedule", platform: "discord", channelRef: "masked", parentRef: "project",
        name: "fixture", promptText: "PRIVATE_PROMPT", cron: "0 0 * * *", timezone: "UTC", model: "old", cwd: null,
        targetChannel: null, outputType: "card", sessionMode: "isolated", catchupSeconds: 0, enabled: true,
        legacyAttachmentCount: 0, createdBy: "fixture", createdUtc: "now", updatedUtc: "now", lastRunUtc: null,
        lastStatus: null, nextRunUtc: null, pinnedSessionId: null };
      store.upsertScheduled(schedule);
      store.upsertScheduled({ ...schedule, id: "live", sessionMode: "live" });
      store.upsertScheduled({ ...schedule, id: "disabled", enabled: false });
      const before = JSON.stringify([store.listSessionsUncapped(), store.listPresets(), store.listAllScheduled()]);
      const report = catalogPinImpact(event(), () => catalogPinReferences({ store, router, config }))!;
      expect(report.references.map(ref => ref.id)).toEqual(expect.arrayContaining([
        "discord:effective", "discord:canary", "dormant", "preset", "schedule",
      ]));
      expect(report.references.some(ref => ["discord:masked", "live", "disabled"].includes(ref.id))).toBe(false);
      expect(report.references.find(ref => ref.id === "discord:canary")?.kind).toBe("canary");
      expect(JSON.stringify(report)).not.toMatch(/PRIVATE_INSTRUCTIONS|PRIVATE_PROMPT/);
      expect(JSON.stringify([store.listSessionsUncapped(), store.listPresets(), store.listAllScheduled()])).toBe(before);
    } finally { store.close(); }
  });

  it("runs only after a confirmed publication, not quarantine, unchanged or failed refresh", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-pin-report-"));
    const store = new ModelCatalogStore(path.join(dir, "catalog.db"));
    let candidate = snapshot(["old", "new"], 1).candidate;
    let failed = false;
    const catalog = new ModelCatalogService({ store, logger, bindings: () => [binding],
      scope: () => candidate.scope, fetch: async () => { if (failed) throw new Error("fixture offline"); return candidate; } });
    const reports: unknown[] = [];
    catalog.onPublication(e => { const report = catalogPinImpact(e, () => [pin]); if (report) reports.push(report); });
    try {
      await catalog.refresh(binding, "manual");
      candidate = snapshot(["new"], 2).candidate;
      expect((await catalog.refresh(binding, "manual")).result).toBe("quarantined");
      expect(reports).toHaveLength(0);
      expect((await catalog.refresh(binding, "manual")).result).toBe("published");
      expect(reports).toHaveLength(1);
      await catalog.refresh(binding, "manual");
      failed = true;
      await catalog.refresh(binding, "manual");
      expect(reports).toHaveLength(1);
    } finally { catalog.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
