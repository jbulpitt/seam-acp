import { describe, expect, it } from "vitest";
import type { AgentAdapter } from "@seam/adapters";
import { typedModelWarnings } from "../packages/core/src/core/model-catalog/typed-model-advice.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { passthroughCatalog } from "./catalog-passthrough-fixture.js";

const profiles = [
  { id: "agy", defaultModel: "gemini-helium-high", staticModels: [
    "gemini-helium-high", "gemini-helium-medium", "gemini-helium-low",
  ].map(modelId => ({ modelId, name: modelId })) },
  { id: "claude", defaultModel: "claude-opus-5-6", staticModels: [
    { modelId: "claude-opus-5-6", name: "Opus" },
  ] },
] as unknown as AgentAdapter[];
const fixture = fixtureModelCatalog(profiles);
const catalog = {
  models: (binding: { agentId: string; location: string }) => binding.location === "local" ? fixture.models(binding) : [],
  model: (binding: { agentId: string; location: string }, id: string) => binding.location === "local"
    ? fixture.model(binding, id === "helium" ? "gemini-helium-high" : id) : null,
};
const binding = { agentId: "agy", location: "local" };

describe("typed model advice", () => {
  it.each(["known", "Known-Alias", "default"])("does not warn for offered exact/alias/default selection %s", async id => {
    const h = await passthroughCatalog(true, "local");
    try {
      expect(typedModelWarnings(h.catalog, h.binding, id, "google-chat")).toEqual([]);
    } finally { h.close(); }
  });

  it("suggests the closest actual host offering for a typo without changing it", () => {
    const requested = "gemini-4-helium-high";
    const [warning] = typedModelWarnings(catalog, binding, requested, "google-chat");
    expect(warning).toContain('"gemini-4-helium-high" is not offered in the current catalog for agy@local');
    expect(warning).toContain("unverified");
    expect(warning).toContain("Closest offered models: `gemini-helium-high`");
    expect(warning).toContain("/model gemini-helium-high");
    expect(requested).toBe("gemini-4-helium-high");
  });

  it("does not borrow a model offered only by another agent", () => {
    const [warning] = typedModelWarnings(catalog, binding, "claude-opus-5-6", "discord");
    expect(warning).toContain('"claude-opus-5-6" is not offered');
    expect(warning!.split("Closest offered models:")[1]).not.toContain("claude-opus");
    expect(warning).toContain("/seam config model id:gemini-helium-");
  });

  it("states that an uncatalogued host cannot be checked without using another host's rows", () => {
    const [warning] = typedModelWarnings(catalog, { ...binding, location: "uncatalogued-host" }, "gemini-helium-high", "google-chat");
    expect(warning).toContain("no catalog is available for this host");
    expect(warning).toContain("unverified");
    expect(warning).not.toContain("not offered");
    expect(warning).not.toContain("Closest offered");
  });
});
