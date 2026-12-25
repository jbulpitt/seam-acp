import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { processOwner, provenDead } from "../packages/core/src/core/dispatch/process-owner.js";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";

const dirs: string[] = [];
const stores: SessionStore[] = [];
function database() {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-250-"));
  dirs.push(dir);
  const file = path.join(dir, "test.db");
  const open = () => { const s = new SessionStore(file); stores.push(s); return s; };
  return { open, file };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of stores.splice(0)) s.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const spec = { id: "job", target: "worker", session: "live" as const,
  kind: "handoff" as const, prompt: "original task", returnTo: "origin",
  correlationId: "logical", createdUtc: "2026-09-09T00:00:00Z" };
const identity = executionIdentity({ agent: "synthetic-provider", location: "local", session: "live",
  model: "synthetic-model", effort: "", cwd: "/synthetic", config: {} });

describe("#250 durable attempt winner", () => {
  it("suspends only the selected generation while retaining current cancellation", () => {
    const attempts = database().open().turnAttempts;
    attempts.registerOwner("boot-A");
    const first = attempts.claim(spec, identity, "boot-A");
    expect(attempts.suspend(first.id, first.ownerBoot, first.generation)).toBe(true);
    const current = attempts.claim(spec, identity, "boot-A");
    expect(current.generation).toBe(first.generation + 1);
    expect(attempts.suspend(first.id, first.ownerBoot, first.generation)).toBe(false);
    expect(attempts.isCurrent(current)).toBe(true);
    expect(attempts.suspend(current.id, current.ownerBoot, current.generation)).toBe(true);
    expect(attempts.get(current.id)?.state).toBe("suspended");
    const cancelled = attempts.claim(spec, identity, "boot-A");
    expect(attempts.cancel(cancelled.id, "synthetic cancellation")).toBe(true);
    expect(attempts.suspend(cancelled.id, cancelled.ownerBoot, cancelled.generation)).toBe(false);
    expect(attempts.get(cancelled.id)?.state).toBe("cancelled");
  });

  it("#545 does not reinterpret malformed legacy runtime ownership as absent", () => {
    const db = database(), attempts = db.open().turnAttempts;
    attempts.claim(spec, identity, "boot-A");
    const raw = new Database(db.file);
    try { raw.prepare("UPDATE turn_attempts SET runtime_json='{}' WHERE id=?").run(spec.id); }
    finally { raw.close(); }
    expect(attempts.get(spec.id)?.runtimeOwner).toEqual({});
    expect(provenDead(attempts.get(spec.id)!.runtimeOwner!)).toBe(false);
  });

  it("#545 persists fallback counts without changing completion or runtime ownership", () => {
    const db = database();
    const attempts = db.open().turnAttempts;
    const a = attempts.claim(spec, identity, "boot-A");
    expect(attempts.get(a.id)?.stdoutFallback).toBeUndefined(); // unknown, not healthy
    attempts.bindRuntime(a, process.pid);
    const owner = attempts.get(a.id)?.runtimeOwner;
    expect(attempts.recordStdoutFallback(a, "unauthenticated")).toBe(true);
    expect(attempts.get(a.id)?.runtimeOwner).toMatchObject(owner!);
    attempts.bindRuntime(a, undefined); // remote/rebound runtime must keep evidence
    expect(attempts.get(a.id)?.runtimeOwner).toBeNull();
    expect(attempts.recordStdoutFallback(a, "unimplemented")).toBe(true);
    expect(attempts.recordStdoutFallback(a, "unauthenticated")).toBe(true);
    attempts.bind(a, "acp"); attempts.startPrompt(a);
    expect(attempts.complete(a, { id: a.id, target: spec.target, status: "completed",
      output: "stdout answer", finishedUtc: spec.createdUtc })).toBe(true);
    const reopened = db.open().turnAttempts.get(a.id)!;
    expect(reopened).toMatchObject({ state: "completed", outcome: { status: "completed", output: "stdout answer" },
      stdoutFallback: { count: 3, reasons: { unauthenticated: 2, unimplemented: 1 }, lastUtc: expect.any(String) } });
    // One SQL query can measure degradation; no second counter to synchronize.
    const raw = new Database(db.file);
    try {
      expect(raw.prepare("SELECT sum(json_extract(runtime_json, '$.stdoutFallback.count')) AS count FROM turn_attempts").get())
        .toEqual({ count: 3 });
    } finally { raw.close(); }
    expect(attempts.recordStdoutFallback(a, "http_503")).toBe(false);
  });

  it("#545 rejects stale fallback writers while retaining evidence across reclaim", () => {
    simulateRetiredOwnerProcess();
    const attempts = database().open().turnAttempts;
    attempts.registerOwner("boot-A");
    const a = attempts.claim(spec, identity, "boot-A");
    attempts.recordStdoutFallback(a, "unauthenticated");
    attempts.suspendBoot("boot-A");
    expect(attempts.recordStdoutFallback(a, "http_503")).toBe(false);
    const b = attempts.claim(spec, identity, "boot-B");
    expect(attempts.recordStdoutFallback(a, "http_503")).toBe(false);
    attempts.bindRuntime(b, undefined);
    expect(attempts.recordStdoutFallback(b, "unimplemented")).toBe(true);
    expect(attempts.get(a.id)?.stdoutFallback).toMatchObject({ count: 2,
      reasons: { unauthenticated: 1, unimplemented: 1 } });
  });
  it.each(["missing", "null", "{}", "invalid-json", "invalid-pid", "missing-start"])(
    "retains suspended ownership when the prior owner proof is %s", proof => {
      const db = database();
      const attempts = db.open().turnAttempts;
      attempts.registerOwner("boot-A");
      attempts.registerOwner("boot-B");
      const original = attempts.claim(spec, identity, "boot-A");
      attempts.suspendBoot("boot-A");
      const raw = new Database(db.file);
      try {
        if (proof === "missing") raw.prepare("DELETE FROM turn_attempt_owners WHERE id=?").run("boot-A");
        else {
          const p = processOwner()!;
          const value = proof === "invalid-pid" ? JSON.stringify({ ...p, pid: -1 })
            : proof === "missing-start" ? JSON.stringify({ host: p.host, boot: p.boot, pid: p.pid }) : proof;
          raw.prepare("UPDATE turn_attempt_owners SET process_json=? WHERE id=?").run(value, "boot-A");
        }
      } finally { raw.close(); }
      for (const boot of ["boot-B", "boot-A"]) {
        expect(() => attempts.claim(spec, identity, boot))
          .toThrow("owner registration is missing or unreadable; the previous owner cannot be proven exited");
        expect(attempts.get(spec.id)).toMatchObject({ state: "suspended", generation: original.generation, ownerBoot: "boot-A" });
      }
    },
  );
  it("suspends before teardown, rejects late completion, continues the same binding after reopen", () => {
    simulateRetiredOwnerProcess();
    const db = database();
    const first = db.open().turnAttempts;
    first.registerOwner("boot-A");
    const a = first.claim(spec, identity, "boot-A");
    first.bind(a, "recorded-acp");
    first.startPrompt(a);
    expect(first.suspendBoot("boot-A")).toBe(1);
    expect(first.complete(a, { id: "job", target: "worker", status: "failed", error: "ACP closed", finishedUtc: spec.createdUtc })).toBe(false);
    const second = db.open().turnAttempts;
    const b = second.claim(spec, identity, "boot-B");
    expect(b.generation).toBe(a.generation + 1);
    expect(b.acpSessionId).toBe("recorded-acp");
    expect(b.promptStarted).toBe(true);
    expect(second.get("job")?.spec).toEqual(spec);
    expect(first.isCurrent(a)).toBe(false);
    expect(second.complete(b, { id: "job", target: "worker", status: "completed", output: "final", finishedUtc: spec.createdUtc })).toBe(true);
    expect(second.suspendBoot("boot-B")).toBe(0);
  });
  it("completion wins durably before delivery and cannot be rerun", () => {
    const db = database();
    const first = db.open().turnAttempts;
    const a = first.claim(spec, identity, "boot-A");
    first.bind(a, "acp"); first.startPrompt(a);
    const output = { id: "job", target: "worker", status: "completed" as const, output: "durable answer", returnTo: "origin", finishedUtc: spec.createdUtc };
    expect(first.complete(a, output)).toBe(true);
    expect(first.suspendBoot("boot-A")).toBe(0);
    const second = db.open().turnAttempts;
    expect(second.get("job")?.outcome).toEqual(output);
    expect(() => second.claim(spec, identity, "boot-B")).toThrow();
  });
  it("does not steal a living owner or silently change execution identity", () => {
    const attempts = database().open().turnAttempts;
    const a = attempts.claim(spec, identity, "boot-A");
    expect(() => attempts.claim(spec, identity, "boot-B")).toThrow();
    attempts.suspendBoot("boot-A");
    expect(() => attempts.claim(spec, "different-account", "boot-B")).toThrow();
    expect(attempts.get(a.id)?.state).toBe("suspended");
  });
  it("automatically resumes the same ACP session after cosmetic config edits", () => {
    simulateRetiredOwnerProcess();
    const db = database(), first = db.open().turnAttempts;
    first.registerOwner("boot-A");
    const original = first.claim(spec, identity, "boot-A");
    first.bind(original, "recorded-session");
    first.startPrompt(original);
    first.suspendBoot("boot-A");
    const current = executionIdentity({ ...JSON.parse(identity), config: {
      role: "reviewer", disableThreadPrefix: true, statusCardStyle: "simple", simpleCardGif: false,
    } });
    const afterRestart = db.open().turnAttempts;
    const resumed = afterRestart.claim(spec, current, "boot-B");
    afterRestart.bind(resumed, "recorded-session");
    expect(resumed).toMatchObject({ state: "active", acpSessionId: "recorded-session",
      promptStarted: true, generation: original.generation + 1, identity });
    expect(afterRestart.complete(resumed, { id: spec.id, target: spec.target,
      status: "completed", output: "continued", finishedUtc: spec.createdUtc })).toBe(true);
  });

  it.each([false, true])("resumes the same ACP session after an adapter version change; operator=%s", operator => {
    simulateRetiredOwnerProcess();
    const db = database(), first = db.open().turnAttempts;
    first.registerOwner("boot-A");
    const original = first.claim(spec, identity, "boot-A");
    first.bindRuntime(original, undefined, JSON.stringify({ name: "synthetic-provider", version: "1.0.0" }));
    first.bind(original, "recorded-session");
    first.startPrompt(original);
    first.suspendBoot("boot-A");
    const afterRestart = db.open().turnAttempts;
    const resumed = afterRestart.claim(spec, identity, "boot-B", "dispatch", operator);
    afterRestart.bindRuntime(resumed, undefined, JSON.stringify({ name: "synthetic-provider", version: "1.1.0" }));
    afterRestart.bind(resumed, "recorded-session");
    expect(afterRestart.get(spec.id)).toMatchObject({ state: "active", acpSessionId: "recorded-session",
      providerIdentity: JSON.stringify({ name: "synthetic-provider", version: "1.1.0" }) });
    expect(afterRestart.complete(resumed, { id: spec.id, target: spec.target,
      status: "completed", output: "continued", finishedUtc: spec.createdUtc })).toBe(true);
  });

  it.each(["agent", "location", "session", "model", "effort", "cwd"] as const)(
    "operator Resume permits %s drift while boot retains the check", field => {
      const attempts = database().open().turnAttempts;
      attempts.registerOwner("operator-boot");
      const original = attempts.claim(spec, identity, "operator-boot");
      attempts.bind(original, "recorded-session");
      attempts.startPrompt(original);
      attempts.suspendBoot("operator-boot");
      const selection = JSON.parse(identity);
      const changed = executionIdentity({ ...selection, [field]: "current-selection" });
      expect(() => attempts.claim(spec, changed, "operator-boot")).toThrow();
      const resumed = attempts.claim(spec, changed, "operator-boot", "dispatch", true);
      expect(resumed).toMatchObject({ identity: changed, acpSessionId: "recorded-session", promptStarted: true,
        state: "active", generation: original.generation + 1 });
      expect(resumed.spec.prompt).toBe(spec.prompt);
    });

  it("keeps an older notice timestamp when its nullable reason still matches", () => {
    const db = database(), attempts = db.open().turnAttempts;
    attempts.claim(spec, identity, "legacy-boot");
    attempts.markStalled(spec.id, "model changed from default to selected");
    attempts.markStallNoticeDelivered(spec.id, "2026-09-27T00:00:00Z");
    const raw = new Database(db.file);
    try {
      raw.prepare("UPDATE turn_attempts SET state='active', stall_notice_reason=NULL WHERE id=?").run(spec.id);
    } finally { raw.close(); }
    attempts.markStalled(spec.id, "model changed from default to selected");
    expect(attempts.get(spec.id)?.stallNoticeUtc).toBe("2026-09-27T00:00:00Z");
    attempts.markStalled(spec.id, "the provider now rejects session/load");
    expect(attempts.get(spec.id)?.stallNoticeUtc).toBeNull();
  });

  it("intentional cancellation beats restart and cannot resurrect or deliver", () => {
    const attempts = database().open().turnAttempts;
    const a = attempts.claim(spec, identity, "boot-A");
    expect(attempts.cancel(spec.id)).toBe(true);
    expect(attempts.suspendBoot("boot-A")).toBe(0);
    expect(attempts.complete(a, { id: "job", target: "worker", status: "completed", finishedUtc: spec.createdUtc })).toBe(false);
    expect(() => attempts.claim(spec, identity, "boot-B")).toThrow();
  });
  it("retains unstarted original work and fails closed on missing ACP", () => {
    simulateRetiredOwnerProcess();
    const attempts = database().open().turnAttempts;
    attempts.registerOwner("boot-A");
    const a = attempts.claim(spec, identity, "boot-A");
    expect(() => attempts.startPrompt(a)).toThrow();
    attempts.suspendBoot("boot-A");
    const b = attempts.claim(spec, identity, "boot-B");
    expect(b.promptStarted).toBe(false);
    expect(b.acpSessionId).toBeNull();
  });

  it("does not treat a reopened database as proof that its process owner died", () => {
    const db = database();
    const first = db.open().turnAttempts;
    first.registerOwner("boot-A");
    first.claim(spec, identity, "boot-A");
    first.suspendBoot("boot-A");
    expect(() => db.open().turnAttempts.claim(spec, identity, "boot-B")).toThrow();
  });

  it("allows registered same-boot recovery but still refuses a living runtime", () => {
    const attempts = database().open().turnAttempts;
    attempts.registerOwner("boot-A");
    attempts.claim(spec, identity, "boot-A");
    attempts.suspendBoot("boot-A");
    const recovered = attempts.claim(spec, identity, "boot-A");
    expect(recovered.generation).toBe(2);
    attempts.bindRuntime(recovered, process.pid, "synthetic-provider");
    attempts.suspendBoot("boot-A");
    expect(() => attempts.claim(spec, identity, "boot-A")).toThrow("dispatch attempt no longer owns execution");
    expect(attempts.get(spec.id)?.generation).toBe(2);
  });

  it("skips malformed owner proof at startup without retiring its active work", () => {
    const db = database();
    const attempts = db.open().turnAttempts;
    attempts.registerOwner("boot-A");
    attempts.claim(spec, identity, "boot-A");
    const raw = new Database(db.file);
    try { raw.prepare("UPDATE turn_attempt_owners SET process_json=? WHERE id=?").run("invalid-json", "boot-A"); }
    finally { raw.close(); }
    expect(attempts.retireDeadOwners()).toBe(0);
    expect(attempts.get(spec.id)?.state).toBe("active");
  });

  it("proves PID reuse/death without signals, but never steals a live or unknown-host owner", () => {
    const owner = processOwner();
    expect(owner).not.toBeNull();
    expect(provenDead(owner!)).toBe(false);
    expect(provenDead({ ...owner!, start: "0" })).toBe(true);
    expect(provenDead({ ...owner!, host: "different-synthetic-host" })).toBe(false);
  });

  it("lets an attempt move to another session only while nothing has been sent", () => {
    simulateRetiredOwnerProcess();
    const attempts = database().open().turnAttempts;
    attempts.registerOwner("boot-A");
    const first = attempts.claim(spec, identity, "boot-A");
    attempts.bind(first, "lost"); attempts.suspendBoot("boot-A");
    // A restart before the send: the saved session never had a prompt and cannot be loaded.
    const a = attempts.claim(spec, identity, "boot-B");
    attempts.bind(a, "fresh");
    expect(attempts.startPrompt(a)).toBe(true);
    expect(() => attempts.bind(a, "other-session")).toThrow("attempt is already bound to a different ACP session");
    expect(attempts.get(spec.id)?.acpSessionId).toBe("fresh");
  });

  it("refuses a different ACP session after an adapter upgrade with the recorded cause", () => {
    simulateRetiredOwnerProcess();
    const attempts = database().open().turnAttempts;
    attempts.registerOwner("boot-A");
    const a = attempts.claim(spec, identity, "boot-A");
    attempts.bindRuntime(a, undefined, "provider-v1");
    attempts.bind(a, "acp"); attempts.startPrompt(a); attempts.suspendBoot("boot-A");
    const b = attempts.claim(spec, identity, "boot-B");
    attempts.bindRuntime(b, undefined, "provider-v2");
    expect(() => attempts.bind(b, "other-session"))
      .toThrow("attempt is already bound to a different ACP session");
    expect(attempts.get(spec.id)?.acpSessionId).toBe("acp");
  });
});
