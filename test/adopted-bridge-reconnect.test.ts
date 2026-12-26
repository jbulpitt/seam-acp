import { testSessionRouter } from "./helpers/session-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { makeMux, type AgentAdapter } from "@seam/adapters";
import type { BridgeSlotHealth } from "../packages/adapters/src/mux.js";
import { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";
import { newSubmissionEvidence } from "../packages/core/src/agents/submission-evidence.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { visualConfig } from "./plugin-card-visuals-fixture.js";
import { TurnStatus } from "../packages/core/src/core/status-panel.js";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { enqueueDispatchSpec, dispatchDirs } from "../packages/core/src/core/dispatch/types.js";
import { existsSync } from "node:fs";
import type { ScheduledPrompt } from "../packages/core/src/core/scheduled-prompts/types.js";
import { deliveryChunkNonce, deliveryNonce } from "../packages/core/src/core/dispatch/delivery-proof.js";
import { discordHistory } from "./helpers/discord-history.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const drain = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
};

async function setup(source: "inbound" | "dispatch" | "schedule" = "inbound", style: "full" | "simple" = "full",
  options: { armed?: boolean; queue?: boolean; disconnected?: boolean; adoptionUnavailable?: boolean;
    attached?: boolean; terminalResult?: "completed" | "failed"; activityAgeMs?: number;
    watchdogSeconds?: number; hangProbe?: () => unknown; kind?: "handoff"; restricted?: boolean; responderUserId?: string;
    /** Update types the previous controller had already read. */
    observed?: string[];
    stream?: { texts: string[]; delivered: number; visible?: number };
    /** Each is a change holding the thread until it resolves. */
    holds?: Promise<void>[] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-adopt-reconnect-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let store = new SessionStore(path.join(dir, "test.db"));
  cleanups.push(() => store.close());
  const now = new Date(Date.now() - (options.activityAgeMs ?? 60_000)).toISOString();
  const record = { id: "discord:thread", platform: "discord", channelRef: "thread",
    parentRef: null, agentId: "codex", acpSessionId: "acp", repoPath: "/synthetic",
    configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  if (source === "schedule") {
    const row: ScheduledPrompt = { id: "schedule", platform: "discord", channelRef: "thread", parentRef: null,
      name: "Live adoption", promptText: "work", cron: "0 9 * * *", timezone: "UTC", model: null,
      cwd: null, targetChannel: null, outputType: "messages", sessionMode: "live", catchupSeconds: 0,
      enabled: false, legacyAttachmentCount: 0, createdBy: "user", createdUtc: now, updatedUtc: now,
      lastRunUtc: null, lastStatus: null, nextRunUtc: null, pinnedSessionId: null };
    store.upsertScheduled(row);
    store.scheduledOccurrences.reserve({ id: "inbound-1", scheduledFor: null }, row,
      { agentId: "codex", location: "remote", model: "test", effort: null, cwd: "/synthetic", fingerprint: "identity" });
  }
  store.turnAttempts.registerOwner("old-controller");
  const attempt = store.turnAttempts.claim({ id: "inbound-1", target: "thread",
    prompt: "work", session: "live", kind: source === "schedule" ? "scheduled" : options.kind ?? "parked", createdUtc: now,
    ...(options.restricted ? { restricted: true } : {}),
    ...(options.responderUserId ? { responderUserId: options.responderUserId } : {}) },
  "identity", "old-controller", source);
  store.turnAttempts.bind(attempt, "acp");
  store.turnAttempts.bindStatusCard(attempt, { channelId: "thread", messageId: "card" });
  const status = new TurnStatus({ model: "test", repoDisplay: "/synthetic", style, authorName: "Codex",
    ...(source === "dispatch" ? { titlePrefix: "📥 Parked" } : {}) });
  status.startedUtc = Date.parse(now);
  status.pushThinkingChunk("before restart\n");
  status.contextUsedHighWater = 10_000;
  status.contextWindowSize = 200_000;
  status.context = "10k / 200k (5%)";
  store.turnAttempts.saveStatusCardState(attempt, status.snapshot(), style === "simple" ? "gif-before-restart" : undefined);
  store.turnAttempts.startPrompt(attempt);
  store.turnAttempts.recordRemoteRecovery(attempt, { version: 1, location: "remote",
    slot: 6, submissionId: "submission", acpSessionId: "acp", delegatedUtc: now });
  if (options.observed) store.turnAttempts.recordSubmission(attempt, { ...newSubmissionEvidence("acp"),
    id: "submission", observedUpdateTypes: options.observed });
  if (options.stream) (store as any).db.prepare(`UPDATE turn_attempts SET delivery_nonce=?, delivery_channel=?,
    delivery_payload_json=?, delivery_started_utc=? WHERE id=?`).run(deliveryNonce(attempt.id), "thread",
    JSON.stringify({ kind: "messages", texts: options.stream.texts, stream: { delivered: options.stream.delivered } }),
    now, attempt.id);
  store.turnAttempts.suspendBoot("old-controller");
  store.close();
  store = new SessionStore(path.join(dir, "test.db"));
  // Await the durable notice write without advancing the watchdog's fake clock.
  let resolveNotice!: () => void;
  const noticeDelivered = new Promise<void>(resolve => { resolveNotice = resolve; });
  const markNotice = store.turnAttempts.markStallNoticeDelivered.bind(store.turnAttempts);
  vi.spyOn(store.turnAttempts, "markStallNoticeDelivered").mockImplementation((...args) => {
    const changed = markNotice(...args);
    resolveNotice();
    return changed;
  });
  const snapshot = { version: 1, owner: "bridge", submissionId: "submission",
    acpSessionId: "acp", rung: 1, phase: options.terminalResult
      ? options.terminalResult === "completed" ? "succeeded" : "exhausted"
      : options.armed ? "armed" : "executing", retry: 0, budget: 3,
    remaining: 3, disposition: "none", updatedUtc: now, ...(options.armed ? { reconcileSupported: true } : {}) };
  let rows = [{ slot: 6, alive: !options.terminalResult, attached: options.attached ?? true,
    outputAckedThrough: 10, recovery: snapshot }];
  let promptMissing = false;
  let ownerLostDuringProbe = false;
  let inventoryUnknown = false;
  let inventoryError = false;
  let seq = 10;
  const frames: Array<Record<string, unknown>> = [];
  if (options.terminalResult) frames.push({ slot: 6, seq: ++seq, type: "recovery_result", recoveryResult: {
    version: 1, submissionId: "submission", acpSessionId: "acp", status: options.terminalResult,
    text: "provider final answer", ...(options.terminalResult === "failed"
      ? { error: "provider rejected the request", errorKind: "protocol_error" } : {}),
    stopReason: "end_turn", finishedUtc: new Date().toISOString(),
  } });
  const commands: Array<Record<string, any>> = [];
  class Socket extends EventEmitter {
    readyState = 1;
    send(raw: string) {
      const cmd = JSON.parse(raw);
      commands.push(cmd);
      if (cmd.type === "kill") {
        rows = [];
        queueMicrotask(() => frame({ type: "exit", code: 0, signal: "SIGTERM" }));
        return;
      }
      if (cmd.type !== "cmd") return;
      if (cmd.action === "listSlots" && inventoryError) {
        queueMicrotask(() => this.deliver({ type: "cmd_reply", cmdId: cmd.cmdId, error: "fixture bridge reconnecting" }));
        return;
      }
      if (cmd.action === "probeHang") {
        queueMicrotask(() => this.deliver({ type: "cmd_reply", cmdId: cmd.cmdId, payload: options.hangProbe?.() }));
        return;
      }
      if (cmd.action === "reconcileRung1Recovery" && ownerLostDuringProbe) {
        rows = [];
        queueMicrotask(() => this.deliver({ type: "cmd_reply", cmdId: cmd.cmdId,
          payload: { state: "missing", cause: "bridge slot 6 has no live process" } }));
        return;
      }
      queueMicrotask(() => this.deliver({ type: "cmd_reply", cmdId: cmd.cmdId,
        payload: cmd.action === "listSlots"
          ? { slots: rows.map(row => row.slot), ...(inventoryUnknown ? {} : { health: rows }) }
          : cmd.action === "replayOutput"
            ? { frames: frames.filter(frame => Number(frame.seq) > cmd.payload.afterSeq) }
            : { state: "owned" } }));
      if (cmd.action === "reconcileRung1Recovery" && promptMissing) queueMicrotask(() => frame({
        type: "recovery_result", recoveryResult: {
          version: 1, submissionId: "submission", acpSessionId: "acp", status: "failed",
          text: "", errorKind: "protocol_error", stopReason: "prompt_not_received",
          error: "bridge slot 6 armed recovery but never received a complete session/prompt for this submission",
          finishedUtc: new Date().toISOString(),
        },
      }));
    }
    close() {}
    deliver(frame: Record<string, unknown>) {
      this.emit("message", Buffer.from(JSON.stringify(frame)));
    }
  }
  let socket = new Socket();
  let health: BridgeSlotHealth[] = [];
  const mux = makeMux({ id: "remote", onSlotHealth: rows => { health = [...rows]; } });
  mux.attach(socket as never);
  socket.deliver({ type: "hello", instanceId: "first", capabilities: { durableSlots: true } });
  let runtime!: AgentRuntime;
  let adoptionUnavailable = options.adoptionUnavailable ?? false;
  const holding = [...(options.holds ?? [])];
  for (const hold of holding) void hold.then(() => { holding.splice(holding.indexOf(hold), 1); });
  const router = testSessionRouter({
    retired: () => holding[0],
    getProfile: () => ({ id: "codex", displayName: "Codex", defaultModel: "test",
      harness: "codex", provider: "openai", account: { provenance: "configured-context" } }) as AgentAdapter,
    isBusy: () => runtime?.busy ?? false,
    getRuntime: () => runtime,
    describeConfig: () => ({ model: { value: "test" }, agent: { value: "codex" },
      location: { value: "remote" }, cwd: { value: "/synthetic" } }),
    adoptRecoveryRuntime: (_record: unknown, child: any, session: string) => {
      if (adoptionUnavailable) throw new Error("fixture bridge catalog not ready");
      if (holding.length) throw new Error("thread runtime is already owned by this controller");
      runtime = new AgentRuntime({ profile: { id: "codex" } as AgentAdapter,
        logger: pino({ level: "silent" }) as any, spawnFn: () => { throw new Error("must not spawn"); },
        ...(options.hangProbe ? { bridgeHealth: { sendCmd: mux.sendCmd }, hangSilenceMs: 20 } : {}),
      });
      runtime.attachRecovery(child, session, undefined, Date.parse(record.updatedUtc));
      return runtime;
    },
    releaseRecoveryRuntime: (_id: string, rt: AgentRuntime) => rt.releaseRecovery(),
  });
  const visible: string[] = options.stream?.texts.slice(0, options.stream.visible ?? options.stream.delivered) ?? [];
  const history = discordHistory();
  for (const content of visible) history.post(attempt.spec.target, { content });
  const adapter = {
    sendMessage: vi.fn(async (channel: any, text: string, _delivery?: { nonce?: string }) => {
      visible.push(text);
      return { channel, id: history.post(channel.id, { content: text }) };
    }),
    editPanel: vi.fn(async (_ref: any, _panel: any) => {}),
    deleteMessage: vi.fn(async () => {}),
    findMessageByNonce: vi.fn(history.find),
  };
  const orch = new Orchestrator({ logger: pino({ level: "silent" }) as any,
    modelCatalog: fixtureModelCatalog([]), store, router: router as any,
    adapter: adapter as any, renderer: discordRenderer as any,
    config: { ...visualConfig, ...(options.watchdogSeconds ? { TURN_TIMEOUT_SECONDS: options.watchdogSeconds } : {}), DATA_DIR: dir, REPOS_ROOT: "/synthetic", REPO_EMOJIS: new Map(),
      channelPresets: new Map(), threadPresets: new Map() } as any });
  let connected = !options.disconnected;
  const readyListeners = new Set<(location: string) => void>();
  orch.setBridgeHub({ muxFor: () => connected ? mux : undefined, slotHealthFor: () => health,
    onBridgeReady: (listener: (location: string) => void) => {
      readyListeners.add(listener); return () => { readyListeners.delete(listener); };
    } } as any);
  const ready = orch.loadPlugins();
  await ready;
  const run = ready.then(() => options.queue
    ? (orch as any).adoptRemoteRecovery(store.turnAttempts.get(attempt.id))
    : (orch as any).adoptRemoteRecoveryOwned(store.turnAttempts.get(attempt.id))) as Promise<boolean>;
  const frame = (payload: Record<string, unknown>, live = true) => {
    const entry = { slot: 6, seq: ++seq, ...payload };
    frames.push(entry);
    if (live) socket.deliver(entry);
  };
  const update = (update: Record<string, unknown>, live = true) => frame({ type: "data",
    data: JSON.stringify({ jsonrpc: "2.0", method: "session/update",
      params: { sessionId: "acp", update } }) + "\n" }, live);
  const text = (content: string, live = true) => update({ sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: content } }, live);
  const complete = (output: string, failure?: { error: string; errorKind: string }) => frame({ type: "recovery_result", recoveryResult: {
    version: 1, submissionId: "submission", acpSessionId: "acp", status: failure ? "failed" : "completed", ...failure,
    text: output, stopReason: "end_turn", finishedUtc: new Date().toISOString(),
  } });
  const exit = () => frame({ type: "exit", code: 1, signal: null });
  const reconnect = async () => {
    socket.readyState = 3;
    socket.emit("close");
    socket = new Socket();
    mux.attach(socket as never);
    socket.deliver({ type: "hello", instanceId: "second", capabilities: { durableSlots: true } });
    await drain();
  };
  return { orch, store, run, ready, noticeDelivered, adapter, visible, commands, text, update, complete, exit, reconnect,
    queueDone: () => (orch as any).channelQueues.get("thread") as Promise<void> | undefined,
    reopenStore: () => {
      store.close();
      store = new SessionStore(path.join(dir, "test.db"));
      (orch as any).store = store;
      return store;
    },
    dir, snapshot, loseSlot: () => { rows = []; },
    disconnect: () => { socket.readyState = 3; socket.emit("close"); },
    losePrompt: () => { promptMissing = true; },
    unknownInventory: () => { inventoryUnknown = true; },
    failInventory: () => { inventoryError = true; },
    restoreInventory: () => { inventoryUnknown = false; inventoryError = false; },
    connectBridge: () => { connected = true; for (const listener of [...readyListeners]) listener("remote"); },
    allowAdoption: () => { adoptionUnavailable = false; },
    attachOwner: () => { rows[0]!.attached = true; },
    loseOwnerDuringProbe: () => { ownerLostDuringProbe = true; },
    replaceSubmission: () => { rows = [{ ...rows[0]!, recovery: { ...snapshot, submissionId: "other-submission" } }]; },
    runtime: () => runtime };
}

it("logs a slot exit that is handled after the store closed (#1462)", async () => {
  const h = await setup();
  await drain();
  const warn = vi.spyOn((h.orch as any).logger, "warn");

  h.exit();
  h.store.close();
  await drain();

  expect(warn).toHaveBeenCalledWith({ attempt: "inbound-1",
    err: expect.objectContaining({ message: "The database connection is not open" }) },
  "remote recovery exit handling failed");
});

it("cleans a handoff's error when it failed after a restart (#1510)", async () => {
  const h = await setup("dispatch");
  await drain();
  h.complete("", { error: `bad key AIzaFixtureKey0123456789abcdef <users/all>`, errorKind: "context_length" });
  await h.run;
  expect(h.visible).toEqual(["❌ bad key [redacted] ‹users/all>\nThis conversation is too long for the model. "
    + "`/seam config reset` starts this thread over without its history."]);
});

it("waits for every change holding the thread, then re-attaches its running turn (#1492)", async () => {
  const releases: Array<() => void> = [];
  const holds = [1, 2].map(() => new Promise<void>(resolve => { releases.push(resolve); }));
  const h = await setup("inbound", "full", { holds });
  await drain();
  expect(h.runtime()).toBeUndefined();
  releases[0]!();
  await drain();
  expect(h.runtime()).toBeUndefined();
  releases[1]!();
  await drain();
  expect(h.runtime()?.busy).toBe(true);
  h.complete("final");
  await h.run;
  expect(h.visible).toEqual(["final"]);
});

describe("adoption preserves recorded stream delivery", () => {
  it.each(["inbound", "schedule", "dispatch"] as const)("does not resend the pre-restart %s final", async source => {
    const h = await setup(source, "full", { stream: { texts: ["SEAM880_FINAL"], delivered: 1 } });
    await drain();
    h.complete("SEAM880_FINAL");
    await h.run;
    expect(h.visible).toEqual(["SEAM880_FINAL"]);
    expect(h.adapter.sendMessage).not.toHaveBeenCalled();
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", generation: 1,
      deliveryDone: true, outcome: { output: "SEAM880_FINAL" } });
  });

  it("delivers post-adoption text and a genuinely unsent final after the recorded prefix", async () => {
    const h = await setup("schedule", "full", { stream: { texts: ["before restart"], delivered: 1 } });
    await drain();
    h.text("after adoption\n\n");
    h.update({ sessionUpdate: "tool_call", toolCallId: "flush", title: "read", kind: "read" });
    await drain();
    expect(h.visible).toEqual(["before restart", "after adoption"]);
    h.complete("before restart\n\nafter adoption\n\nnever streamed final");
    await h.run;
    expect(h.visible).toEqual(["before restart", "after adoption", "never streamed final"]);
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
    expect(h.adapter.sendMessage.mock.calls.map(call => call[2]?.nonce)).toEqual([
      deliveryChunkNonce(deliveryNonce("inbound-1"), 1), deliveryChunkNonce(deliveryNonce("inbound-1"), 2),
    ]);
  });

  describe("with attachments", () => {
    const attach = (file: string) => `\n\n\`\`\`seam-attach\n${file}\n\`\`\`\n\n`;
    /** What Codex sends for each image it looks at. */
    const viewImage = (uri: string) => ({ sessionUpdate: "tool_call", toolCallId: uri, title: "View image", kind: "read",
      content: [{ type: "content", content: { type: "resource_link", name: uri, uri } }] });
    const adopted = async () => {
      const h = await setup("dispatch", "full", { stream: { texts: ["before restart"], delivered: 1 } });
      const files: string[] = [];
      vi.spyOn(h.orch as any, "emitAttachFence").mockImplementation(async (_channel: any, fence: any) => {
        files.push(fence.content.trim());
      });
      await drain();
      return { ...h, files };
    };

    it("posts the reply and its file once after the agent viewed an image (#1313)", async () => {
      const h = await adopted();
      h.text("first finding\n\n");
      h.update(viewImage("/synthetic/shot.png"));
      const final = `final answer${attach("report.pdf")}`;
      h.text(final);
      await drain();
      h.complete(`before restart\n\nfirst finding\n\n${final}`);
      await h.run;
      expect(h.visible.map(text => text.trim())).toEqual(["before restart", "first finding", "final answer"]);
      expect(h.files).toEqual(["/synthetic/shot.png", "report.pdf"]);
      expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
    });

    it("still posts text and a file that never streamed after an image was viewed", async () => {
      const h = await adopted();
      h.text("seen after restart\n\n");
      h.update(viewImage("/synthetic/shot.png"));
      await drain();
      h.complete(`before restart\n\nseen after restart\n\nnever streamed${attach("unsent.pdf")}`);
      await h.run;
      expect(h.visible.map(text => text.trim())).toEqual(["before restart", "seen after restart", "never streamed"]);
      expect(h.files).toEqual(["/synthetic/shot.png", "unsent.pdf"]);
    });

    it("sends a file again when the unseen part of the reply attaches it on purpose", async () => {
      const h = await adopted();
      h.text(`first version${attach("report.pdf")}`);
      await drain();
      h.complete(`before restart\n\nfirst version${attach("report.pdf")}corrected version${attach("report.pdf")}`);
      await h.run;
      expect(h.visible.map(text => text.trim())).toEqual(["before restart", "first version", "corrected version"]);
      expect(h.files).toEqual(["report.pdf", "report.pdf"]);
    });

    it("repeats text but not a sent file when the streamed text cannot be placed in the result", async () => {
      const h = await adopted();
      h.text(`found it${attach("report.pdf")}`);
      h.text("done");
      await drain();
      h.complete(`before restart\n\nfound it${attach("report.pdf")}missed middle\n\ndone`);
      await h.run;
      expect(h.visible.join("\n")).toContain("missed middle");
      expect(h.files).toEqual(["report.pdf"]);
    });
  });

  describe("blocks in a re-attached turn's result (#1371)", () => {
    const block = "```bash\nls\n```";
    const adopted = async (source: "inbound" | "dispatch" | "schedule" = "dispatch") => {
      const h = await setup(source, "full", { stream: { texts: ["before restart"], delivered: 1 } });
      vi.spyOn(h.orch as any, "emitAttachFence").mockImplementation(async (_channel: any, fence: any) => {
        h.visible.push(`file ${fence.content.trim()}`);
      });
      vi.spyOn(h.orch as any, "emitChoiceFence").mockImplementation(async () => { h.visible.push("choice card"); });
      await drain();
      return h;
    };
    const posted = (h: Awaited<ReturnType<typeof adopted>>) => h.visible.map(text => text.trim());

    it.each(["inbound", "schedule", "dispatch"] as const)(
      "posts a %s reply's blocks, files and cards after the text before them, once", async source => {
        const h = await adopted(source);
        h.complete(`before restart\n\nHere is the command:\n\n${block}\n\nThe log:\n\n` +
          "```seam-attach\nreport.pdf\n```\n\nPick one:\n\n```seam-choice\n{}\n```\n\nend");
        await h.run;
        expect(posted(h)).toEqual(["before restart", "Here is the command:", block, "The log:",
          "file report.pdf", "Pick one:", "choice card", "end"]);
        expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
      });

    it("posts replayed text still waiting to be sent before a block that follows it", async () => {
      const h = await adopted();
      h.text("Here is the command:\n\n");
      await drain();
      h.complete(`before restart\n\nHere is the command:\n\n${block}`);
      await h.run;
      expect(posted(h)).toEqual(["before restart", "Here is the command:", block]);
    });

    // The recorded block is lowercased, so it no longer matches this result word for word.
    it("posts a recorded block once when the controller stops before recording the completion", async () => {
      const h = await adopted();
      const adopt = vi.spyOn(h.store.turnAttempts, "adoptRemoteResult").mockReturnValueOnce(false);
      h.complete("before restart\n\n```Bash\nls\n```");
      await h.run;
      expect(posted(h)).toEqual(["before restart"]);
      await (h.orch as any).adoptRemoteRecoveryOwned(h.store.turnAttempts.get("inbound-1"));
      expect(adopt).toHaveBeenCalledTimes(2);
      expect(posted(h)).toEqual(["before restart", block]);
    });
  });

  describe("when the previous controller read text it never recorded (#1326)", () => {
    const read = ["tool_call", "agent_message_chunk"];

    it.each(["inbound", "schedule", "dispatch"] as const)("posts a %s reply's opening once, before the rest", async source => {
      const h = await setup(source, "full", { observed: read });
      await drain();
      h.text("after restart\n\n");
      h.update({ sessionUpdate: "tool_call", toolCallId: "flush", title: "read", kind: "read" });
      await drain();
      expect(h.visible).toEqual([]);
      h.complete("opening\n\nafter restart\n\nfinal");
      await h.run;
      expect(h.visible).toEqual(["opening\n\nafter restart\n\nfinal"]);
      expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
    });

    it("still sends a linked file, which the result does not contain", async () => {
      const h = await setup("dispatch", "full", { observed: read });
      const files: string[] = [];
      vi.spyOn(h.orch as any, "emitAttachFence").mockImplementation(async (_channel: any, fence: any) => {
        files.push(fence.content.trim());
      });
      await drain();
      h.update({ sessionUpdate: "tool_call", toolCallId: "image", title: "View image", kind: "read",
        content: [{ type: "content", content: { type: "resource_link", name: "shot", uri: "/synthetic/shot.png" } }] });
      h.text("after restart");
      await drain();
      h.complete("opening\n\nafter restart");
      await h.run;
      expect(files).toEqual(["/synthetic/shot.png"]);
      expect(h.visible.map(text => text.trim())).toEqual(["opening\n\nafter restart"]);
    });

    it("sends code blocks and files in their place in the reply", async () => {
      const h = await setup("dispatch", "full", { observed: read });
      vi.spyOn(h.orch as any, "emitAttachFence").mockImplementation(async (_channel: any, fence: any) => {
        h.visible.push(`file ${fence.content.trim()}`);
      });
      await drain();
      const code = "x".repeat(1_900);
      h.complete(`opening\n\n\`\`\`ts\n${code}\n\`\`\`\n\nmiddle\n\n\`\`\`seam-attach\nreport.pdf\n\`\`\`\n\nend`);
      await h.run;
      const order = ["opening", code.slice(0, 1_000), "middle", "file report.pdf", "end"]
        .map(part => h.visible.findIndex(text => text.includes(part)));
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(h.visible.filter(text => text.includes("report.pdf"))).toHaveLength(1);
    });

    it("posts streamed text that the completed result lacks, then the result", async () => {
      const h = await setup("dispatch", "full", { observed: read });
      await drain();
      h.text("before the host restarted");
      await drain();
      h.complete("after the host restarted");
      await h.run;
      expect(h.visible.join("\n")).toMatch(/^before the host restarted\s+after the host restarted$/);
      expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
    });

    it("posts streamed text once when the result has only its later part", async () => {
      const h = await setup("dispatch", "full", { observed: read });
      await drain();
      h.text("before the host restarted\n\n");
      h.text("after the host restarted");
      await drain();
      h.complete("after the host restarted");
      await h.run;
      expect(h.visible.join("\n")).toBe("before the host restarted\n\nafter the host restarted");
    });

    it.each([
      ["sends a delivered code block once while a later part keeps failing", false],
      ["sends a code block again when its own send failed", true],
    ])("%s", async (_name, blockFails) => {
      const h = await setup("dispatch", "full", { observed: read });
      const send = h.adapter.sendMessage.getMockImplementation()!;
      let blocks = 0;
      h.adapter.sendMessage.mockImplementation(async (...args) => {
        const block = args[1].includes("const a = 1;");
        if (block) blocks += 1;
        if (args[1].includes("end of reply") || (block && blockFails)) throw new Error("Discord transport unavailable");
        return send(...args);
      });
      await drain();
      h.complete("opening\n\n```ts\nconst a = 1;\n```\n\nend of reply");
      await h.run;
      const recover = () => (h.orch as any).recoverRecordedDelivery(h.store.turnAttempts.get("inbound-1"),
        { platform: "discord", id: "thread" });
      expect(await recover()).toBe("deferred");
      expect(blocks).toBe(blockFails ? 2 : 1);
      h.adapter.sendMessage.mockImplementation(send);
      expect(await recover()).toBe("delivered");
      expect(h.visible.map(text => text.trim())).toEqual(["opening", "```ts\nconst a = 1;\n```", "end of reply"]);
      expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
    });

    it.each([
      ["with the opening", "opening\n\nafter restart", "opening\n\nafter restart"],
      ["without the streamed text", "", "after restart"],
    ])("posts the text when the agent dies and its result comes %s", async (_name, partial, expected) => {
      const h = await setup("dispatch", "full", { observed: read, queue: true });
      vi.spyOn(h.orch, "resumeTurnManually").mockResolvedValue("Continuation requested");
      await h.run;
      await drain();
      const next = (h.orch as any).queueOnChannel("thread", async () => { h.visible.push("next turn"); });
      h.text("after restart");
      await drain();
      expect(h.visible).toEqual([]);
      h.complete(partial, { error: "agent exited", errorKind: "connection_closed" });
      await next;
      const posted = h.visible.map(text => text.trim());
      expect(posted.filter(text => text.includes("after restart"))).toEqual([expected]);
      expect(posted.indexOf(expected)).toBeLessThan(posted.indexOf("next turn"));
      expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "suspended", deliveryPayload: null });
    });

    it.each(["slot exit", "lost slot", "cancel"])("posts the text before the turn is released on %s", async ending => {
      const h = await setup("dispatch", "full", { observed: read, queue: true });
      vi.spyOn(h.orch, "resumeTurnManually").mockResolvedValue("Continuation requested");
      await h.run;
      await drain();
      const next = (h.orch as any).queueOnChannel("thread", async () => { h.visible.push("next turn"); });
      h.text("after restart");
      await drain();
      if (ending === "slot exit") h.exit();
      else if (ending === "lost slot") { h.loseSlot(); await h.orch.reconcileRemoteRecoveries(); }
      else h.store.turnAttempts.cancel("inbound-1", "cancelled by operator");
      await next;
      expect(h.visible.map(text => text.trim())).toEqual(["after restart", "next turn"]);
    });

    it("stops a turn cancelled while the bridge is away once it returns (#1406)", async () => {
      const h = await setup("dispatch", "full", { observed: read, queue: true });
      await h.run;
      await drain();
      const next = (h.orch as any).queueOnChannel("thread", async () => {});
      const kills = () => h.commands.filter(command => command.type === "kill");
      h.disconnect();
      h.store.turnAttempts.cancel("inbound-1", "cancelled by operator");
      await next;
      expect(kills()).toEqual([]);
      await h.reconnect();
      expect(kills()).toEqual([{ slot: 6, type: "kill", forceAfterGrace: true }]);
    });

    it("leaves the text to the next re-attach when the controller stops", async () => {
      const h = await setup("dispatch", "full", { observed: read });
      await drain();
      h.text("after restart");
      await drain();
      h.orch.suspendForRestart();
      await h.run;
      await drain();
      expect(h.visible).toEqual([]);
      expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "suspended", deliveryPayload: null,
        remoteRecovery: { submissionId: "submission" } });
    });

    it.each([
      ["no text had been read", { observed: ["tool_call"] }, []],
      ["the text read was recorded", { observed: read, stream: { texts: ["opening"], delivered: 1 } }, ["opening"]],
    ] as const)("keeps streaming when %s", async (_name, options, before) => {
      const h = await setup("dispatch", "full", options as any);
      await drain();
      h.text("after restart\n\n");
      h.update({ sessionUpdate: "tool_call", toolCallId: "flush", title: "read", kind: "read" });
      await drain();
      expect(h.visible).toEqual([...before, "after restart"]);
      h.complete([...before, "after restart\n\n"].join("\n\n"));
      await h.run;
      expect(h.visible).toEqual([...before, "after restart"]);
    });
  });

  it("does not mistake an acknowledged stdout cursor for Discord delivery", async () => {
    const h = await setup("schedule", "full", { stream: { texts: ["unsent prefix"], delivered: 0 } });
    await drain();
    h.complete("unsent prefix\n\nunsent final");
    await h.run;
    expect(h.visible.map(text => text.trim())).toEqual(["unsent prefix", "unsent final"]);
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
  });

  it("queries the recorded nonce when Discord accepted a send but its acknowledgment was lost", async () => {
    const h = await setup("inbound", "full", { stream: { texts: ["accepted before restart"], delivered: 0, visible: 1 } });
    await drain();
    h.complete("accepted before restart");
    await h.run;
    expect(h.visible).toEqual(["accepted before restart"]);
    expect(h.adapter.findMessageByNonce).toHaveBeenCalled();
    expect(h.adapter.sendMessage).not.toHaveBeenCalled();
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
  });

  it("matches delivered chunks in order without suppressing a later identical paragraph", async () => {
    const h = await setup("inbound", "full", { stream: { texts: ["same paragraph", "middle"], delivered: 2 } });
    await drain();
    h.complete("same paragraph\n\nmiddle\n\nsame paragraph");
    await h.run;
    expect(h.visible.map(text => text.trim())).toEqual(["same paragraph", "middle", "same paragraph"]);
  });

  it("recovers only unfinished delivery after a second SQLite reopen", async () => {
    const h = await setup("schedule", "full", { stream: { texts: ["before restart"], delivered: 1 } });
    await drain();
    const send = h.adapter.sendMessage.getMockImplementation()!;
    const tail = "x".repeat(1800) + "y".repeat(40);
    h.adapter.sendMessage.mockImplementation(async (...args) => {
      if (args[2]?.nonce === deliveryChunkNonce(deliveryNonce("inbound-1"), 2)) {
        throw new Error("second restart interrupted delivery");
      }
      return send(...args);
    });
    h.complete("before restart\n\n" + tail);
    await h.run;
    expect(h.visible).toHaveLength(2);
    expect(h.visible.map(text => text.trim()).join("")).toBe("before restart" + "x".repeat(1798));
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: false });
    const store = h.reopenStore();
    h.adapter.sendMessage.mockImplementation(send);
    await h.orch.runScheduledPrompt("schedule", { id: "inbound-1", scheduledFor: null });
    expect(h.visible).toHaveLength(3);
    expect(h.visible.map(text => text.trim()).join("")).toBe("before restart" + tail);
    expect(store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", generation: 1, deliveryDone: true });
    expect(h.commands.filter(command => command.type === "spawn")).toEqual([]);
  });
});

