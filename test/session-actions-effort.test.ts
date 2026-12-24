import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pino } from "pino";
import { makeClaudeProfile, makeCodexProfile, type AgentAdapter } from "@seam/adapters";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { SessionActions } from "../packages/core/src/core/session-actions.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const agents = {
  claude: (levels?: string[]) => makeClaudeProfile({ defaultModel: "analysis-model",
    ...(levels ? { effort: { mechanism: "meta" as const, levels } } : {}) }),
  codex: (levels?: string[]) => makeCodexProfile({ defaultModel: "analysis-model",
    ...(levels ? { effort: { mechanism: "configOption" as const, configId: "reasoning_effort", levels } } : {}) }),
};

// Real SessionActions and AgentRuntime; only the ACP connection and prompt are synthetic.
function fixture(profile: AgentAdapter) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-summary-effort-")); dirs.push(dir);
  fs.writeFileSync(path.join(dir, "compact.md"), "TEMPLATE");
  const sent: string[] = [];
  let meta: any;
  const conn = {
    newSession: vi.fn(async (input: { _meta?: unknown }) => {
      meta = input._meta; sent.push("session/new");
      return { sessionId: "temporary", configOptions: [{ id: "reasoning_effort", name: "Effort", type: "select",
        currentValue: "medium", options: ["low", "medium", "high"].map(value => ({ value, name: value })) }] };
    }),
    setSessionConfigOption: vi.fn(async ({ configId, value }: { configId: string; value: string }) => {
      sent.push(`${configId}=${value}`); return {};
    }),
    cancel: vi.fn(async () => {}),
  };
  vi.spyOn(AgentRuntime.prototype, "start").mockImplementation(async function () {
    Object.assign(this, { connection: conn, promptCapabilities: {} });
  });
  vi.spyOn(AgentRuntime.prototype, "prompt").mockImplementation(async function (this: AgentRuntime) {
    sent.push("prompt");
    await (this as any).eventHandler({ kind: "agent-text", text: "SUMMARY" });
    return {} as never;
  });
  const record = { id: "discord:thread", platform: "discord", channelRef: "thread", parentRef: "parent",
    agentId: profile.id, acpSessionId: "active", repoPath: dir, configJson: "{}",
    createdUtc: "2026-01-01", updatedUtc: "2026-01-01" };
  const target = makeClaudeProfile({ id: "target", defaultModel: "target-model" });
  const actions = new SessionActions({
    record, cwd: dir, profile, binding: { agentId: profile.id, location: "local" },
    manager: { getTranscript: async () => "human: source transcript" },
    logger: pino({ level: "silent" }),
    store: { get: () => record, readConfig: () => ({}), writeConfig: () => "{}", upsert: () => {} },
    router: { invalidate: async () => {}, getProfile: (id: string) => id === "target" ? target : profile,
      assertAgentAllowedForRecord: () => {}, permissionOptions: () => ({}),
      describeConfig: () => ({ model: { value: "analysis-model" }, effort: { value: null },
        agent: { value: profile.id }, location: { value: "local" }, cwd: { value: dir } }) },
    services: {
      modelCatalog: fixtureModelCatalog([profile, target]), reposRoot: dir,
      compactionModel: () => "analysis-model", compactionWindow: () => 100000,
      afterTurns: (_record: unknown, _newId: string, attach: () => unknown) => attach(),
      launch: () => ({ spawnFn: vi.fn(), mcpServers: [] }), cleanup: async () => {},
      seed: async () => "seeded", adoptMigration: async () => {},
    },
  } as unknown as ConstructorParameters<typeof SessionActions>[0]);
  const run = (action: "import" | "migrate") => action === "import"
    ? actions.import("active", dir, "analysis-model", async () => {})
    : actions.migrate("active", "target", { id: "operator", name: "Operator" }, async () => {});
  return { run, sent, meta: () => meta };
}

describe.each(["import", "migrate"] as const)("%s preparation summary effort", action => {
  it("sends low to Claude in session/new before the prompt", async () => {
    const h = fixture(agents.claude());
    await h.run(action);
    expect(h.meta()?.claudeCode?.options?.effort).toBe("low");
    expect(h.meta()).not.toHaveProperty("reasoningEffort");
    expect(h.sent).toEqual(["session/new", "model=analysis-model", "prompt"]);
  });
  it("sets low on Codex before the prompt", async () => {
    const h = fixture(agents.codex());
    await h.run(action);
    expect(h.meta()?.reasoningEffort).toBeUndefined();
    expect(h.sent).toEqual(["session/new", "model=analysis-model", "reasoning_effort=low", "prompt"]);
  });
  it.each(["claude", "codex"] as const)("leaves %s at its default when the model has no low", async agent => {
    const h = fixture(agents[agent](["medium", "high"]));
    await h.run(action);
    expect(h.meta()?.claudeCode?.options?.effort).toBeUndefined();
    expect(h.meta()?.reasoningEffort).toBeUndefined();
    expect(h.sent).toEqual(["session/new", "model=analysis-model", "prompt"]);
  });
});
