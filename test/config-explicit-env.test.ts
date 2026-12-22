import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { loadConfig } from "../packages/core/src/config.js";

const fixture = Object.freeze({
  DISCORD_BOT_TOKEN: "fixture-token",
  DISCORD_ALLOWED_USER_IDS: "123",
  REPOS_ROOT: tmpdir(),
});

describe("#495 explicit config inputs", () => {
  it("uses fixture values/defaults and mutates neither the map nor process.env", () => {
    const before = JSON.stringify(process.env);
    const config = loadConfig({ env: fixture });
    expect(config.DISCORD_BOT_TOKEN).toBe("fixture-token");
    expect(config.DISCORD_ALLOWED_USER_IDS).toEqual(new Set(["123"]));
    expect(config.AGENT_LOCATION_DENY).toEqual([]);
    expect(config.DEFAULT_MODEL).toBe("gpt-6.1-sol");
    expect(config.CODEX_DEFAULT_MODEL).toBe("gpt-6.1-sol");
    expect(config.channelPresets.size).toBe(0);
    // Compare booleans, never dump the operator's environment on assertion failure.
    expect(JSON.stringify(process.env) === before).toBe(true);
    expect(Object.keys(fixture)).toHaveLength(3);
  });

  it("ignores retired settings left in deployment environments, even malformed values", () => {
    const retired = {
      CLAUDE_MODELS: "unused:model",
      COPILOT_CLI_PATH: "/unused/copilot",
      CLAUDE_MAX_THINKING_TOKENS: "not-a-number",
      AGY_CONVERSATIONS_DIR: "/unused/conversations",
      AGY_VISION_MODEL: "unused-model",
      ZAI_DEFAULT_MODEL: "unused-model",
      ZAI_MODELS: "unused:model",
      OLLAMA_CLOUD_CODEX_BASE_URL: "not-a-url",
      OLLAMA_CLOUD_DEFAULT_MODEL: "unused-model",
      OLLAMA_CLOUD_MODELS: "unused:model",
    };
    const warn = () => { throw new Error("retired settings must not disable a feature"); };
    const baseline = loadConfig({ env: fixture, warn });
    const config = loadConfig({ env: { ...fixture, ...retired }, warn });
    expect(config).toEqual(baseline);
    for (const key of Object.keys(retired)) expect(Object.hasOwn(config, key)).toBe(false);
  });

  it("preserves explicit Copilot and Codex model overrides", () => {
    const config = loadConfig({ env: {
      ...fixture,
      DEFAULT_MODEL: "copilot-override",
      CODEX_DEFAULT_MODEL: "codex-override",
    } });
    expect(config.DEFAULT_MODEL).toBe("copilot-override");
    expect(config.CODEX_DEFAULT_MODEL).toBe("codex-override");
  });

  it.each(["DISCORD_BOT_TOKEN", "DISCORD_ALLOWED_USER_IDS", "REPOS_ROOT"] as const)(
    "does not borrow a missing %s from ambient config", key => {
      const env: Record<string, string | undefined> = { ...fixture };
      delete env[key];
      expect(() => loadConfig({ env })).toThrow(key);
    });

  it("uses the explicit HOME even in diagnostics", () => {
    expect(() => loadConfig({ env: { ...fixture, REPOS_ROOT: "/missing/seam-495-repo", HOME: "/fixture-home" } }))
      .toThrow("REPOS_ROOT=/fixture-home/Projects");
  });
});