describe("scheduled live adoption delivery", () => {
  it("delivers the adopted scheduled final once before projecting Done", async () => {
    const h = await setup("schedule");
    await drain();
    const send = h.adapter.sendMessage.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.adapter.sendMessage.mockImplementation(async (...args) => { await gate; return send(...args); });
    h.complete("SEAM875_FINAL");
    await drain();
    try {
      expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: false,
        deliveryPayload: { kind: "messages", texts: ["SEAM875_FINAL"] } });
      expect(h.visible).toEqual([]);
      expect(h.store.scheduledOccurrences.get("inbound-1")?.settled).toBe(false);
      expect(h.adapter.editPanel.mock.calls.at(-1)?.[1].title).not.toBe("Done");
    } finally { release(); await h.run; }
    expect(h.visible).toEqual(["SEAM875_FINAL"]);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ deliveryDone: true, deliveryAbandonedReason: null });
    expect(h.store.scheduledOccurrences.get("inbound-1")?.settled).toBe(true);
    expect(h.adapter.editPanel.mock.calls.at(-1)?.[1].title).toBe("Done");
    await h.orch.runScheduledPrompt("schedule", { id: "inbound-1", scheduledFor: null });
    expect(h.visible).toEqual(["SEAM875_FINAL"]);
    expect(h.commands.filter(command => command.type === "spawn")).toEqual([]);
  });

  it("uses the adopted stream nonces without replaying pre-adoption scheduled text", async () => {
    const h = await setup("schedule", "full", { stream: { texts: ["before adoption"], delivered: 1 } });
    await drain();
    h.text("adopted narration\n\n");
    h.update({ sessionUpdate: "tool_call", toolCallId: "flush", title: "read", kind: "read" });
    await drain();
    expect(h.visible).toEqual(["before adoption", "adopted narration"]);
    h.complete("before adoption\n\nadopted narration\n\nSEAM875_FINAL");
    await h.run;
    expect(h.visible).toEqual(["before adoption", "adopted narration", "SEAM875_FINAL"]);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ deliveryDone: true,
      deliveryPayload: { kind: "messages", texts: h.visible } });
  });

  it("retains the adopted scheduled payload after a failed send and recovers delivery only", async () => {
    const h = await setup("schedule");
    await drain();
    const send = h.adapter.sendMessage.getMockImplementation()!;
    h.adapter.sendMessage.mockRejectedValue(new Error("Discord transport unavailable"));
    h.complete("SEAM875_FINAL");
    await h.run;
    expect(h.visible).toEqual([]);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: false,
      deliveryNonce: expect.any(String), deliveryPayload: { kind: "messages", texts: ["SEAM875_FINAL"] },
      deliveryAbandonedReason: null });
    expect(h.store.scheduledOccurrences.get("inbound-1")?.settled).toBe(false);
    h.adapter.sendMessage.mockImplementation(send);
    await h.orch.runScheduledPrompt("schedule", { id: "inbound-1", scheduledFor: null });
    expect(h.visible).toEqual(["SEAM875_FINAL"]);
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
    expect(h.store.scheduledOccurrences.get("inbound-1")?.settled).toBe(true);
    expect(h.commands.filter(command => command.type === "spawn")).toEqual([]);
  });
});

