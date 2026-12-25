import { testSessionRouter } from "./helpers/session-fixture.js";
/**
 * #437 — a finished turn says Done. A tool title is not pending work.
 * Output that actually arrives after finalization is what unlocks Working,
 * and quiet after that returns to Done.
 *
 * Leaving the monitor-title guess in place fails the first assertion.
 * Settling that resumed output back to Monitoring fails the last one.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import type { DeliveryNonceLookup } from "../packages/core/src/platforms/chat-adapter.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { recoveryArmFixture } from "./helpers/recovery-arm.js";
import type { AgentRuntime } from "../packages/core/src/agents/agent-runtime.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const f of cleanups.splice(0).reverse()) f();
  vi.restoreAllMocks();
});

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-437-"));
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
  const store = new SessionStore(path.join(dir, "test.db"));
  cleanups.push(() => store.close());
  const now = new Date().toISOString();
  const record = {
    id: "discord:worker", platform: "discord", channelRef: "worker",
    parentRef: null, agentId: "codex", acpSessionId: "recorded-acp", repoPath: "/synthetic",
    configJson: "{}", createdUtc: now, updatedUtc: now,
  };
  store.upsert(record);
  store.admitInbound({
    messageId: "1", platform: "discord", channelRef: "worker",
    parentRef: null, sessionRecordId: record.id, authorId: "user", authorName: "User",
    text: "do the thing", attachments: [], createdUtc: now,
  });
  store.claimInbound("1", 0, now);
  let onEvent: (event: { kind: string; text?: string; title?: string; toolCallId?: string }) => Promise<void> =
    async () => {};
  const runtime = {
    onEvent(f: typeof onEvent) { onEvent = f; },
    getSessionInfo: () => ({ sessionId: "recorded-acp" }),
    getProcessId: () => undefined,
    getProviderIdentity: () => "synthetic-codex",
    getFastModeOutcome: () => undefined,
    getPromptCapabilities: () => ({}),
    prompt: vi.fn(async (..._args: Parameters<AgentRuntime["prompt"]>) => {
      await onEvent({ kind: "tool-start", toolCallId: "t1", title: "Monitor the build" });
      await onEvent({ kind: "agent-text", text: "finished the turn" });
      return { stopReason: "end_turn" };
    }),
    idle: async () => {},
    cancel: async () => {},
  };
  const router = testSessionRouter({
    listProfiles: () => [],
    describeConfig: () => ({
      agent: { value: "codex" }, model: { value: "test" },
      effort: { value: null }, cwd: { value: "/synthetic" }, location: { value: "local" },
      fastMode: { value: false },
    }),
    ensureSessionRecord: () => ({ ...record }),
    getProfile: () => undefined,
    getOrStartRuntime: vi.fn(async () => runtime),
  });
  type Panel = { title?: string; author?: string; fields?: { name: string; value: string }[] };
  const panels: Panel[] = [];
  const writes: Array<{ kind: "send" | "edit"; id: string; panel: Panel }> = [];
  let panelNumber = 0;
  const take = (panel: Panel) => {
    panels.push(panel);
  };
  const adapter = {
    sendPanel: vi.fn(async (channel: { id: string }, panel: Panel) => {
      take(panel);
      const id = `panel-${++panelNumber}`;
      writes.push({ kind: "send", id, panel });
      return { channel, id };
    }),
    sendMessage: vi.fn(async (channel: { id: string }) => ({ channel, id: "message" })),
    sendFile: vi.fn(async () => {}),
    findMessageByNonce: vi.fn(async (): Promise<DeliveryNonceLookup> => ({ status: "absent" })),
    editPanel: vi.fn(async (msg: { id: string }, panel: Panel) => {
      take(panel);
      writes.push({ kind: "edit", id: msg.id, panel });
    }),
    editMessage: vi.fn(async () => {}),
  };
  const orch = new Orchestrator({
    logger: pino({ level: "silent" }) as never,
    modelCatalog: fixtureModelCatalog([]),
    store,
    router: router as never,
    adapter: adapter as never,
    renderer: discordRenderer as never,
    config: {
      DATA_DIR: dir, REPOS_ROOT: "/synthetic", TURN_TIMEOUT_SECONDS: 60,
      DEFAULT_MODEL: "test", REPO_EMOJIS: new Map(),
      channelPresets: new Map(), threadPresets: new Map(),
    } as never,
  });
  const message = {
    messageId: "1", channel: { platform: "discord", id: "worker" },
    authorId: "user", authorIsBot: false, text: "do the thing",
  };
  const label = (panel: { title?: string; author?: string }) => panel.title ?? panel.author ?? "";
  return {
    orch,
    store,
    runtime,
    adapter,
    panels,
    writes,
    label,
    run: (messageId = "1") => {
      if (messageId !== "1") {
        const createdUtc = new Date().toISOString();
        store.admitInbound({ messageId, platform: "discord", channelRef: "worker", parentRef: null,
          sessionRecordId: record.id, authorId: "user", authorName: "User", text: "next task",
          attachments: [], createdUtc });
        store.claimInbound(messageId, 0, createdUtc);
      }
      return (orch as unknown as { handleIncomingMessageInner(m: unknown): Promise<void> })
        .handleIncomingMessageInner({ ...message, messageId });
    },
    emit: (event: { kind: string; text?: string; title?: string; toolCallId?: string }) => onEvent(event),
  };
}

describe("finished turn card (#437)", () => {
  it("keeps a timed-out unsent request Failed while unrelated background output is delivered", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const h = setup();
    const arm = recoveryArmFixture({ fail: "timeout" });
    arm.runtime.onEvent(event => h.emit(event));
    h.runtime.prompt.mockImplementationOnce((...args) => arm.runtime.prompt(...args));
    const running = h.run();
    await arm.armPending;
    await vi.advanceTimersByTimeAsync(15_000);
    await running;
    const failed = h.store.turnAttempts.get("inbound-1")!;
    const last = () => h.writes.filter(w => w.id === failed.statusCard!.messageId).at(-1)!.panel;
    expect(last().title).toBe("Failed");
    expect(failed.outcome).toMatchObject({ status: "failed", error: expect.stringContaining("armRung1Recovery timed out") });
    expect(arm.prompt).not.toHaveBeenCalled();
    await h.emit({ kind: "agent-text", text: "synthetic retained background answer" });
    await h.emit({ kind: "tool-start", toolCallId: "background-tool", title: "Synthetic background tool" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.adapter.sendMessage.mock.calls.some(call => JSON.stringify(call).includes("synthetic retained background answer"))).toBe(true);
    expect(last().title).toBe("Failed");
    expect(last().fields?.find(field => field.name === "Action")?.value).toContain("armRung1Recovery timed out");
    expect(h.store.turnAttempts.get(failed.id)?.outcome).toEqual(failed.outcome);
  });

  it("settles the previous card after resumed output even while the next turn owns a new card", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const h = setup();
    await h.run();
    await h.emit({ kind: "agent-text", text: "late background output" });
    await vi.advanceTimersByTimeAsync(2_500);
    const first = h.store.turnAttempts.get("inbound-1")!;
    expect(first).toMatchObject({ state: "completed", deliveryDone: true });
    expect(h.writes.filter(write => write.id === first.statusCard!.messageId).at(-1)?.panel.title).toBe("Working");

    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.runtime.prompt.mockImplementationOnce(async () => {
      entered();
      await gate;
      return { stopReason: "end_turn" };
    });
    const running = h.run("2");
    await started;
    try {
      const second = h.store.turnAttempts.get("inbound-2")!;
      expect(second.statusCard!.messageId).not.toBe(first.statusCard!.messageId);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(h.writes.filter(write => write.id === first.statusCard!.messageId).at(-1)?.panel.title).toBe("Done");
      expect(h.store.turnAttempts.get(first.id)?.statusCardState?.status.input.state).toBe("Done");
      expect(h.writes.filter(write => write.id === second.statusCard!.messageId).at(-1)?.panel.title).toBe("Working");
      expect(h.store.turnAttempts.get(second.id)?.state).toBe("active");
    } finally {
      release();
      await running;
    }
  });

  it("says Done after a monitor-titled tool, and Working only when output resumes", async () => {
    const h = setup();
    await h.run();
    const states = () => h.panels.map(h.label);
    expect(states()).not.toContain("Monitoring");
    expect(states().at(-1)).toBe("Done");

    vi.useFakeTimers();
    await h.emit({ kind: "agent-text", text: "output resumed" });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(states().at(-1)).toBe("Working");

    await vi.advanceTimersByTimeAsync(10_000);
    expect(states().at(-1)).toBe("Done");
    const last = h.panels.at(-1)!;
    const action = last.fields?.find((field) => field.name === "Action")?.value;
    expect(action).toBe("Resumed — output complete");
    expect(states()).not.toContain("Monitoring");
  });

  it("keeps a finished card's action when a tool from the turn ends late (#1445)", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const h = setup();
    await h.run();
    await vi.advanceTimersByTimeAsync(5_000);
    const action = () => h.panels.at(-1)!.fields?.find(field => field.name === "Action")?.value;
    expect(h.label(h.panels.at(-1)!)).toBe("Done");
    const finished = action();
    const writes = h.writes.length;

    await h.emit({ kind: "tool-update", toolCallId: "t1", status: "completed" } as never);
    await h.emit({ kind: "tool-update", toolCallId: "t1", title: "Monitor the build, still" } as never);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(h.writes).toHaveLength(writes);
    expect(action()).toBe(finished);
    expect(action()).not.toBe("Working…");
  });

  it("projects a durable cancellation onto the card that owned the interrupted turn (#576)", async () => {
    const h = setup();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.runtime.prompt.mockImplementationOnce(async () => {
      entered();
      await gate;
      return { stopReason: "cancelled", cancelled: true };
    });

    const running = h.run();
    await started;
    expect(h.store.turnAttempts.cancel("inbound-1")).toBe(true);
    release();
    await running.catch(() => {});

    const oldCardEdits = h.writes.filter((write) => write.kind === "edit" && write.id === "panel-1");
    const terminal = oldCardEdits.at(-1)?.panel;
    // Protects the live #576 failure: deleting durable terminal projection leaves
    // attempt inbound-1552209792582418483's card stuck at Working after cancellation.
    expect(terminal?.title).toBe("Failed");
    expect(terminal?.fields?.find((field) => field.name === "Action")?.value).toMatch(/^Cancelled/);
  });

  it("settles a superseded turn only on its captured card reference (#576)", async () => {
    simulateRetiredOwnerProcess();
    const h = setup();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.runtime.prompt.mockImplementationOnce(async () => {
      entered();
      await gate;
      return { stopReason: "end_turn" };
    });

    const running = h.run();
    await started;
    const original = h.store.turnAttempts.get("inbound-1")!;
    expect(h.store.turnAttempts.suspendBoot(original.ownerBoot)).toBe(1);
    h.store.turnAttempts.registerOwner("replacement-owner");
    h.store.turnAttempts.claim(
      original.spec,
      original.identity,
      "replacement-owner",
      "inbound"
    );
    const replacement = await h.adapter.sendPanel(
      { platform: "discord", id: "worker" } as never,
      { title: "Working", fields: [{ name: "Action", value: "Replacement turn" }] }
    );

    release();
    await running.catch(() => {});

    const oldCardEdits = h.writes.filter((write) => write.kind === "edit" && write.id === "panel-1");
    const terminal = oldCardEdits.at(-1)?.panel;
    // Protects the owner guard: deleting captured-reference isolation lets stale
    // completion overwrite the replacement card instead of only its own artifact.
    expect(terminal?.title).toBe("Waiting");
    expect(terminal?.fields?.find((field) => field.name === "Action")?.value).toMatch(/^Superseded/);
    expect(h.writes.some((write) => write.kind === "edit" && write.id === replacement.id)).toBe(false);
  });
});
