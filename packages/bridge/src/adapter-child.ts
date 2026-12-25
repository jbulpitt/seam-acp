#!/usr/bin/env node
/**
 * Host an adapter independently of bridge control-plane restarts.
 * Bootstrap arrives on stdin, not argv, because it may contain credentials.
 */
import type { ChildProcess } from "node:child_process";
import { writeSync } from "node:fs";
import {
  unclassified,
  errorMessage,
  errorData,
  observeOwnedProcessGroups,
  registerOwnedProcessGroup,
} from "@seam/adapters";
import { createLineFramer } from "./output-log.js";
import { rewriteSessionInput } from "./mcp-injection.js";
import { loadHostAdapterInventory } from "./inventory.js";
import { createRung1Recovery } from "./rung1-recovery.js";
import { spawnSupervisedAdapter } from "./spawn-agent.js";
import { spawnRefusalFrame } from "./resolve-adapter.js";
import { createResumeRecorder } from "./adapter-child-resume.js";
import { PendingPermissions } from "./pending-permissions.js";
import {
  ADAPTER_CHILD_PROTOCOL_VERSION,
  adapterChildLine,
  type AdapterChildBootstrap,
  type AdapterChildInput,
  type AdapterChildResume,
  type AdapterChildOutput,
} from "./adapter-child-protocol.js";

const controlInput = createLineFramer();
const agentInput = createLineFramer();
const agentOutput = createLineFramer();
let child: ChildProcess | undefined;
let bootstrap: AdapterChildBootstrap | undefined;
let stopping = false;

// This descriptor belongs to the holder, not to the agent's ACP streams.
if (process.env.SEAM_SLOT_GROUP_FD === "3") {
  observeOwnedProcessGroups(message => writeSync(3, `${JSON.stringify(message)}\n`));
}

function publish(message: AdapterChildOutput): void {
  process.stdout.write(adapterChildLine(message));
}

function fail(message: string): never {
  // Closed diagnostic only. Bootstrap, argv, paths, and raw spawn errors may
  // carry secrets and never cross fd 2 from this host.
  process.stderr.write(`[adapter-child] ${message}\n`);
  clearResumeRecord();
  process.exit(1);
}

function writeAgent(data: string | Buffer): boolean {
  if (!child?.stdin?.writable) return false;
  child.stdin.write(data);
  return true;
}

let refused = false;
/** Set once a resume record exists; a refusal or failure ends the work for good. */
let clearResumeRecord = (): void => {};
/** Report the refusal before exiting so the controller receives its cause. */
function exitWithRefusal(reason: string): void {
  if (refused) return;
  refused = true;
  clearResumeRecord();
  process.stdout.write(
    adapterChildLine({ v: ADAPTER_CHILD_PROTOCOL_VERSION, type: "refusal", reason }),
    () => process.exit(1),
  );
}