describe("adopted delivery retry", () => {
  async function deliveryCase(source: "inbound" | "dispatch" | "schedule") {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = await setup(source);
    if (source === "dispatch") h.store.recordDelegation({
      id: "inbound-1", kind: "parked", targetRef: "thread", status: "running",
    });
    if (source === "inbound") {
      h.store.admitInbound({ messageId: "1", platform: "discord", channelRef: "thread",
        sessionRecordId: "discord:thread", authorId: "user", text: "work",
        createdUtc: new Date().toISOString() });
      h.store.claimInbound("1", 1, new Date().toISOString());
    }
    vi.spyOn(h.orch, "recoverInterruptedTurns").mockResolvedValue(undefined);
    const watcher = createRuntimeDispatchWatcher({ runtime: h.orch, attempts: h.store.turnAttempts,
      dataDir: h.dir, logger: pino({ level: "silent" }) as any, pollMs: 1_000_000 });
    cleanups.push(() => watcher.stop());
    await watcher.start();
    await drain();
    return { ...h, watcher };
  }

  it.each(["inbound", "dispatch", "schedule"] as const)(
    "retries the retained %s receipt on the existing tick without provider work", async source => {
      const h = await deliveryCase(source);
      const send = h.adapter.sendMessage.getMockImplementation()!;
      h.adapter.sendMessage.mockRejectedValue(new Error("Discord transport unavailable"));
      h.complete("retained final answer");
      await h.run;
      const pending = h.store.turnAttempts.get("inbound-1")!;
      expect(pending).toMatchObject({ state: "completed", generation: 1, deliveryDone: false,
        deliveryNonce: expect.any(String), deliveryPayload: { kind: "messages", texts: ["retained final answer"] },
        deliveryUncertainReason: null, deliveryAbandonedReason: null });
      if (source === "inbound") expect(h.store.getInbound("1")?.state).toBe("completed");
      if (source === "dispatch") expect(h.store.getDelegation("inbound-1")?.status).toBe("completed");
      h.adapter.sendMessage.mockImplementation(send);
      const firstSendCount = h.adapter.sendMessage.mock.calls.length;
      await h.watcher.tick();
      expect(h.adapter.sendMessage).toHaveBeenCalledTimes(firstSendCount);
      vi.setSystemTime(Date.now() + 30_000);
      await h.watcher.tick();
      expect(h.visible).toEqual(["retained final answer"]);
      expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({
        state: "completed", generation: 1, acpSessionId: "acp", deliveryDone: true,
        deliveryNonce: pending.deliveryNonce, deliveryPayload: { ...pending.deliveryPayload, stream: { delivered: 1 } }, outcome: pending.outcome,
      });
      if (source === "schedule") expect(h.store.scheduledOccurrences.get("inbound-1")?.settled).toBe(true);
      vi.setSystemTime(Date.now() + 60_000);
      await h.watcher.tick();
      expect(h.visible).toEqual(["retained final answer"]);
      expect(h.commands.filter(command => command.type === "spawn" || command.type === "data")).toEqual([]);
    });

  it("proves a lost send acknowledgement by nonce instead of sending the answer twice", async () => {
    const h = await deliveryCase("inbound");
    const send = h.adapter.sendMessage.getMockImplementation()!;
    h.adapter.sendMessage.mockImplementationOnce(async (...args) => {
      await send(...args);
      throw new Error("Discord accepted the message but the connection closed before acknowledgement");
    });
    h.complete("accepted final answer");
    await h.run;
    expect(h.visible).toEqual(["accepted final answer"]);
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(false);
    vi.setSystemTime(Date.now() + 30_000);
    await h.watcher.tick();
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
    expect(h.adapter.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.visible).toEqual(["accepted final answer"]);
    expect(h.commands.filter(command => command.type === "spawn" || command.type === "data")).toEqual([]);
  });

  it("backs off again while Discord is unavailable and keeps the recorded result", async () => {
    const h = await deliveryCase("inbound");
    const send = h.adapter.sendMessage.getMockImplementation()!;
    h.adapter.sendMessage.mockRejectedValue(new Error("Discord transport unavailable"));
    h.complete("retained through the outage");
    await h.run;
    const count = h.adapter.sendMessage.mock.calls.length;
    vi.setSystemTime(Date.now() + 30_000);
    await h.watcher.tick();
    expect(h.adapter.sendMessage).toHaveBeenCalledTimes(count + 1);
    for (let tick = 0; tick < 5; tick++) {
      vi.setSystemTime(Date.now() + 1_000);
      await h.watcher.tick();
    }
    expect(h.adapter.sendMessage).toHaveBeenCalledTimes(count + 1);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: false,
      deliveryUncertainReason: null, outcome: { output: "retained through the outage" } });
    h.adapter.sendMessage.mockImplementation(send);
    vi.setSystemTime(Date.now() + 25_000);
    await h.watcher.tick();
    expect(h.visible).toEqual(["retained through the outage"]);
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
  });

  it("keeps an adopted nonce-backed receipt pending through the diagnostic reaper", async () => {
    const h = await deliveryCase("inbound");
    const send = h.adapter.sendMessage.getMockImplementation()!;
    h.adapter.sendMessage.mockRejectedValue(new Error("Discord transport unavailable"));
    h.complete("retained beyond an hour");
    await h.run;
    vi.setSystemTime(Date.now() + 60 * 60_000 + 1);
    expect(h.store.turnAttempts.reapUnsettledCompletions()).toBe(0);
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryUncertainReason).toBeNull();
    h.adapter.sendMessage.mockImplementation(send);
    await h.watcher.tick();
    expect(h.visible).toEqual(["retained beyond an hour"]);
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryDone).toBe(true);
  });

  it.each([
    { message: "Invalid Form Body: content rejected", code: 50035, status: 400 },
    { message: "Missing Access", code: 50001, status: 403 },
    { message: "Unknown Channel", code: 10003, status: 404 },
  ])("records permanent Discord $code ($message) once without retrying the unchanged payload", async rejection => {
    const h = await deliveryCase("inbound");
    const warn = vi.spyOn((h.orch as any).logger, "warn");
    const error = Object.assign(new Error(rejection.message), { code: rejection.code, status: rejection.status });
    h.adapter.sendMessage.mockRejectedValue(error);
    h.complete("rejected final answer");
    await h.run;
    vi.setSystemTime(Date.now() + 90_000);
    await h.watcher.tick();
    expect(h.adapter.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: false,
      deliveryAbandonedReason: `Discord rejected recorded delivery (${rejection.code}): ${rejection.message}`,
      deliveryPayload: { kind: "messages", texts: ["rejected final answer"] } });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: error, attempt: "inbound-1" }),
      "adopted remote result delivery rejected permanently");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(h.commands.filter(command => command.type === "spawn" || command.type === "data")).toEqual([]);
  });

  it("stops retrying when nonce lookup reports permanent Discord Missing Access", async () => {
    const h = await deliveryCase("inbound");
    h.adapter.sendMessage.mockRejectedValue(new Error("Discord transport unavailable"));
    h.complete("retained until the permission rejection");
    await h.run;
    const error = Object.assign(new Error("Missing Access"), { code: 50001, status: 403 });
    h.adapter.findMessageByNonce.mockRejectedValue(error);
    vi.setSystemTime(Date.now() + 30_000);
    await h.watcher.tick();
    const lookups = h.adapter.findMessageByNonce.mock.calls.length;
    vi.setSystemTime(Date.now() + 30_000);
    await h.watcher.tick();
    expect(h.adapter.findMessageByNonce).toHaveBeenCalledTimes(lookups);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: false,
      deliveryAbandonedReason: "Discord rejected recorded delivery (50001): Missing Access",
      outcome: { output: "retained until the permission rejection" } });
    expect(h.adapter.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.commands.filter(command => command.type === "spawn" || command.type === "data")).toEqual([]);
  });
});

