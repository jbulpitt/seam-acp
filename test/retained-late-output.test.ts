import { testSessionRouter } from "./helpers/session-fixture.js";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMux, type AgentAdapter } from "@seam/adapters";
import { AgentRuntime, type AgentEvent, type BetweenTurnsOutput } from "../packages/core/src/agents/agent-runtime.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

/**
 * A turn that timed out while its bridge was away leaves its agent running. The
 * next message adopts that process, which replays what nobody had read (#1413).
 */
const slot = 6;

/** Bridge socket holding one unread line; answers the next prompt with "New reply." */
class Bridge extends EventEmitter {
  readyState = 1;
  private seq = 10;
  send(raw: string): void {
    const frame = JSON.parse(raw);
    setImmediate(() => this.answer(frame));
  }
  ping(): void {}
  terminate(): void {}
  close(): void {}

  private deliver(message: object): void {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }
  private line(value: object) {
    return { slot, seq: ++this.seq, type: "data", data: `${JSON.stringify({ jsonrpc: "2.0", ...value })}\n` };
  }
  private chunk(text: string) {
    return this.line({ method: "session/update", params: { sessionId: "acp",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  }
  /** The retained turn writes more. */
  write(text: string): void {
    this.deliver(this.chunk(text));
  }
  finishRetained(): void {
    this.deliver({ slot, seq: ++this.seq, type: "session",
      session: { agentId: "codex", acpSessionId: "acp", busy: false, updatedUtc: new Date().toISOString() } });
  }
  private answer(frame: Record<string, any>): void {
    if (frame.type === "cmd") {
      const payload = frame.action === "replayOutput" ? { slot, frames: [this.chunk("Late line.\n\n")] }
        : frame.action === "armRung1Recovery" ? { version: 1, owner: "bridge", rung: 1, phase: "armed",
          submissionId: frame.payload.submissionId, acpSessionId: "acp", retry: 0, budget: 3, remaining: 3,
          disposition: "none", updatedUtc: new Date().toISOString() }
        : {};
      this.deliver({ type: "cmd_reply", cmdId: frame.cmdId, payload });
      return;
    }
    if (frame.type !== "data") return;
    for (const text of String(frame.data).split("\n").filter(Boolean)) {
      const request = JSON.parse(text);
      if (request.method === "session/prompt") {
        this.write("New reply.");
        this.deliver(this.line({ id: request.id, result: { stopReason: "end_turn" } }));
      } else if (request.id !== undefined && request.method) {
        this.deliver(this.line({ id: request.id, result: {} }));
      }
    }
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.restoreAllMocks(); });
const settle = () => new Promise(resolve => setTimeout(resolve, 50));
const heading = "Late output from an earlier turn:";

function adopt(retained: { busy: boolean } | undefined, betweenTurns: BetweenTurnsOutput) {
  const mux = makeMux({ id: "late-output" });
  const bridge = new Bridge();
  mux.attach(bridge as never);
  const child = mux.adopt(slot, { allowAppTraffic: true, afterSeq: 10 });
  const runtime = new AgentRuntime({ profile: { id: "fixture" } as AgentAdapter,
    logger: pino({ level: "silent" }) as any, spawnFn: () => { throw new Error("must not spawn"); },
    bridgeHealth: { sendCmd: mux.sendCmd }, betweenTurns });
  runtime.attachRecovery(child, "acp", undefined, Date.now(), retained);
  cleanups.push(() => runtime.releaseRecovery());
  return { runtime, bridge };
}

/** The real typed-message path over a retained agent. */
function thread(retained: { busy: boolean }) {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-1413-"));
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
  writeFileSync(path.join(dir, "chart.png"), "png");
  const store = new SessionStore(path.join(dir, "test.db"));
  cleanups.push(() => store.close());
  const now = new Date().toISOString();
  const record = { id: "discord:worker", platform: "discord", channelRef: "worker", parentRef: null,
    agentId: "codex", acpSessionId: "acp", repoPath: dir, configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  store.admitInbound({ messageId: "1", platform: "discord", channelRef: "worker", parentRef: null,
    sessionRecordId: record.id, authorId: "user", authorName: "User", text: "NEXT MESSAGE", attachments: [],
    createdUtc: now });
  store.claimInbound("1", 0, now);
  // The orchestrator's own poster, which needs the orchestrator built first.
  let poster: BetweenTurnsOutput;
  const { runtime, bridge } = adopt(retained, { feed: (event, late) => poster.feed(event, late), end: () => poster.end(),
    turnStarted: (session, origin) => poster?.turnStarted(session, origin) });
  const router = testSessionRouter({ listProfiles: () => [], getProfile: () => undefined,
    describeConfig: () => ({ agent: { value: "codex" }, model: { value: "test" }, role: { value: null },
      disableThreadPrefix: { value: false }, effort: { value: null }, cwd: { value: dir },
      location: { value: "local" }, fastMode: { value: false } }),
    ensureSessionRecord: () => ({ ...record }), getOrStartRuntime: vi.fn(async () => runtime) });
  const posted: string[] = [];
  const adapter = {
    sendMessage: vi.fn(async (channel: unknown, text: string) => { posted.push(text); return { channel, id: "message" }; }),
    sendFile: vi.fn(async (_channel: unknown, file: { filename: string }) => { posted.push(`FILE ${file.filename}`); }),
    sendPanel: vi.fn(async (channel: unknown) => ({ channel, id: "panel" })),
    findMessageByNonce: vi.fn(async () => ({ status: "absent" })),
    editPanel: vi.fn(async () => {}), editMessage: vi.fn(async () => {}),
  };
  const orch = new Orchestrator({ logger: pino({ level: "silent" }) as any, modelCatalog: fixtureModelCatalog([]),
    store, router: router as any, adapter: adapter as any, renderer: discordRenderer as any,
    config: { DATA_DIR: dir, REPOS_ROOT: dir, ATTACH_ROOTS: [], TURN_TIMEOUT_SECONDS: 60, DEFAULT_MODEL: "test",
      REPO_EMOJIS: new Map(), SEAM_TURN_RESUME_ENABLED: true, channelPresets: new Map(),
      threadPresets: new Map() } as any });
  poster = (orch as any).betweenTurnsOutput(record);
  const send = () => (orch as any).handleIncomingMessageInner({ messageId: "1",
    channel: { platform: "discord", id: "worker" }, authorId: "user", authorIsBot: false,
    text: "NEXT MESSAGE" }) as Promise<void>;
  const dispatch = () => (orch as any).dispatchInjectTurn({ id: "handoff-1", target: "worker",
    prompt: "NEXT TASK", session: "live", kind: "handoff", reportBack: false, createdUtc: now }) as Promise<unknown>;
  return { runtime, bridge, posted, send, dispatch };
}

describe("output an earlier turn left unread on a retained agent (#1413)", () => {
  it("is posted on its own, ahead of the next reply", async () => {
    const h = thread({ busy: false });
    await h.send();
    // Nothing timed out, so it carries no heading.
    expect(h.posted).toEqual(["Late line.", "New reply."]);
  });

  it("is posted as it arrives while the earlier turn still runs, under one heading", async () => {
    const h = thread({ busy: true });
    const [second, third] = ["b".repeat(900), "c".repeat(900)];
    const sent = h.send();
    await settle();
    h.bridge.write(`${second}\n\n`);
    await vi.waitFor(() => expect(h.posted).toEqual([`${heading}\n\nLate line.\n\n${second}`]));
    h.bridge.write(`${third}\n\n`);
    await vi.waitFor(() => expect(h.posted.slice(1)).toEqual([third]));
    h.bridge.finishRetained();
    await sent;
    expect(h.posted.slice(2)).toEqual(["New reply."]);
  });

  it("acts on a block in it, as a reply would", async () => {
    const h = thread({ busy: true });
    const sent = h.send();
    await settle();
    h.bridge.write("```seam-attach\nchart.png\n```\nAfter the file.");
    h.bridge.finishRetained();
    await sent;
    expect(h.posted.map(text => text.trim()))
      .toEqual([`${heading}\n\nLate line.`, "FILE chart.png", "After the file.", "New reply."]);
  });

  it("is posted the same way ahead of a dispatched turn's reply", async () => {
    const h = thread({ busy: false });
    await h.dispatch();
    const text = h.posted.map(message => message.trim());
    expect(text.indexOf("Late line.")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Late line.")).toBeLessThan(text.indexOf("New reply."));
    expect(text.filter(message => message.includes("Late line."))).toHaveLength(1);
  });

  it("is not lost when the controller detaches while a message waits", async () => {
    const h = thread({ busy: true });
    void h.send().catch(() => {});
    await settle();
    h.bridge.write("Second line.");
    await settle();
    await h.runtime.detach();
    expect(h.posted).toEqual([`${heading}\n\nLate line.\n\nSecond line.`]);
  });

  it("reaches the poster before the next message is sent, and the reply does not", async () => {
    const got: string[] = [];
    const h = adopt({ busy: false }, { feed: (event, late) => { if (event.kind === "agent-text") got.push(`between ${late}: ${event.text}`); },
      end: async () => { got.push("end"); return true; }, turnStarted: () => {} });
    await settle();
    expect(got).toEqual(["between false: Late line.\n\n"]);
    h.runtime.onEvent((event: AgentEvent) => { if (event.kind === "agent-text") got.push(`reply: ${event.text}`); });
    await h.runtime.prompt("Next message");
    await h.runtime.idle();
    expect(got.filter(line => line !== "end")).toEqual(["between false: Late line.\n\n", "reply: New reply."]);
    expect(got.indexOf("end")).toBeLessThan(got.indexOf("reply: New reply."));
  });

  it("marks text late only until the turn that was given up on ends", async () => {
    const got: string[] = [];
    const h = adopt({ busy: true }, { feed: (event, late) => { if (event.kind === "agent-text") got.push(`${late}: ${event.text}`); },
      end: async () => true, turnStarted: () => {} });
    await settle();
    h.bridge.finishRetained();
    await settle();
    h.bridge.write("On its own.");
    await settle();
    expect(got).toEqual(["true: Late line.\n\n", "false: On its own."]);
  });

  it("is the reply while a reattached turn is live, and between turns once it is released", async () => {
    const got: string[] = [];
    const h = adopt(undefined, { feed: event => { if (event.kind === "agent-text") got.push(`between: ${event.text}`); },
      end: async () => true, turnStarted: () => {} });
    h.runtime.onEvent((event: AgentEvent) => { if (event.kind === "agent-text") got.push(`reply: ${event.text}`); });
    await settle();
    h.bridge.write("Still this turn.");
    await settle();
    h.runtime.releaseRecovery(true);
    h.bridge.write("After it.");
    await settle();
    expect(got).toEqual(["reply: Late line.\n\n", "reply: Still this turn.", "between: After it."]);
  });
});
