import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CatalogModel } from "@seam/adapters";
import type { CatalogFleetBinding } from "../packages/core/src/core/model-catalog/service.js";
import type { MetadataSourceModel } from "../packages/core/src/core/model-metadata/types.js";
import { ModelIntelligenceManager } from "../packages/core/src/core/model-intelligence/manager.js";
import { ModelIntelligenceStore } from "../packages/core/src/core/model-intelligence/store.js";
import { matchArtificialAnalysis, matchCopilotPricing, type MatchableCatalogModel } from "../packages/core/src/core/model-intelligence/matching.js";
import { matchArtificialAnalysis as oldAa, matchCopilotPricing as oldPricing } from "./fixtures/model-intelligence-matching-before-1253.js";

const names = [
  ["gpt-6-astra", "GPT-6 Astra (max)"],
  ["gpt-6-astra-xhigh", "GPT-6 Astra (xhigh)"],
  ["gpt-6-astra-high", "GPT-6 Astra (high)"],
  ["gpt-6-astra-fast", "GPT-6 Astra Fast (high)"],
  ["gpt-6-astra-preview", "GPT-6 Astra Preview (max)"],
  ["gpt-6-astra-pro", "GPT-6 Astra Pro (ultra)"],
  ["gemini-3-8-flash-low", "Gemini 3.8 Flash (low)"],
  ["gemini-3-8-flash-high", "Gemini 3.8 Flash (high)"],
  ["gemini-3-8-flash-new", "Gemini 3.8 Flash (future effort)"],
  ["claude-4-1-opus", "Claude Opus 4.1 (high)"],
  ["claude-4-5-sonnet", "Claude Sonnet 4.5 (high)"],
  ["claude-4-5-haiku", "Claude Haiku 4.5 (low)"],
  ["claude-opus-4-6-adaptive", "Claude Opus 4.6 (Adaptive Reasoning, Max Effort)"],
  ["claude-opus-4-6", "Claude Opus 4.6 (Non-reasoning, High Effort)"],
  ["claude-sonnet-4-6", "Claude Sonnet 4.6 (Non-reasoning, High Effort)"],
  ["claude-fable-5", "Claude Fable 5 (Adaptive Reasoning, Max Effort, Opus 4.8 Fallback)"],
  ["grok-4-6", "Grok 4.6 (high)"],
  ["grok-4-6", "Grok 4.6 (high)"], // An identical-name row must remain ambiguous.
  ["unicode-model", "Ｕｎｉｃｏｄｅ Model (high)"],
  ["multi-qualifier", "Multiple (high) Qualifiers (low)"],
  ["conflicting-effort", "Conflicting Effort (low, high effort)"],
];
const aa: MetadataSourceModel[] = names.map(([slug, name], i) => ({
  id: `source-${i}`, slug: slug!, name: name!, creator: null, releaseDate: null,
  intelligenceIndex: i, benchmarks: { coding: i }, pricing: null,
}));
const pricing = ["GPT 6 Astra", "GPT 6 Astra Fast", "Claude Opus 4.6", "Grok 4.6", "Grok 4.6"]
  .flatMap((modelName) => ["default", "long-context"].map((tier) => ({
    modelName, tier: tier as "default" | "long-context", inputRate: 1, outputRate: 5,
    cachedInputRate: null, cacheWriteRate: null,
  })));
const models: MatchableCatalogModel[] = [
  ...["gpt-6-astra", "gemini-3.8-flash", "claude-opus-4-1", "claude-sonnet-4-5", "claude-haiku-4-5",
    "claude-opus-4-6", "claude-opus-4-6-thinking", "claude-sonnet-4-6", "claude-fable-5", "grok-4.6",
    "unknown-model", "unicode-model", "multi-qualifier", "conflicting-effort"].flatMap((modelId) =>
    [[], ["low"], ["low", "medium", "high"], ["low", "high", "xhigh", "max", "ultra"]].flatMap((effortChoices) =>
      ["configOption", "modelBaked"].map((effortMechanism) => ({
        modelId, displayName: modelId.replaceAll("-", " "), effortChoices, effortMechanism,
      })))),
  { modelId: "opaque-runtime", displayName: "Friendly label", aliases: ["gpt-6-astra"], effortChoices: ["max"] },
  { modelId: "gpt-6-astra-high", displayName: "Baked effort", effortMechanism: "modelBaked" },
];

describe("prepared model intelligence sources", () => {
  it("preserves the old matches, candidates, ignored rows and effort decisions", () => {
    const statuses = new Set<string>();
    for (const rows of [aa, [...aa].reverse()]) {
      for (const model of models) {
        const expected = oldAa(model, rows);
        statuses.add(expected.status);
        expect(matchArtificialAnalysis(model, rows)).toEqual(expected);
        for (const tier of ["default", "long-context"] as const) {
          expect(matchCopilotPricing(model, pricing, tier)).toEqual(oldPricing(model, pricing, tier));
        }
      }
    }
    expect([...statuses].sort()).toEqual(["ambiguous", "matched", "no-source-record", "unresolved-effort"]);
  });

  it("normalizes each source name once across both builders and repeated bindings", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "seam-intelligence-preparation-"));
    const store = new ModelIntelligenceStore(path.join(dir, "seam.db"));
    const catalogModels: CatalogModel[] = models.slice(0, 16).map((model) => ({
      id: model.modelId, runtimeId: model.modelId, displayName: model.displayName,
      aliases: [...(model.aliases ?? [])], default: false, context: { native: null, maximum: null, effective: null },
      modalities: { input: ["text"], output: ["text"] }, visionMode: "none",
      availability: "available", lifecycle: "stable", serviceTiers: [],
      effort: { mechanism: "configOption", configId: "effort", selectionDefault: "high",
        choices: ["low", "high", "max"].map((id) => ({ id, raw: id })) },
      pricingCategory: null, compatibility: null, applicationMode: "live", bindings: [],
    }));
    const fleet: CatalogFleetBinding[] = Array.from({ length: 8 }, (_, host) => ({
      binding: { agentId: "copilot", location: `host-${host}` }, state: "ready",
      snapshot: { scopeKey: `scope-${host}`, generation: 1, checksum: `checksum-${host}`,
        publishedAt: "2026-12-22T00:00:00Z", candidate: { schemaVersion: 1,
          scope: { provider: "github-copilot", fingerprint: "a".repeat(64) },
          models: catalogModels, source: "test", adapterVersion: 1, fetchedAt: "2026-12-22T00:00:00Z" } },
    }));
    const manager = new ModelIntelligenceManager({ store,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      source: { name: "artificial-analysis", fetch: async () => aa }, fetchPricing: async () => pricing,
      getCatalog: () => fleet, scenario: { uncached_input_tokens: 8_000, cached_input_tokens: 0,
        cache_write_tokens: 0, output_tokens: 2_000, long_context_threshold_tokens: 200_000 },
    });
    const original = String.prototype.normalize;
    const counts = new Map<string, number>();
    const spy = vi.spyOn(String.prototype, "normalize").mockImplementation(function (this: string, form) {
      const value = String(this);
      counts.set(value, (counts.get(value) ?? 0) + 1);
      return original.call(this, form);
    });
    try {
      expect(await manager.refresh({ forceSources: true })).toMatchObject({ result: "published" });
      for (const name of new Set([...aa.map((row) => row.name), ...pricing.map((row) => row.modelName)])) {
        expect(counts.get(name), name).toBe(1);
      }
      expect(store.active()?.metadata.length).toBeGreaterThan(0);
      expect(store.active()?.values.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
      manager.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