describe("#777 armed recovery queue reconciliation", () => {
  it("waits visibly for a surviving unattached owner and adopts it without a new process", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await setup("dispatch", "full", { queue: true, attached: false });
    const resume = vi.spyOn(h.orch, "resumeTurnManually");
    await h.run;
    await drain();
    await h.orch.reconcileRemoteRecoveries();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(h.visible.some(text => text.includes("Still reconnecting") && text.includes("keep trying"))).toBe(true);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "suspended", generation: 1,
      remoteRecovery: { slot: 6, acpSessionId: "acp" }, outcome: null });
    expect(h.runtime()).toBeUndefined();
    h.attachOwner();
    await h.orch.reconcileRemoteRecoveries();
    await drain();
    expect(h.runtime()).toBeDefined();
    h.complete("same owner finished");
    await drain();
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", generation: 1,
      outcome: { status: "completed", output: "same owner finished" } });
    expect(resume).not.toHaveBeenCalled();
    expect(h.commands.filter(command => command.type === "spawn")).toEqual([]);
  });

  it.each(["completed", "failed"] as const)("replays a genuine %s result from an exited child without continuing", async status => {
    const h = await setup("dispatch", "full", { queue: true, terminalResult: status });
    const resume = vi.spyOn(h.orch, "resumeTurnManually");
    await h.run;
    await drain();
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", generation: 1,
      outcome: { status, output: "provider final answer", ...(status === "failed"
        ? { error: "provider rejected the request" } : {}) } });
    expect(resume).not.toHaveBeenCalled();
    expect(h.commands.filter(command => command.type === "spawn")).toEqual([]);
  });

  it("keeps the existing 15-minute reconnect notice without failing unknown live work", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await setup("dispatch", "full", { armed: true, queue: true, disconnected: true });
    await h.run;
    await drain();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(h.visible.some(text => text.includes("Still reconnecting") && text.includes("keep trying"))).toBe(true);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "suspended", outcome: null });
    expect(h.commands.filter(command => command.type === "kill")).toEqual([]);
    h.connectBridge();
    await drain();
    h.complete("reconnected after the notice");
    await drain();
    expect(h.store.turnAttempts.get("inbound-1")?.state).toBe("completed");
  });

  it.each(["bridge disconnected", "catalog not ready"])("keeps the queue owned while %s clears", async fault => {
    const h = await setup("dispatch", "full", { armed: true, queue: true,
      disconnected: fault === "bridge disconnected", adoptionUnavailable: fault === "catalog not ready" });
    await h.run;
    await drain();
    let ran = false;
    const next = (h.orch as any).queueOnChannel("thread", async () => { ran = true; });
    await drain();
    expect(ran).toBe(false);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "suspended", stalledReason: null });
    expect(h.commands.filter(command => command.type === "kill" || command.type === "spawn")).toEqual([]);
    h.allowAdoption();
    h.connectBridge();
    await h.orch.reconcileRemoteRecoveries();
    await drain();
    h.losePrompt();
    await h.orch.reconcileRemoteRecoveries();
    await next;
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed",
      outcome: { status: "failed", error: expect.stringContaining("never received") } });
    expect(ran).toBe(true);
    expect(h.commands.filter(command => command.type === "kill" || command.type === "spawn")).toEqual([]);
  });

  it("releases reconnect ownership on explicit cancellation", async () => {
    const h = await setup("dispatch", "full", { armed: true, queue: true, disconnected: true });
    await h.run;
    await drain();
    let ran = false;
    const next = (h.orch as any).queueOnChannel("thread", async () => { ran = true; });
    expect(h.store.turnAttempts.cancel("inbound-1", "explicit fixture cancellation")).toBe(true);
    await next;
    expect(ran).toBe(true);
    expect(h.store.turnAttempts.get("inbound-1")?.state).toBe("cancelled");
  });

  it.each(["legacy inventory", "bridge reconnecting"])("retains %s without killing or releasing queued work", async fault => {
    const h = await setup("dispatch", "full", { armed: true, queue: true });
    await h.run;
    await drain();
    if (fault === "legacy inventory") h.unknownInventory();
    else h.failInventory();
    let ran = false;
    const next = (h.orch as any).queueOnChannel("thread", async () => { ran = true; });
    await h.orch.reconcileRemoteRecoveries();
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "suspended", outcome: null });
    expect(ran).toBe(false);
    expect(h.commands.filter(command => command.type === "kill" || command.type === "spawn")).toEqual([]);
    h.restoreInventory();
    h.complete("reconnected and finished");
    await next;
    expect(ran).toBe(true);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed",
      outcome: { status: "completed", output: "reconnected and finished" } });
  });

  it.each(["submission replaced", "prompt never received"] as const)(
    "settles %s with its cause and runs queued dispatches without interrupting the slot", async fault => {
      const h = await setup("dispatch", "full", { armed: true, queue: true });
      await h.run;
      await drain();
      if (fault === "submission replaced") h.replaceSubmission();
      if (fault === "prompt never received") h.losePrompt();
      vi.spyOn(h.orch, "recoverInterruptedTurns").mockResolvedValue(undefined);
      const executed: string[] = [];
      vi.spyOn(h.orch, "dispatchInjectTurn").mockImplementation(spec =>
        (h.orch as any).queueOnChannel(spec.target, async () => {
          executed.push(spec.id);
          return { output: spec.id, stopReason: "end_turn" };
        }));
      const watcher = createRuntimeDispatchWatcher({ runtime: h.orch, attempts: h.store.turnAttempts,
        dataDir: h.dir, logger: pino({ level: "silent" }) as any, pollMs: 1_000_000 });
      try {
        await watcher.start();
        for (let index = 0; index < 3; index++) await enqueueDispatchSpec(h.dir, {
          id: `queued-${index}`, target: "thread", prompt: "next", session: "live",
          createdUtc: new Date(Date.now() + index).toISOString(),
        });
        const tick = watcher.tick();
        for (let check = 0; check < 50 && h.store.turnAttempts.get("inbound-1")?.state !== "completed"; check++) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed",
          outcome: { status: "failed", error: expect.stringContaining(
            fault === "prompt never received" ? "never received" : "no longer owns") } });
        await tick;
        expect(executed).toEqual(["queued-0", "queued-1", "queued-2"]);
        for (const id of executed) expect(existsSync(path.join(dispatchDirs(h.dir).done, `${id}.json`))).toBe(true);
        expect(h.commands.filter(command => command.type === "kill" || command.type === "spawn")).toEqual([]);
        expect(h.commands.filter(command => command.type === "data" && command.data?.includes("session/cancel"))).toEqual([]);
      } finally {
        watcher.stop();
        h.complete("fixture cleanup");
        await watcher.drain();
      }
    });

  it.each(["inventory", "reconcile"])("releases the adoption queue when %s reports a lost owner and requests exactly one continuation", async source => {
    const h = await setup("dispatch", "full", { queue: true, armed: true });
    await h.run;
    await drain();
    const resume = vi.spyOn(h.orch, "resumeTurnManually").mockResolvedValue("Continuation requested");
    let ran = false;
    const next = (h.orch as any).queueOnChannel("thread", async () => { ran = true; });
    await drain();
    expect(ran).toBe(false);
    if (source === "inventory") h.loseSlot();
    else h.loseOwnerDuringProbe();
    await h.orch.reconcileRemoteRecoveries();
    await next;
    await drain();
    await h.orch.reconcileRemoteRecoveries();
    expect(resume).toHaveBeenCalledExactlyOnceWith("inbound-1",
      expect.objectContaining({ channelId: "thread", epoch: 0 }), true);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({
      state: "suspended", acpSessionId: "acp", outcome: null,
    });
    expect(h.store.turnAttempts.get("inbound-1")?.remoteRecovery).toBeUndefined();
    expect(h.commands.filter(command => command.type === "kill" || command.type === "spawn")).toEqual([]);
  });
});

