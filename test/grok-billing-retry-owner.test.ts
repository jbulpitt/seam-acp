import { afterEach, expect, it, vi } from "vitest";
import { classifyGrokError, isRemoteRung1Policy } from "@seam/adapters";
import { createRung1Recovery } from "../packages/bridge/src/rung1-recovery.js";
import { DEFAULT_REMOTE_RUNG1_POLICY } from "../packages/core/src/core/remote-spawn.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

it.each(["default", "retained"])("the %s quota policy stops only classified spending-limit beyond its retry deadline", async mode => {
  vi.useFakeTimers();
  vi.stubEnv("NODE_ENV", "test");
  const policy = mode === "retained" ? JSON.parse(JSON.stringify(DEFAULT_REMOTE_RUNG1_POLICY)) : DEFAULT_REMOTE_RUNG1_POLICY;
  expect(isRemoteRung1Policy(policy)).toBe(true);
  expect(policy.retryableErrorKinds).toContain("quota_exhausted");
  const writes: string[] = [], results: any[] = [];
  const recovery = createRung1Recovery({ agentId: "grok", policyFor: () => policy,
    classify: (_slot, error) => classifyGrokError(error) as any,
    write: (_slot, value) => { writes.push(value); return true; },
    publishSnapshot() {}, publishResult: (_slot, result) => results.push(result), now: Date.now });
  recovery.arm(1, { submissionId: "owned", acpSessionId: "same-session", continuation: "continue" });
  recovery.observeInput(1, line({ id: 1, method: "session/prompt", params: { sessionId: "same-session", prompt: [] } }));
  const error = line({ id: 1, error: { code: -32603, message: "Internal error", data: { http_status: 402,
    message: "personal-team-blocked:spending-limit: Add credits; student@example.test token=sk-test-diagnostic-canary-1234" } } });
  expect(recovery.observeOutput(1, error).forward).toBe(error);
  await vi.advanceTimersByTimeAsync(300_001);
  expect(writes).toEqual([]);
  expect(results).toEqual([expect.objectContaining({ status: "failed", errorKind: "quota_exhausted",
    error: expect.stringContaining("Add credits") })]);
  expect(results[0].error).not.toMatch(/student|example|diagnostic-canary/);
  expect(recovery.snapshot(1)).toMatchObject({ phase: "exhausted", retry: 0 });
});

it.each([false, true])("ordinary quota retains the five-minute retry with a kind-only=%s classifier", async kindOnly => {
  vi.useFakeTimers();
  const writes: string[] = [], results: any[] = [];
  const recovery = createRung1Recovery({ agentId: "grok", policyFor: () => DEFAULT_REMOTE_RUNG1_POLICY,
    classify: (_slot, error) => (kindOnly ? "quota_exhausted" : classifyGrokError(error)) as any,
    write: (_slot, value) => { writes.push(value); return true; },
    publishSnapshot() {}, publishResult: (_slot, result) => results.push(result), now: Date.now });
  recovery.arm(1, { submissionId: "owned", acpSessionId: "same-session", continuation: "continue" });
  recovery.observeInput(1, line({ id: 1, method: "session/prompt", params: { sessionId: "same-session", prompt: [] } }));
  expect(recovery.observeOutput(1, line({ id: 1, error: { code: -32603, message: "Quota exhausted",
    data: { http_status: 429, errorKind: "quota_exhausted", agentId: "grok" } } })).forward).toBeNull();
  await vi.advanceTimersByTimeAsync(299_999);
  expect(writes).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(writes).toHaveLength(1);
  const retry = JSON.parse(writes[0]);
  expect(retry.params).toEqual({ sessionId: "same-session", prompt: [{ type: "text", text: "continue" }] });
  recovery.observeOutput(1, line({ id: retry.id, result: { stopReason: "end_turn" } }));
  expect(results).toEqual([expect.objectContaining({ status: "completed" })]);
});