function start(config: AdapterChildBootstrap): void {
  const { adapters } = loadHostAdapterInventory(config.copilotCmd, {
    cwd: config.localCwd,
    turnTimeoutSeconds: config.config.turnTimeoutSeconds,
  });
  let spawned: ChildProcess;
  try {
    spawned = spawnSupervisedAdapter(adapters, config.config);
  } catch (error) {
    const refusal = spawnRefusalFrame(error);
    process.stdout.write(adapterChildLine({
      v: ADAPTER_CHILD_PROTOCOL_VERSION,
      type: "spawn_refusal",
      spawnError: String(refusal.spawnError),
    }), () => process.exit(1));
    return;
  }
  child = spawned;
  registerOwnedProcessGroup(spawned);
  const permissions = new PendingPermissions(writeAgent);
  const resumeRecord = createResumeRecorder(process.env.SEAM_SESSIOND_RESUME_FILE, config);
  clearResumeRecord = () => resumeRecord.clear();
  const recovery = createRung1Recovery({
    agentId: config.config.agentId,
    policyFor: () => config.config.rung1Recovery,
    classify: (_slot, error) => {
      const adapter = config.config.agentId ? adapters.get(config.config.agentId) : undefined;
      const data = errorData(error);
      const raw = error as { code?: unknown };
      let classification;
      try {
        classification = adapter?.classifyError?.(error) ?? unclassified(config.config.agentId ?? "unknown");
      } catch {
        classification = unclassified(config.config.agentId ?? "unknown");
      }
      process.stderr.write(`${JSON.stringify({ level: 40, agentId: config.config.agentId, errorKind: classification.errorKind,
        operation: "session/prompt", errorMessage: errorMessage(error), errorCode: raw.code ?? data?.code ?? null,
        errorStatus: data?.status ?? data?.httpStatus ?? null, errorData: data, msg: "adapter error classified" })}\n`);
      return classification;
    },
    publishOutput: (_slot, data) => publish({ v: ADAPTER_CHILD_PROTOCOL_VERSION, type: "data", data }),
    write: (_slot, line) => writeAgent(line),
    publishSnapshot: (_slot, snapshot) => {
      publish({ v: ADAPTER_CHILD_PROTOCOL_VERSION, type: "recovery", recovery: snapshot });
      publishSession();
    },
    publishResult: (_slot, result) => {
      publish({
        v: ADAPTER_CHILD_PROTOCOL_VERSION,
        type: "recovery_result",
        recoveryResult: result,
      });
      resumeRecord.clear();
    },
  });

  // A loaded warm session need not have a delegated turn/recovery record.
  let acpSessionId = config.resume?.load.sessionId;
  const sessionRequests = new Map<unknown, string | undefined>();
  const promptRequests = new Set<unknown>();
  const publishSession = (): void => {
    if (!acpSessionId) return;
    const snapshot = recovery.snapshot(config.slot);
    publish({ v: ADAPTER_CHILD_PROTOCOL_VERSION, type: "session", session: {
      agentId: config.config.agentId ?? "copilot", acpSessionId,
      ...(config.config.threadIdentity ? { threadId: config.config.threadIdentity.threadId } : {}),
      busy: promptRequests.size > 0 || !!(snapshot && !["succeeded", "exhausted"].includes(snapshot.phase)),
      updatedUtc: new Date().toISOString(),
    } });
  };
  const observeSession = (line: string, input: boolean): void => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (input) {
      if (message.method === "session/new" || message.method === "session/load") {
        sessionRequests.set(message.id, message.params?.sessionId);
      } else if (message.method === "session/prompt") {
        promptRequests.add(message.id);
        publishSession();
      }
    } else if ("result" in message || "error" in message) {
      if (sessionRequests.has(message.id)) {
        const id = sessionRequests.get(message.id) ?? message.result?.sessionId;
        sessionRequests.delete(message.id);
        if (!message.error && typeof id === "string") { acpSessionId = id; publishSession(); }
      }
      if (promptRequests.delete(message.id)) publishSession();
    }
  };

  // Resume under the original request id so the controller can settle its turn.
  let resuming: {
    resume: AdapterChildResume;
    phase: "initialize" | "load" | "restore";
    /** Mode and options still to reapply, and the one awaiting its reply. */
    pending: Array<{ method: string; params: Record<string, unknown> }>;
    sent?: { method: string; params: Record<string, unknown> };
    /** Set by a cancel: the turn is not continued, and later input waits for the load. */
    held?: string[];
  } | undefined;
  const RESUME_INITIALIZE = "seam-resume-initialize";
  const RESUME_LOAD = "seam-resume-load";
  const RESUME_RESTORE = "seam-resume-restore";
  const resumeOutput = (line: string): boolean => {
    if (!resuming) return false;
    let message: { id?: unknown; error?: { message?: unknown } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return false;
    }
    if (resuming.phase === "initialize" && message.id === RESUME_INITIALIZE) {
      if (message.error) {
        exitWithRefusal(`resume after restart: initialize failed (${String(message.error.message ?? "error")})`);
        return true;
      }
      resuming.phase = "load";
      writeAgent(`${JSON.stringify({ jsonrpc: "2.0", id: RESUME_LOAD, method: "session/load", params: resuming.resume.load })}\n`);
      return true;
    }
    if ((resuming.phase === "load" && message.id === RESUME_LOAD)
      || (resuming.phase === "restore" && message.id === RESUME_RESTORE)) {
      if (message.error) {
        const cause = String(message.error.message ?? "error");
        // A rejected option is reported and the turn still continues.
        if (resuming.sent?.method === "session/set_config_option") {
          process.stderr.write(`[adapter-child] resume after restart: ${String(resuming.sent.params.configId)} was not restored (${cause})\n`);
        } else {
          exitWithRefusal(`resume after restart: ${resuming.sent?.method ?? "session/load"} failed (${cause})`);
          return true;
        }
      }
      resuming.phase = "restore";
      resuming.sent = resuming.pending.shift();
      if (resuming.sent) {
        writeAgent(`${JSON.stringify({ jsonrpc: "2.0", id: RESUME_RESTORE, ...resuming.sent })}\n`);
        return true;
      }
      const { resume: { recovery: turn }, held } = resuming;
      resuming = undefined;
      if (held) {
        for (const line of held) forwardInput(line);
        return true;
      }
      process.stderr.write(`[adapter-child] resumed session ${turn.acpSessionId} after a restart; continuing the turn\n`);
      deliverInput(Buffer.from(`${JSON.stringify({
        jsonrpc: "2.0",
        id: turn.originalRequestId,
        method: "session/prompt",
        params: { sessionId: turn.acpSessionId, prompt: [{ type: "text", text: turn.continuation }] },
      })}\n`));
      return true;
    }
    return false;
  };

  /** session/load replays the conversation; the controller already has it. */
  const replayOutput = (line: string): boolean => {
    if (resuming?.phase !== "load") return false;
    try {
      if ((JSON.parse(line) as { method?: unknown }).method !== "session/update") return false;
    } catch {
      return false;
    }
    recovery.observeReplay(config.slot, line);
    return true;
  };

  child.stdout?.on("data", (chunk: Buffer | string) => {
    for (const line of agentOutput.push(chunk.toString())) {
      if (replayOutput(line)) continue;
      const decision = recovery.observeOutput(config.slot, line);
      observeSession(line, false);
      if (resumeOutput(line)) continue;
      resumeRecord.observeOutput(line);
      permissions.observeOutput(line, acpSessionId);
      resumeRecord.record(recovery.resumable(config.slot));
      if (decision.forward !== null) publish({
        v: ADAPTER_CHILD_PROTOCOL_VERSION,
        type: "data",
        data: decision.forward,
      });
    }
  });
  child.stderr?.on("data", (chunk: Buffer | string) => process.stderr.write(chunk));
  child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
    exitWithRefusal(`agent stdin failed (${error.code ?? "write error"})`);
  });
  child.on("error", (error) => {
    recovery.childExited(config.slot, error.message);
    exitWithRefusal(spawnRefusalFrame(error).spawnError);
  });
  child.on("exit", (code, signal) => {
    const tail = agentOutput.flush();
    if (tail) {
      const decision = recovery.observeOutput(config.slot, tail);
      if (decision.forward !== null) publish({
        v: ADAPTER_CHILD_PROTOCOL_VERSION,
        type: "data",
        data: decision.forward,
      });
    }
    recovery.childExited(config.slot, signal ?? `code ${code}`);
    // Ending on its own (not by a signal, as at shutdown) leaves nothing to resume.
    if (!signal) resumeRecord.clear();
    if (stopping) process.exit(0);
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 1);
  });

  const handle = (message: AdapterChildInput): void => {
    if (refused) return;
    if (message.v !== ADAPTER_CHILD_PROTOCOL_VERSION) {
      exitWithRefusal(`unsupported control protocol version ${String(message.v)}`);
      return;
    }
    if (message.type === "input") {
      deliverInput(Buffer.from(message.dataBase64, "base64"));
    } else if (message.type === "permission_status" || message.type === "answer_permission") {
      try {
        const result = message.type === "permission_status"
          ? permissions.status(message.permission)
          : permissions.answer(message.permission, message.response!);
        publish({ v: ADAPTER_CHILD_PROTOCOL_VERSION, type: "control_result", requestId: message.requestId, ok: true, result });
      } catch (error) {
        publish({ v: ADAPTER_CHILD_PROTOCOL_VERSION, type: "control_result", requestId: message.requestId,
          ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    } else if (message.type === "arm_recovery") {
      try {
        publish({
          v: ADAPTER_CHILD_PROTOCOL_VERSION,
          type: "control_result",
          requestId: message.requestId,
          ok: true,
          result: recovery.arm(config.slot, message),
        });
      } catch (error) {
        publish({
          v: ADAPTER_CHILD_PROTOCOL_VERSION,
          type: "control_result",
          requestId: message.requestId,
          ok: false,
          error: error instanceof Error ? error.message : "recovery arm failed",
        });
      }
    } else if (message.type === "reconcile_recovery") {
      publish({ v: ADAPTER_CHILD_PROTOCOL_VERSION, type: "control_result", requestId: message.requestId,
        ok: true, result: recovery.reconcile(config.slot, message, resuming !== undefined) });
    } else if (message.type === "report_recovery") {
      publishSession();
      const snapshot = recovery.snapshot(config.slot);
      if (snapshot) publish({ v: ADAPTER_CHILD_PROTOCOL_VERSION, type: "recovery", recovery: snapshot });
      const result = recovery.terminalResult(config.slot);
      if (result) publish({ v: ADAPTER_CHILD_PROTOCOL_VERSION, type: "recovery_result", recoveryResult: result });
      if (message.replayPermissions && acpSessionId) {
        for (const data of permissions.unanswered(acpSessionId)) {
          publish({ v: ADAPTER_CHILD_PROTOCOL_VERSION, type: "data", data });
        }
      }
    } else if (message.type === "disarm_recovery") {
      publish({
        v: ADAPTER_CHILD_PROTOCOL_VERSION,
        type: "control_result",
        requestId: message.requestId,
        ok: true,
        result: { disarmed: recovery.disarm(config.slot, message.submissionId) },
      });
    }
  };
  function deliverInput(bytes: Buffer): void {
    recovery.observeInputBytes(config.slot);
    for (const input of agentInput.push(bytes.toString())) {
      const line = rewriteSessionInput(input, config.config.mcpServers ?? [],
        config.config.requestedCwd && config.config.cwd
          ? { from: config.config.requestedCwd, to: config.config.cwd } : undefined,
        config.config.absentMcpServers);
      if (!holdForResume(line)) forwardInput(line);
    }
  }

  function forwardInput(line: string): void {
    if (!permissions.observeInput(line)) return;
    recovery.observeInput(config.slot, line);
    observeSession(line, true);
    resumeRecord.observeInput(line);
    resumeRecord.record(recovery.resumable(config.slot));
    if (!writeAgent(line)) exitWithRefusal("agent stdin is closed; input could not be delivered");
  }

  function holdForResume(line: string): boolean {
    if (!resuming) return false;
    if (resuming.held) {
      resuming.held.push(line);
      return true;
    }
    let message: { method?: unknown; params?: { sessionId?: unknown } };
    try { message = JSON.parse(line) as typeof message; } catch { return false; }
    const { load, recovery: turn } = resuming.resume;
    if (message.method !== "session/cancel" || message.params?.sessionId !== load.sessionId) return false;
    resuming.held = [];
    recovery.observeInput(config.slot, line);
    // The agent never got this prompt, so nothing else will answer it.
    publish({ v: ADAPTER_CHILD_PROTOCOL_VERSION, type: "data",
      data: `${JSON.stringify({ jsonrpc: "2.0", id: turn.originalRequestId, result: { stopReason: "cancelled" } })}\n` });
    return true;
  }

  consume = handle;
  if (config.resume) {
    // Re-arm before loading so the controller does not start a second continuation.
    recovery.arm(config.slot, {
      submissionId: config.resume.recovery.submissionId,
      acpSessionId: config.resume.recovery.acpSessionId,
      continuation: config.resume.recovery.continuation,
      promptHash: config.resume.recovery.promptHash,
    }, true);
    const { sessionId } = config.resume.load;
    resuming = { resume: config.resume, phase: "initialize", pending: [
      ...(config.resume.modeId ? [{ method: "session/set_mode", params: { sessionId, modeId: config.resume.modeId } }] : []),
      ...(config.resume.settings ?? []).map((params) => ({ method: "session/set_config_option", params })),
    ] };
    writeAgent(`${JSON.stringify({ jsonrpc: "2.0", id: RESUME_INITIALIZE, method: "initialize", params: config.resume.initialize })}\n`);
  }
}

let consume = (message: AdapterChildInput): void => {
  if (message.type !== "bootstrap" || bootstrap) fail("invalid bootstrap");
  bootstrap = message;
  start(message);
};

process.stdin.on("data", (chunk: Buffer | string) => {
  for (const line of controlInput.push(chunk.toString())) {
    let message: AdapterChildInput;
    try {
      message = JSON.parse(line) as AdapterChildInput;
    } catch {
      fail("invalid control frame");
    }
    consume(message);
  }
});
process.stdin.on("end", () => {
  if (!stopping) child?.kill("SIGTERM");
});

function stop(signal: NodeJS.Signals): void {
  if (stopping) return;
  stopping = true;
  if (!child || child.exitCode !== null || child.signalCode !== null) process.exit(0);
  child.kill(signal);
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