describe("adopted turns across a bridge reconnect", () => {
  it.each(["full", "simple"] as const)("keeps %s telemetry ticking and finalizes the original card and GIF", async style => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const h = await setup("dispatch", style);
    await drain();
    const first = h.adapter.editPanel.mock.calls.at(-1)![1];
    expect(JSON.stringify(first)).toContain("before restart");
    expect(JSON.stringify(first)).toContain("60s");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(JSON.stringify(h.adapter.editPanel.mock.calls.at(-1)![1])).toContain("65s");
    h.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "after restart thinking\n" } });
    h.update({ sessionUpdate: "usage_update", used: 50_000, size: 200_000 });
    await drain();
    await vi.advanceTimersByTimeAsync(5_000);
    const updated = JSON.stringify(h.adapter.editPanel.mock.calls.at(-1)![1]);
    expect(updated).toContain("after restart thinking");
    expect(updated).toContain(style === "simple" ? "25%" : "50k");
    expect(h.store.turnAttempts.get("inbound-1")!.statusCardState!.status.contextUsed).toBe(50_000);
    h.complete("finished");
    await h.run;
    const final = h.adapter.editPanel.mock.calls.at(-1)!;
    expect(final[0].id).toBe("card");
    expect(final[1].title).toContain("Done");
    expect(final[1].author).toBe(style === "simple" ? "Done" : "test");
    expect(final[1].authorIconURL).toMatch(/codex.webp$/);
    if (style === "simple") expect(h.adapter.deleteMessage).toHaveBeenCalledWith({ channel: { platform: "discord", id: "thread" }, id: "gif-before-restart" });
    const edits = h.adapter.editPanel.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.adapter.editPanel).toHaveBeenCalledTimes(edits);
  });
  it("observes the boot snapshot even when its recovery frame was already acknowledged", async () => {
    const h = await setup("dispatch");
    await drain();
    h.store.turnAttempts.admit({ id: "queued", target: "thread", prompt: "next",
      session: "live", createdUtc: new Date().toISOString() });
    expect(h.orch.inspectThreadWorkProgress("thread")).toMatchObject({
      remoteRecovery: [{ observed: true, phase: "executing", retry: 0, remaining: 3 }],
      queuedDispatchIds: ["queued"],
      retainedDispatchIds: ["inbound-1"],
      blockedByDispatchIds: [],
    });
    await h.reconnect();
    expect(h.orch.inspectThreadWorkProgress("thread").remoteRecovery[0]).toMatchObject({
      observed: true, phase: "executing",
    });
    h.complete("finished");
    await h.run;
  });

  it("records adopted narration reaching Discord without overwriting newer session config", async () => {
    const h = await setup();
    await drain();
    const record = h.store.get("discord:thread")!;
    h.store.upsert({ ...record, configJson: '{"newer":true}' });
    h.text("visible after adoption\n\n");
    h.update({ sessionUpdate: "tool_call", toolCallId: "flush", title: "next", kind: "execute" });
    await drain();
    expect(h.visible).toContain("visible after adoption");
    expect(h.store.get(record.id)).toMatchObject({ configJson: '{"newer":true}' });
    expect(Date.parse(h.store.get(record.id)!.updatedUtc)).toBeGreaterThan(Date.parse(record.updatedUtc));
    h.complete("visible after adoption\n\nfinished");
    await h.run;
  });

  it("records terminal-only delivery as activity, but not a failed send", async () => {
    const delivered = await setup();
    await drain();
    const before = delivered.store.get("discord:thread")!.updatedUtc;
    delivered.complete("terminal-only reply");
    await delivered.run;
    expect(delivered.visible).toEqual(["terminal-only reply"]);
    expect(Date.parse(delivered.store.get("discord:thread")!.updatedUtc)).toBeGreaterThan(Date.parse(before));

    const failed = await setup();
    await drain();
    const unchanged = failed.store.get("discord:thread")!.updatedUtc;
    failed.adapter.sendMessage.mockRejectedValue(new Error("Discord unavailable"));
    failed.complete("not delivered");
    await failed.run;
    expect(failed.store.get("discord:thread")!.updatedUtc).toBe(unchanged);
    expect(failed.store.turnAttempts.get("inbound-1")!.deliveryDone).toBe(false);
  });

  it("does not replay directive-only output after already rendering its choice", async () => {
    const h = await setup();
    await drain();
    const publish = vi.spyOn(h.orch, "createChoice").mockResolvedValue({ ok: true, choiceId: "choice", messageId: "card" });
    const fence = '```seam-choice\n{"title":"Next","options":[{"label":"Continue","kind":"prompt","payload":"continue"}]}\n```';
    h.text(fence);
    h.complete(fence);
    await h.run;
    expect(publish).toHaveBeenCalledOnce();
    expect(h.visible).toEqual([]);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: true });
  });

  it.each([["42", 1], ["43", 0], [null, 0]] as const)("a re-attached message from %s publishes %i choice cards", async (authorId, cards) => {
    const h = await setup();
    await drain();
    const sendChoiceCard = vi.fn(async (channel: unknown) => ({ channel, id: "choice" }));
    Object.assign(h.adapter, { sendChoiceCard });
    Object.assign((h.orch as any).config, { SEAM_CONFIG_ADMIN_USER_IDS: new Set(["42"]), SEAM_PARTICIPANT_USER_IDS: new Set(["43"]) });
    if (authorId) h.store.admitInbound({ messageId: "1", platform: "discord", channelRef: "thread",
      sessionRecordId: "discord:thread", authorId, text: "work", createdUtc: new Date().toISOString() });
    const fence = '```seam-choice\n{"title":"Next","options":[{"label":"Continue","kind":"prompt","payload":"continue"}]}\n```';
    h.text(fence);
    h.complete(fence);
    await h.run;
    expect(sendChoiceCard).toHaveBeenCalledTimes(cards);
    expect(h.visible.join("\n").includes("Restricted participants cannot publish")).toBe(cards === 0);
  });

  // #1333: nothing is in memory for a re-attached turn; the lookups the agent's tools use read it back.
  const people = async (source: "inbound" | "schedule" | "dispatch", authorId: string | null, kind?: "handoff") => {
    const h = await setup(source, "full", { kind });
    await drain();
    Object.assign((h.orch as any).config, { SPEAKER_IDENTITY_ENABLED: true,
      SEAM_CONFIG_ADMIN_USER_IDS: new Set(["42"]), SEAM_PARTICIPANT_USER_IDS: new Set(["43", "user"]) });
    if (source === "inbound" && authorId) h.store.admitInbound({ messageId: "1", platform: "discord", channelRef: "thread",
      sessionRecordId: "discord:thread", authorId, text: "work", createdUtc: new Date().toISOString() });
    return { h, record: h.store.get("discord:thread")! };
  };
  const finish = async (h: Awaited<ReturnType<typeof setup>>) => {
    h.text("done");
    h.complete("done");
    await h.run;
  };

  it.each([["inbound", "43", "43"], ["schedule", null, "user"], ["inbound", null, "unknown"]] as const)(
    "a re-attached %s turn by %s stays limited as %s, and only until it ends", async (source, authorId, expected) => {
      const { h, record } = await people(source, authorId);
      // The config and plugin-tool gates (rename_thread among them) read the speaker.
      expect(h.orch.currentSpeaker("thread")).toBe(expected);
      expect(await h.orch.createIngest(record, {})).toEqual(
        { ok: false, error: "Restricted participants cannot create ingest endpoints." });
      await finish(h);
      expect(h.orch.currentSpeaker("thread")).toBeUndefined();
      expect(h.orch.currentAuthorId("thread")).toBeUndefined();
    });

  it.each([["42", true], ["43", false], [null, false]] as const)(
    "create_choice in a re-attached message from %s is allowed: %s", async (authorId, allowed) => {
      const { h, record } = await people("inbound", authorId);
      const sendChoiceCard = vi.fn(async (channel: unknown) => ({ channel, id: "choice" }));
      Object.assign(h.adapter, { sendChoiceCard });
      // The tool passes no origin turn, unlike a fence.
      const result = await h.orch.createChoice(record,
        { title: "Next", options: [{ label: "Continue", kind: "prompt", payload: "continue" }] });
      expect(result).toMatchObject(allowed ? { ok: true }
        : { ok: false, error: "Restricted participants cannot publish choice cards." });
      expect(sendChoiceCard).toHaveBeenCalledTimes(allowed ? 1 : 0);
      await finish(h);
    });

  it("a re-attached admin turn keeps the admin as speaker and as the question's answerer", async () => {
    const { h, record } = await people("inbound", "42");
    // A locked channel allows a change only for an admin speaker.
    expect(h.orch.currentSpeaker("thread")).toBe("42");
    expect(h.orch.dispatchResponderUserId(record)).toBe("42");
    Object.assign(h.adapter, {
      sendElicitationCard: async (channel: unknown) => ({ channel, id: "question" }),
      editElicitationCard: async () => {},
    });
    const elicitations = (h.orch as any).elicitations;
    void elicitations.create(record, { mode: "form", sessionId: "acp", message: "Which one?",
      requestedSchema: { type: "object", properties: { answer: { type: "string" } } } },
    { requestId: 1, signal: new AbortController().signal });
    await vi.waitFor(() => expect(h.store.listOpenElicitations()[0]?.authorizedUserId).toBe("42"));
    elicitations.detach();
    await finish(h);
  });

  it("a re-attached batch lets each of its people answer the question", async () => {
    const { h, record } = await people("inbound", null);
    h.store.admitInbound({ messageId: "1", platform: "discord", channelRef: "thread", sessionRecordId: "discord:thread",
      authorId: "42", authors: [{ id: "42", name: null }, { id: "44", name: null }], text: "work",
      createdUtc: new Date().toISOString() });
    Object.assign(h.adapter, {
      sendElicitationCard: async (channel: unknown) => ({ channel, id: "question" }),
      editElicitationCard: async () => {},
    });
    const elicitations = (h.orch as any).elicitations;
    void elicitations.create(record, { mode: "form", sessionId: "acp", message: "Which one?",
      requestedSchema: { type: "object", properties: { answer: { type: "string" } } } },
    { requestId: 1, signal: new AbortController().signal });
    await vi.waitFor(() => expect(h.store.listOpenElicitations()).toHaveLength(1));
    expect(JSON.parse(h.store.listOpenElicitations()[0]!.requestCorrelation!).answerers).toEqual(["42", "44"]);
    elicitations.detach();
    await finish(h);
  });

  it("a re-attached restricted dispatch stays restricted, and so does a wake it arms", async () => {
    const h = await setup("dispatch", "full", { kind: "handoff", restricted: true });
    await drain();
    Object.assign((h.orch as any).config, { SEAM_CONFIG_ADMIN_USER_IDS: new Set(["42"]),
      SEAM_PARTICIPANT_USER_IDS: new Set(["43"]) });
    const record = h.store.get("discord:thread")!;
    expect(await h.orch.createIngest(record, {})).toEqual(
      { ok: false, error: "Restricted participants cannot create ingest endpoints." });
    const armed = h.orch.scheduleWake(record, { delaySeconds: 3600, prompt: "continue", reason: "later" });
    if (!armed.ok) throw new Error(armed.error);
    expect(h.store.getWake(armed.wakeId)?.restricted).toBe(true);
    await finish(h);
  });

  it("a re-attached handoff still has no human author", async () => {
    const { h } = await people("dispatch", null, "handoff");
    expect(h.orch.currentAuthorId("thread")).toBeUndefined();
    expect(h.orch.currentSpeaker("thread")).toBeUndefined();
    await finish(h);
  });

  it("a re-attached dispatch still names its caller's person for questions", async () => {
    const h = await setup("dispatch", "full", { kind: "handoff", responderUserId: "42" });
    await drain();
    expect(h.orch.dispatchResponderUserId(h.store.get("discord:thread")!)).toBe("42");
    await finish(h);
  });

  it("a handoff running here does not take the re-attached admin's turn as its own", async () => {
    const { h } = await people("inbound", "42");
    expect(h.orch.currentSpeaker("thread")).toBe("42");
    const running = (h.orch as any).activeLiveDispatch as Map<string, string>;
    running.set("thread", "handoff-1");
    expect(h.orch.currentSpeaker("thread")).toBeUndefined();
    expect(h.orch.currentAuthorId("thread")).toBeUndefined();
    running.delete("thread");
    await finish(h);
  });

  it("still projects Done after an intermediate adopted card edit is rejected", async () => {
    const h = await setup();
    await drain();
    h.adapter.editPanel.mockRejectedValueOnce(new Error("DiscordAPIError 50035"));
    h.update({ sessionUpdate: "tool_call", toolCallId: "long", title: "heredoc ".repeat(300),
      kind: "execute", status: "in_progress" });
    await drain();
    h.text("finished");
    h.complete("finished");
    await h.run;
    expect(h.adapter.editPanel).toHaveBeenLastCalledWith(
      { channel: { platform: "discord", id: "thread" }, id: "card" },
      expect.objectContaining({ title: "Done", fields: expect.arrayContaining([{ name: "Action", value: "end_turn", inline: true }]) }));
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: true });
  });

  it("delivers queued final text and leaves Done last when a card edit is slow", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await setup();
    await drain();
    h.text("adopted narration\n\n");
    h.update({ sessionUpdate: "tool_call", toolCallId: "before", title: "before reconnect",
      kind: "execute", status: "in_progress" });
    await drain();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.adapter.editPanel.mockImplementationOnce(async () => gate);
    h.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    await drain();
    h.text("after reconnect\n\n", false);
    await h.reconnect();
    h.update({ sessionUpdate: "tool_call", toolCallId: "after", title: "after reconnect",
      kind: "execute", status: "in_progress" });
    const final = `FINAL ${"complete output ".repeat(200)} END`;
    h.text(final);
    h.complete("previously visible\n\nadopted narration\n\nafter reconnect\n\n" + final);
    await drain();
    await vi.advanceTimersByTimeAsync(5_001);
    await drain();
    release();
    await h.run;
    await drain();
    expect(h.commands.filter(cmd => cmd.action === "replayOutput").at(-1)?.payload.afterSeq).toBeGreaterThan(10);
    expect(h.visible.join(" ")).toContain("after reconnect");
    expect(h.visible.join(" ")).toContain("FINAL");
    expect(h.visible.join(" ")).toContain("END");
    expect(h.visible.filter(text => text.includes("FINAL"))).toHaveLength(1);
    expect(h.visible.every(text => text.length <= 1800)).toBe(true);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", deliveryDone: true });
    expect(h.adapter.editPanel).toHaveBeenLastCalledWith(
      { channel: { platform: "discord", id: "thread" }, id: "card" },
      expect.objectContaining({ title: "Done", fields: expect.arrayContaining([{ name: "Action", value: "end_turn", inline: true }]) }));
  });

  it("reconciles an unseen terminal suffix against the bridge result before recording delivery", async () => {
    const h = await setup("inbound", "full", { stream: { texts: ["before adoption"], delivered: 1 } });
    await drain();
    h.text("adopted narration\n\n");
    h.update({ sessionUpdate: "tool_call", toolCallId: "tool", title: "read",
      kind: "read", status: "in_progress" });
    await drain();
    await h.reconnect();
    const final = `unseen FINAL ${"answer ".repeat(400)} END`;
    h.complete("before adoption\n\nadopted narration\n\n" + final);
    await h.run;
    expect(h.visible.filter(text => text.includes("adopted narration"))).toHaveLength(1);
    expect(h.visible.filter(text => text.includes("before adoption"))).toHaveLength(1);
    expect(h.visible.join(" ")).toContain("unseen FINAL");
    expect(h.visible.join(" ")).toContain("END");
    expect(h.store.turnAttempts.get("inbound-1")?.deliveryPayload).toMatchObject({
      kind: "messages", texts: h.visible });
  });

  it("retains failed terminal delivery for replay while settling the card", async () => {
    const h = await setup();
    await drain();
    await h.reconnect();
    h.adapter.sendMessage.mockRejectedValue(new Error("Discord transport unavailable"));
    h.complete("unseen final answer");
    await h.run;
    expect(h.visible).toEqual([]);
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({
      state: "completed", deliveryDone: false,
      deliveryPayload: { kind: "messages", texts: ["unseen final answer"] },
    });
    expect(h.adapter.editPanel).toHaveBeenLastCalledWith(
      { channel: { platform: "discord", id: "thread" }, id: "card" },
      expect.objectContaining({ title: "Done", fields: expect.arrayContaining([{ name: "Action", value: "end_turn", inline: true }]) }));
  });
});


describe("adopted owner progress recovery", () => {
  it("releases the adopted FIFO only after an explicit cancel and lets its successor run", async () => {
    const h = await setup("dispatch", "full", { queue: true, activityAgeMs: 0 });
    await h.run;
    await drain();
    let ran = false;
    const next = (h.orch as any).queueOnChannel("thread", async () => { ran = true; });
    await drain();
    expect(ran).toBe(false);
    h.store.turnAttempts.cancel("inbound-1", "cancelled by operator");
    await next;
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "cancelled", generation: 1 });
    expect(ran).toBe(true);
    expect(h.commands.filter(cmd => cmd.type === "kill")).toHaveLength(1);
    expect(h.commands.filter(cmd => cmd.type === "spawn" || cmd.type === "data")).toEqual([]);
  });

  it("posts the missing-terminal cause without killing the owner, then adopts a late result once", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const h = await setup("dispatch", "full", { queue: true, activityAgeMs: 0, watchdogSeconds: 10 });
    vi.spyOn(h.orch as any, "dispatchContinuationRefusal").mockResolvedValue(null);
    await h.run;
    await drain();
    await vi.advanceTimersByTimeAsync(40_001);
    await h.noticeDelivered;
    const parked = h.store.turnAttempts.get("inbound-1")!;
    expect(parked).toMatchObject({ state: "suspended", generation: 1, outcome: null,
      remoteRecovery: { submissionId: "submission", acpSessionId: "acp" }, stallNoticeUtc: expect.any(String) });
    expect(parked.stalledReason).toContain("bridge owner has not reported a terminal result");
    expect(h.visible.filter(text => text.includes("outcome is unknown"))).toHaveLength(1);
    expect(h.commands.filter(cmd => cmd.type === "kill" || cmd.type === "spawn" || cmd.type === "data")).toEqual([]);
    const adoptionCount = h.commands.filter(cmd => cmd.action === "replayOutput").length;
    await h.orch.resumeTurnManually("inbound-1");
    expect(h.commands.filter(cmd => cmd.action === "replayOutput")).toHaveLength(adoptionCount);
    h.complete("the matching owner finally completed");
    await h.queueDone();
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "completed", generation: 1,
      outcome: { status: "completed", output: "the matching owner finally completed" }, deliveryDone: true });
    expect(h.visible.filter(text => text === "the matching owner finally completed")).toHaveLength(1);
  });

  it("keeps the recorded progress clock across adoption instead of granting a fresh watchdog on boot", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const h = await setup("dispatch", "full", { queue: true, activityAgeMs: 39_000, watchdogSeconds: 10 });
    vi.spyOn(h.orch as any, "dispatchContinuationRefusal").mockResolvedValue(null);
    await h.run;
    await drain();
    await vi.advanceTimersByTimeAsync(1_001);
    await h.noticeDelivered;
    expect(h.store.turnAttempts.get("inbound-1")?.stalledReason).toContain("bridge owner has not reported a terminal result");
    expect(h.commands.filter(cmd => cmd.type === "kill" || cmd.type === "spawn")).toEqual([]);
    h.complete("late terminal");
    await h.queueDone();
  });

  it("rearms the existing watchdog on real adopted output", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const h = await setup("dispatch", "full", { queue: true, activityAgeMs: 0, watchdogSeconds: 10 });
    await h.run;
    await drain();
    await vi.advanceTimersByTimeAsync(30_000);
    h.text("still working");
    await drain();
    await vi.advanceTimersByTimeAsync(30_000);
    await drain();
    expect(h.store.turnAttempts.get("inbound-1")).toMatchObject({ state: "suspended", stalledReason: null });
    h.complete("still working — completed");
    await h.queueDone();
    expect(h.store.turnAttempts.get("inbound-1")?.outcome?.status).toBe("completed");
  });

  it("passes a measured provider hang to the retained notice and keeps watching for a terminal result", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const h = await setup("dispatch", "full", { activityAgeMs: 0,
      hangProbe: () => ({ probe: "answered", providerSocket: "not_progressing" }) });
    vi.spyOn(h.orch as any, "dispatchContinuationRefusal").mockResolvedValue(null);
    await drain();
    await vi.advanceTimersByTimeAsync(25);
    await h.noticeDelivered;
    expect(h.store.turnAttempts.get("inbound-1")?.stalledReason).toBe(
      "provider socket stopped progressing while the agent event loop answered seam/hangProbe");
    expect(h.commands.some(cmd => cmd.action === "reconcileRung1Recovery")).toBe(true);
    expect(h.commands.filter(cmd => cmd.type === "kill" || cmd.type === "spawn" || cmd.type === "data")).toEqual([]);
    expect(h.visible.filter(text => text.includes("provider socket stopped progressing"))).toHaveLength(1);
    h.complete("same owner recovered");
    await h.run;
    expect(h.store.turnAttempts.get("inbound-1")?.outcome?.status).toBe("completed");
  });
});
