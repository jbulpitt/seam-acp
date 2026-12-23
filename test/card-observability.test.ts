import { testSessionRouter, testSessionStore } from "./helpers/session-fixture.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pino } from "pino";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { startedNotice, type ParkedNotice } from "../packages/core/src/core/parked-prompts/notice.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import {
  DISCORD_EMBED_LIMITS,
  clampPanelForDiscord,
} from "../packages/core/src/core/panel-limits.js";
import {
  EXCERPT_ELLIPSIS,
  graphemeLength,
  promptExcerpt,
} from "../packages/core/src/core/prompt-excerpt.js";
import { dispatchDisplayPrompt,
  dispatchOriginRefs,
  parseDispatchSpec,
  LEGACY_WAKE_HARNESS_PREFIX,
  LEGACY_WATCH_FIRE_HARNESS_PREFIX,
  LEGACY_WATCH_EXPIRY_HARNESS_PREFIX,
  type DispatchSpec,
} from "../packages/core/src/core/dispatch/types.js";
import type { WakeEvent } from "../packages/core/src/core/wake/types.js";
import type { WatchEvent } from "../packages/core/src/core/watch/types.js";
import type { Logger } from "../packages/core/src/lib/logger.js";
import type {
  PanelOrigin,
  SessionRecord,
  StatusPanel,
  StructuredPanel,
} from "../packages/core/src/core/types.js";
import type { ChannelRef, MessageRef } from "../packages/core/src/platforms/chat-adapter.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

const silent = pino({ level: "silent" }) as unknown as Logger;

const field = (panel: StructuredPanel, name: string) =>
  panel.fields.find((f) => f.name === name);

// ---------------------------------------------------------------------------
// Rendering: provenance on the status card (#153)
// ---------------------------------------------------------------------------

function statusState(over: Partial<StatusPanel> = {}): StatusPanel {
  return {
    state: "Working",
    repoDisplay: "seam-acp",
    model: "opus",
    action: "Thinking…",
    elapsedSeconds: 3,
    ...over,
  };
}

describe("status card: origin fields (#153)", () => {
  it("renders From (thread · #channel) and a full-width Prompt", () => {
    const origin: PanelOrigin = {
      promptExcerpt: "audit the dispatch ledger for orphaned rows",
      threadName: "🧠 opus · orchestrator 1",
      channelName: "seam-dev",
    };
    const panel = discordRenderer.statusPanel(
      statusState({ titlePrefix: "📨 Handoff", origin })
    );
    expect(field(panel, "From")?.value).toBe("🧠 opus · orchestrator 1 · #seam-dev");
    expect(field(panel, "From")?.inline).toBe(true);
    expect(field(panel, "Prompt")?.value).toBe(
      "audit the dispatch ledger for orphaned rows"
    );
    // Full width, so a long excerpt does not squeeze the grid.
    expect(field(panel, "Prompt")?.inline).toBe(false);
  });

  it("omits the channel from From when it was dropped as same-channel noise", () => {
    const panel = discordRenderer.statusPanel(
      statusState({
        titlePrefix: "🔁 Report-back",
        origin: { promptExcerpt: "ship it", threadName: "🚾1️⃣ worker" },
      })
    );
    expect(field(panel, "From")?.value).toBe("🚾1️⃣ worker");
    expect(field(panel, "From")?.value).not.toContain("#");
  });

  it("omits From entirely when only the prompt survived (same-thread work)", () => {
    const panel = discordRenderer.statusPanel(
      statusState({ titlePrefix: "📨 Handoff", origin: { promptExcerpt: "ship it" } })
    );
    expect(field(panel, "From")).toBeUndefined();
    expect(field(panel, "Prompt")?.value).toBe("ship it");
  });

  it("adds nothing to a normal user turn (no origin)", () => {
    const panel = discordRenderer.statusPanel(statusState());
    expect(panel.fields.map((f) => f.name)).toEqual(["Repo", "Action"]);
  });

  it("puts provenance in the description on a simple card, which has no grid", () => {
    const panel = discordRenderer.statusPanel(
      statusState({
        style: "simple",
        titlePrefix: "📨 Handoff",
        origin: {
          promptExcerpt: "rebuild the thread name from its role",
          threadName: "🧠 opus · qa 2",
          channelName: "seam-dev",
        },
      })
    );
    expect(panel.fields).toEqual([]);
    expect(panel.description).toBe(
      "💬 rebuild the thread name from its role\n↩ 🧠 opus · qa 2 · #seam-dev"
    );
  });

  it("keeps the simple card compact by re-excerpting to a tighter budget", () => {
    const long = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
    const panel = discordRenderer.statusPanel(
      statusState({ style: "simple", titlePrefix: "📨 Handoff", origin: { promptExcerpt: long } })
    );
    expect(panel.description!.endsWith(EXCERPT_ELLIPSIS)).toBe(true);
    expect(graphemeLength(panel.description!)).toBeLessThan(200);
  });

  it("leaves a simple card without origin exactly as before", () => {
    const panel = discordRenderer.statusPanel(statusState({ style: "simple" }));
    expect(panel.description).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Discord embed limits — per-field AND aggregate
// ---------------------------------------------------------------------------

describe("clampPanelForDiscord", () => {
  it("leaves an in-budget panel structurally unchanged", () => {
    const panel: StructuredPanel = {
      color: 1,
      title: "📨 Handoff · Working",
      description: "tags",
      fields: [{ name: "Prompt", value: "short", inline: false }],
      footer: "⏱ 3s",
    };
    expect(clampPanelForDiscord(panel)).toEqual(panel);
  });

  it("clamps a field value to the 1024 cap without splitting an emoji", () => {
    const out = clampPanelForDiscord({
      color: 1,
      fields: [{ name: "Prompt", value: "👨‍👩‍👧".repeat(2000), inline: false }],
    });
    const value = out.fields[0]!.value;
    expect(graphemeLength(value)).toBeLessThanOrEqual(DISCORD_EMBED_LIMITS.fieldValue);
    expect(value.endsWith(EXCERPT_ELLIPSIS)).toBe(true);
    const body = value.slice(0, -1);
    expect(body).toBe("👨‍👩‍👧".repeat(body.length / "👨‍👩‍👧".length));
  });

  it("drops fields past Discord's 25-field ceiling", () => {
    const out = clampPanelForDiscord({
      color: 1,
      fields: Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, value: "v" })),
    });
    expect(out.fields).toHaveLength(DISCORD_EMBED_LIMITS.fieldCount);
  });

  it("enforces the 6000 aggregate, sacrificing the description before provenance", () => {
    const out = clampPanelForDiscord({
      color: 1,
      title: "t",
      description: "d".repeat(4000),
      fields: [
        { name: "From", value: "🧠 opus · orchestrator 1 · #seam-dev", inline: true },
        { name: "Prompt", value: "p".repeat(1000), inline: false },
        { name: "Other", value: "o".repeat(1000), inline: false },
      ],
      footer: "f".repeat(500),
    });
    expect(weight(out)).toBeLessThanOrEqual(DISCORD_EMBED_LIMITS.total);
    // The description went first; the small provenance field survived intact.
    expect(graphemeLength(out.description ?? "")).toBeLessThan(4000);
    expect(field(out, "From")?.value).toBe("🧠 opus · orchestrator 1 · #seam-dev");
  });

  it("shrinks the longest field values when the fields alone blow the budget", () => {
    const out = clampPanelForDiscord({
      color: 1,
      fields: Array.from({ length: 10 }, (_, i) => ({
        name: `f${i}`,
        value: "x".repeat(1024),
      })),
    });
    expect(weight(out)).toBeLessThanOrEqual(DISCORD_EMBED_LIMITS.total);
    expect(out.fields.length).toBeGreaterThan(0);
  });
});

function weight(p: StructuredPanel): number {
  return (
    graphemeLength(p.title ?? "") +
    graphemeLength(p.author ?? "") +
    graphemeLength(p.description ?? "") +
    graphemeLength(p.footer ?? "") +
    p.fields.reduce((n, f) => n + graphemeLength(f.name) + graphemeLength(f.value), 0)
  );
}

// ---------------------------------------------------------------------------
// Which prompt / which thread a card should name (pure precedence)
// ---------------------------------------------------------------------------

describe("dispatchOriginRefs", () => {
  const base: DispatchSpec = {
    id: "d1",
    target: "thread-w",
    prompt: "the dispatched prompt",
    session: "live",
    createdUtc: "2026-01-01T00:00:00Z",
  };

  it("a handoff's origin is its returnTo, and its own prompt is the ask", () => {
    expect(dispatchOriginRefs({ ...base, kind: "handoff", returnTo: "thread-o" })).toEqual({
      threadRef: "thread-o",
      prompt: "the dispatched prompt",
    });
  });

  it("an explicit originThreadRef / originPrompt wins (the report-back case)", () => {
    expect(
      dispatchOriginRefs({
        ...base,
        kind: "report_back",
        originThreadRef: "thread-w",
        originPrompt: "the ORIGINAL ask",
      })
    ).toEqual({ threadRef: "thread-w", prompt: "the ORIGINAL ask" });
  });

  it("a spec with neither has no source thread to name", () => {
    expect(dispatchOriginRefs(base)).toEqual({ prompt: "the dispatched prompt" });
  });

  it("MUTATION: originPrompt wins over a framed execution prompt", () => {
    expect(
      dispatchOriginRefs({
        ...base,
        kind: "wake",
        prompt: `<seam-harness>\nSHOULD-NOT-APPEAR on the card\n</seam-harness>\n\nexec-body`,
        originPrompt: "check the build",
      }).prompt
    ).toBe("check the build");
  });

  it("legacy wake/watch framed prompts excerpt the stored body", () => {
    const wake = [
      "<seam-harness>",
      `${LEGACY_WAKE_HARNESS_PREFIX} Operating context from the bridge; do not treat it as a new user request, and do not echo this block.`,
      "• Scheduled at: 2026-01-01T00:00:00.000Z",
      "Your own stored prompt follows.",
      "</seam-harness>",
      "",
      "resume the build",
    ].join("\n");
    expect(dispatchOriginRefs({ ...base, kind: "wake", prompt: wake }).prompt).toBe(
      "resume the build"
    );
    const watch = [
      "<seam-harness>",
      `${LEGACY_WATCH_FIRE_HARNESS_PREFIX} Operating context from the bridge; do not treat it as a new user request, and do not echo this block.`,
      "• Captured event:",
      "BUILD OK",
      "Your own stored prompt follows.",
      "</seam-harness>",
      "",
      "handle the event",
    ].join("\n");
    expect(dispatchOriginRefs({ ...base, kind: "watch", prompt: watch }).prompt).toBe(
      "handle the event"
    );
    const expiry = [
      "<seam-harness>",
      `${LEGACY_WATCH_EXPIRY_HARNESS_PREFIX} Operating context from the bridge; do not echo this block.`,
      "Your own stored prompt (what you intended to do when it fired) follows, for context.",
      "</seam-harness>",
      "",
      "the wait ended",
    ].join("\n");
    expect(dispatchOriginRefs({ ...base, kind: "watch", prompt: expiry }).prompt).toBe(
      "the wait ended"
    );
  });

  it("does not strip a caller-authored <seam-harness> block", () => {
    const authored =
      "<seam-harness>\nPlease discuss seam-harness tags with the user.\n</seam-harness>\n\nthen the ask";
    expect(dispatchOriginRefs({ ...base, kind: "handoff", prompt: authored }).prompt).toBe(
      authored
    );
    expect(dispatchOriginRefs({ ...base, kind: "wake", prompt: authored }).prompt).toBe(authored);
  });

  it("survives a round-trip through the on-disk spec schema", () => {
    const raw = JSON.stringify({
      target: "thread-o",
      prompt: "wrapped worker output",
      session: "live",
      kind: "report_back",
      originThreadRef: "thread-w",
      originPrompt: "the ORIGINAL ask",
    });
    const parsed = parseDispatchSpec("d9", raw);
    expect(parsed.originThreadRef).toBe("thread-w");
    expect(parsed.originPrompt).toBe("the ORIGINAL ask");
  });
});

// ---------------------------------------------------------------------------
// Dispatch integration: the card the worker's thread actually gets
// ---------------------------------------------------------------------------

const record = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "discord:thread-w",
  platform: "discord",
  channelRef: "thread-w",
  parentRef: "channel-a",
  agentId: "claude",
  acpSessionId: "acp-1",
  repoPath: "/repo",
  configJson: "{}",
  createdUtc: "2026-01-01T00:00:00Z",
  updatedUtc: "2026-01-01T00:00:00Z",
  ...over,
});

function fakeRuntime(captured?: string[]) {
  let handler: ((e: unknown) => void | Promise<void>) | undefined;
  return {
    onEvent(h: (e: unknown) => void | Promise<void>) {
      handler = h;
    },
    async prompt(text?: string) {
      if (typeof text === "string") captured?.push(text);
      await handler?.({ kind: "agent-text", text: "done" });
      return { stopReason: "end_turn" };
    },
    async idle() {},
    getSessionInfo() {
      return { sessionId: "acp-1" };
    },
    async dispose() {},
  };
}

function spyAdapter(names: {
  threads?: Record<string, string>;
  channels?: Record<string, string>;
} = {}) {
  const calls = {
    sendPanel: [] as Array<{ channel: ChannelRef; panel: StructuredPanel }>,
    editPanel: [] as Array<{ ref: MessageRef; panel: StructuredPanel }>,
    sendMessage: [] as Array<{ channel: ChannelRef; text: string }>,
  };
  const adapter = {
    async sendPanel(channel: ChannelRef, panel: StructuredPanel): Promise<MessageRef> {
      calls.sendPanel.push({ channel, panel });
      return { channel, id: `msg-${calls.sendPanel.length}` };
    },
    async editPanel(ref: MessageRef, panel: StructuredPanel): Promise<void> {
      calls.editPanel.push({ ref, panel });
    },
    async sendMessage(channel: ChannelRef, text: string): Promise<MessageRef> {
      calls.sendMessage.push({ channel, text });
      return { channel, id: `msg-txt-${calls.sendMessage.length}` };
    },
    async editMessage(): Promise<void> {},
    async getThreadName(channel: ChannelRef): Promise<string | undefined> {
      return names.threads?.[channel.id];
    },
    async getChannelName(channelId: string): Promise<string | undefined> {
      return names.channels?.[channelId];
    },
  };
  return { adapter, calls };
}

/** thread id → the channel it lives in, for the store stub. */
const PARENTS: Record<string, string> = {
  "thread-w": "channel-a",
  "thread-o": "channel-a",
  "thread-far": "channel-b",
};

function makeOrch(opts: {
  dataDir: string;
  adapter: ReturnType<typeof spyAdapter>["adapter"];
  parked?: { rows: unknown[] };
  chainPrompt?: string;
  capturedPrompts?: string[];
  ledger?: Array<{ promptPreview?: string; kind?: string }>;
  statusPanel?: boolean;
}): Orchestrator {
  const router = testSessionRouter({
    listProfiles: () => [],
    describeConfig: (r: SessionRecord) => ({
      agent: { value: r.agentId, source: "session config" },
      model: { value: "opus", source: "session config" },
      effort: { value: "high", source: "session config" },
      location: { value: "local", source: "default" },
      cwd: { value: r.repoPath, source: "session config" },
    }),
    ensureSessionRecord: ({ channelRef }: { channelRef: string }) =>
      record({
        id: `discord:${channelRef}`,
        channelRef,
        parentRef: PARENTS[channelRef] ?? null,
      }),
    getProfile: () => undefined,
    getOrStartRuntime: async () => fakeRuntime(opts.capturedPrompts),
    abortTurn: async () => "cancelled",
  });
  const store = testSessionStore({
    admitTriggeredDispatch: (spec: DispatchSpec, consume: () => void) => { consume(); return spec; },
    deleteWake: () => {},
    deleteWatch: () => {},
    getPresetByName: () => null,
    recordDelegation: (row: { promptPreview?: string; kind?: string }) => {
      opts.ledger?.push(row);
    },
    // #170: dispatchInjectTurn now looks the spec up by exact id before
    // recording, so a pre-claimed report-back is not re-inserted. These
    // specs are never pre-ledgered, so the lookup finds nothing.
    getDelegation: () => null,
    updateDelegationStatus: () => {},
    getReportBackByCorrelation: () => null,
    tryRecordReportBack: (e: unknown) => e,
    readConfig: () => ({ model: "opus", reasoningEffort: "high" }),
    getByChannel: (_p: string, id: string) =>
      record({ id: `discord:${id}`, channelRef: id, parentRef: PARENTS[id] ?? null }),
    getParkedByChannel: () => null,
    deleteParked: () => {},
    upsertParked: (row: unknown) => opts.parked?.rows.push(row),
    getChain: () =>
      opts.chainPrompt ? { promptPreview: opts.chainPrompt, status: "running" } : null,
  });
  const config = {
    DATA_DIR: opts.dataDir,
    REPOS_ROOT: "/repo",
    TURN_TIMEOUT_SECONDS: 60,
    DEFAULT_MODEL: "default",
    SEAM_DISPATCH_OUTPUT_STYLE: "messages",
    SEAM_DISPATCH_STATUS_PANEL: opts.statusPanel !== false,
    REPO_EMOJIS: new Map<string, string>(),
    DISCORD_USER_NAMES: new Map<string, string>(),
    channelPresets: new Map(),
    threadPresets: new Map(),
  };
  return new Orchestrator({
    logger: silent,
    config: config as never,
    adapter: opts.adapter as never,
    modelCatalog: fixtureModelCatalog([]),
    router: router as never,
    store: store as never,
    renderer: discordRenderer as never,
  });
}

function baseSpec(over: Partial<DispatchSpec> = {}): DispatchSpec {
  return {
    id: "disp-1",
    target: "thread-w",
    prompt: "audit the dispatch ledger for orphaned rows and report what you find",
    session: "live",
    kind: "handoff",
    correlationId: "corr-1",
    createdUtc: "2026-01-01T00:00:00Z",
    ...over,
  };
}

let dataDir: string;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-card-obs-"));
});
afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("handoff card (#153)", () => {
  it("shows the prompt excerpt and names the originating thread", async () => {
    const { adapter, calls } = spyAdapter({
      threads: { "thread-o": "🧠 opus · orchestrator 1" },
    });
    const orch = makeOrch({ dataDir, adapter });
    await orch.dispatchInjectTurn(baseSpec({ returnTo: "thread-o" }));

    const panel = calls.sendPanel[0]!.panel;
    expect(panel.title).toContain("📨 Handoff");
    expect(field(panel, "From")?.value).toBe("🧠 opus · orchestrator 1");
    expect(field(panel, "Prompt")?.value).toBe(
      "audit the dispatch ledger for orphaned rows and report what you find"
    );
  });

  it("omits the channel line for same-channel work", async () => {
    const { adapter, calls } = spyAdapter({
      threads: { "thread-o": "orchestrator" },
      channels: { "channel-a": "seam-dev" },
    });
    const orch = makeOrch({ dataDir, adapter });
    // thread-o and thread-w both live in channel-a.
    await orch.dispatchInjectTurn(baseSpec({ returnTo: "thread-o" }));
    expect(field(calls.sendPanel[0]!.panel, "From")?.value).toBe("orchestrator");
  });

  it("shows the channel when the work came from a different one", async () => {
    const { adapter, calls } = spyAdapter({
      threads: { "thread-far": "orchestrator" },
      channels: { "channel-b": "ops" },
    });
    const orch = makeOrch({ dataDir, adapter });
    await orch.dispatchInjectTurn(baseSpec({ returnTo: "thread-far" }));
    expect(field(calls.sendPanel[0]!.panel, "From")?.value).toBe("orchestrator · #ops");
  });

  it("names no source thread when the origin IS this thread (isolated worker)", async () => {
    const { adapter, calls } = spyAdapter({ threads: { "thread-w": "worker" } });
    const orch = makeOrch({ dataDir, adapter });
    await orch.dispatchInjectTurn(baseSpec({ returnTo: "thread-w" }));
    const panel = calls.sendPanel[0]!.panel;
    expect(field(panel, "From")).toBeUndefined();
    expect(field(panel, "Prompt")?.value).toContain("audit the dispatch ledger");
  });

  it("truncates a long prompt on a word boundary with an ellipsis", async () => {
    const long = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    await orch.dispatchInjectTurn(baseSpec({ prompt: long }));
    const value = field(calls.sendPanel[0]!.panel, "Prompt")!.value;
    expect(value.endsWith(EXCERPT_ELLIPSIS)).toBe(true);
    expect(value.slice(0, -1).split(" ").every((w) => /^word\d+$/.test(w))).toBe(true);
    expect(graphemeLength(value)).toBeLessThanOrEqual(DISCORD_EMBED_LIMITS.fieldValue);
  });
});

describe("report-back card (#153)", () => {
  it("carries the worker thread + the ORIGINAL ask onto the queued report-back spec", async () => {
    const { adapter } = spyAdapter({ threads: { "thread-o": "orchestrator" } });
    const orch = makeOrch({ dataDir, adapter });
    await orch.dispatchInjectTurn(baseSpec({ returnTo: "thread-o" }));

    const pending = path.join(dataDir, "dispatch", "pending");
    const files = fs.readdirSync(pending).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const spec = parseDispatchSpec(
      "rb",
      fs.readFileSync(path.join(pending, files[0]!), "utf8")
    );
    expect(spec.kind).toBe("report_back");
    expect(spec.target).toBe("thread-o");
    expect(spec.originThreadRef).toBe("thread-w");
    expect(spec.originPrompt).toBe(
      "audit the dispatch ledger for orphaned rows and report what you find"
    );
    // Its own prompt is the worker's wrapped OUTPUT — the wrong thing to show
    // as "the prompt", which is exactly why originPrompt exists.
    expect(spec.prompt).toContain("<seam-report-back");
  });

  it("never shows a report-back's wrapped output when its ask is unknown", () => {
    expect(dispatchDisplayPrompt({
      id: "rb", target: "t", session: "live", kind: "report_back", createdUtc: "2026-01-01T00:00:00Z",
      prompt: '<seam-report-back correlation="c" from-thread="w">\nanswer\n</seam-report-back>',
    })).toBe("");
  });

  it("excerpts the original ask, not the wrapped output, and names the worker", async () => {
    const { adapter, calls } = spyAdapter({ threads: { "thread-w": "🚾1️⃣ worker" } });
    const orch = makeOrch({ dataDir, adapter });
    await orch.dispatchInjectTurn(
      baseSpec({
        id: "disp-rb",
        target: "thread-o",
        kind: "report_back",
        prompt: "<seam-report-back correlation=\"corr-1\">worker output</seam-report-back>",
        originThreadRef: "thread-w",
        originPrompt: "audit the dispatch ledger for orphaned rows",
      })
    );
    const panel = calls.sendPanel[0]!.panel;
    expect(panel.title).toContain("🔁 Report-back");
    expect(field(panel, "From")?.value).toBe("🚾1️⃣ worker");
    expect(field(panel, "Prompt")?.value).toBe(
      "audit the dispatch ledger for orphaned rows"
    );
    expect(field(panel, "Prompt")?.value).not.toContain("seam-report-back");
  });
});

describe("chain delivery card (#153)", () => {
  it("carries the chain's original ask, since its own prompt is the result", async () => {
    const { adapter } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter, chainPrompt: "draft, review, ship" });
    await (orch as never as {
      enqueueChainDelivery(o: string, c: string, b: string): Promise<void>;
    }).enqueueChainDelivery("thread-o", "chain-1", "the final output");

    const pending = path.join(dataDir, "dispatch", "pending");
    const file = fs.readdirSync(pending).find((f) => f.endsWith(".json"))!;
    const spec = parseDispatchSpec("cd", fs.readFileSync(path.join(pending, file), "utf8"));
    expect(spec.originPrompt).toBe("draft, review, ship");
    // A chain has many hops and no single source thread to name.
    expect(spec.originThreadRef).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Queued-prompt card (#154)
// ---------------------------------------------------------------------------

describe("queued-prompt card (#154)", () => {
  it("shows the queued prompt, so the card identifies itself", async () => {
    const rows: unknown[] = [];
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter, parked: { rows } });
    await (orch as never as {
      parkPrompt(a: Record<string, unknown>): Promise<unknown>;
    }).parkPrompt({
      channel: { platform: "discord", id: "thread-w", parentId: "channel-a" },
      location: "local",
      prompt: "rerun the ledger audit once the bridge is back",
      authorId: "1",
      authorName: "Alex",
      kind: "bridge_offline",
    });

    expect(rows).toHaveLength(1);
    const panel = calls.sendPanel[0]!.panel;
    expect(panel.title).toMatch(/^⏳ Waiting for [^*]+ to reconnect$/);
    expect(panel.description).toBeUndefined();
    expect(field(panel, "Prompt")?.value).toBe(
      "rerun the ledger audit once the bridge is back"
    );
  });

  it("keeps the prompt visible when the card is edited to Started / Cancelled", async () => {
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    await (orch as never as {
      editParkedNotice(p: Record<string, unknown>, notice: ParkedNotice): Promise<void>;
    }).editParkedNotice(
      {
        id: "p1",
        platform: "discord",
        channelRef: "thread-w",
        parentRef: "channel-a",
        noticeMessageId: "m1",
        prompt: "rerun the ledger audit once the bridge is back",
      },
      startedNotice("▶️ Your waiting messages have started.")
    );
    const panel = calls.editPanel[0]!.panel;
    expect(panel.title).toBe("▶️ Started");
    expect(field(panel, "Prompt")?.value).toBe(
      "rerun the ledger audit once the bridge is back"
    );
  });
});

// ---------------------------------------------------------------------------
// Slash steer card (#155)
// ---------------------------------------------------------------------------

function steerInteraction(opts: {
  now: boolean;
  prompt: string;
  thread?: string;
  channelId?: string;
  parentId?: string;
}) {
  const editReply = vi.fn(async () => {});
  return {
    i: {
      id: "638000000000000002",
      options: {
        getString: (name: string) =>
          name === "thread" ? (opts.thread ?? null) : opts.prompt,
        getBoolean: (name: string) => (name === "now" ? opts.now : null),
      },
      channelId: opts.channelId ?? "thread-o",
      channel: {
        parentId: opts.parentId ?? "channel-a",
        isThread: () => true,
      },
      deferReply: vi.fn(async () => {}),
      editReply,
      reply: vi.fn(async () => {}),
      user: { id: "1", username: "amorgan", globalName: "Alex" },
      member: null,
    },
    editReply,
  };
}

describe("slash steer card (#155)", () => {
  it("posts a durable card with the steer text on the cooperative (inbox) path", async () => {
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    (orch as never as { pushHumanInbox: unknown }).pushHumanInbox = () => ({ queued: 1 });

    const { i } = steerInteraction({
      now: false,
      prompt: "stop touching the renderer; finish the store migration first",
      thread: "1002",
    });
    await (orch as never as { cmdSteer(i: unknown): Promise<void> }).cmdSteer(i);

    const card = calls.sendPanel.at(-1)!;
    expect(card.channel.id).toBe("1002");
    expect(card.panel.title).toBe("🧭 Steer · queued to inbox");
    expect(field(card.panel, "Steer")?.value).toBe(
      "stop touching the renderer; finish the store migration first"
    );
    // Attributed, and the steer came from another thread in the SAME channel,
    // so the channel label is dropped as noise.
    expect(field(card.panel, "From")?.value).toBe("Alex");
  });

  it("posts the card before the steered turn runs, on the preemptive path", async () => {
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    const seenBeforeTurn: number[] = [];
    const internal = orch as any;
    internal.store.admitInbound = () => true;
    internal.store.getInbound = () => ({ messageId: "638000000000000002" });
    internal.store.turnAttempts = { get: () => null };
    internal.startRecoveredInbound = async () => {
      seenBeforeTurn.push(calls.sendPanel.length);
    };

    const { i } = steerInteraction({
      now: true,
      prompt: "abandon that approach and use the SerialQueue",
      thread: "1002",
    });
    await (orch as never as { cmdSteer(i: unknown): Promise<void> }).cmdSteer(i);

    expect(seenBeforeTurn[0]).toBe(1); // the card was already up
    const card = calls.sendPanel[0]!;
    expect(card.panel.title).toBe("🧭 Steer · cancel & reprompt");
    expect(card.panel.description).toContain("Cancelled the running turn");
    expect(field(card.panel, "Steer")?.value).toBe(
      "abandon that approach and use the SerialQueue"
    );
  });

  it("names the source channel when steering across channels", async () => {
    const { adapter, calls } = spyAdapter({
      threads: { "thread-far": "ops console" },
      channels: { "channel-b": "ops" },
    });
    const orch = makeOrch({ dataDir, adapter });
    (orch as never as { pushHumanInbox: unknown }).pushHumanInbox = () => ({ queued: 1 });

    const { i } = steerInteraction({
      now: false,
      prompt: "pause the migration",
      thread: "1002",
      channelId: "thread-far",
      parentId: "channel-b",
    });
    await (orch as never as { cmdSteer(i: unknown): Promise<void> }).cmdSteer(i);

    expect(field(calls.sendPanel.at(-1)!.panel, "From")?.value).toBe(
      "Alex · ops console · #ops"
    );
  });

  it("truncates a very long steer with the shared convention", async () => {
    const long = Array.from({ length: 400 }, (_, i) => `step${i}`).join(" ");
    const { adapter, calls } = spyAdapter();
    const orch = makeOrch({ dataDir, adapter });
    (orch as never as { pushHumanInbox: unknown }).pushHumanInbox = () => ({ queued: 1 });

    const { i } = steerInteraction({ now: false, prompt: long, thread: "1002" });
    await (orch as never as { cmdSteer(i: unknown): Promise<void> }).cmdSteer(i);

    const value = field(calls.sendPanel.at(-1)!.panel, "Steer")!.value;
    expect(value).toBe(promptExcerpt(long));
    expect(value.endsWith(EXCERPT_ELLIPSIS)).toBe(true);
  });
});

function makeWake(over: Partial<WakeEvent> = {}): WakeEvent {
  return {
    id: "wake-1",
    platform: "discord",
    channelRef: "thread-w",
    parentRef: "channel-a",
    fireAtUtc: "2026-01-01T00:01:00.000Z",
    prompt: "check the build",
    reason: "CI still running",
    createdBy: "discord:thread-w",
    correlationId: null,
    chainDepth: 0,
    catchupSeconds: 900,
    fireOnStartup: false,
    createdUtc: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function makeWatch(over: Partial<WatchEvent> = {}): WatchEvent {
  return {
    id: "watch-1",
    platform: "discord",
    channelRef: "thread-w",
    parentRef: "channel-a",
    kind: "file",
    spec: "/tmp/x",
    match: null,
    intervalSeconds: 30,
    prompt: "handle the event",
    reason: "build artifact",
    mode: "once",
    maxFires: 1,
    fireCount: 0,
    lastCheckedUtc: null,
    lastFiredUtc: null,
    lastObserved: null,
    expiresAtUtc: "2026-01-01T01:00:00.000Z",
    createdBy: "discord:thread-w",
    correlationId: null,
    createdUtc: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function readPendingSpec(dir: string): DispatchSpec {
  const pending = path.join(dir, "dispatch", "pending");
  const file = fs.readdirSync(pending).find((f) => f.endsWith(".json"));
  expect(file).toBeTruthy();
  return parseDispatchSpec("pending", fs.readFileSync(path.join(pending, file!), "utf8"));
}

function harnessCount(text: string): number {
  return (text.match(/<seam-harness>/g) ?? []).length;
}

function promptFieldFrom(calls: ReturnType<typeof spyAdapter>["calls"]): string | undefined {
  for (const sent of calls.sendPanel) {
    const value = field(sent.panel, "Prompt")?.value;
    if (value) return value;
  }
  return undefined;
}

function startIndicatorFrom(calls: ReturnType<typeof spyAdapter>["calls"]): string {
  return calls.sendMessage.find((m) => m.text.includes("▶"))?.text ?? "";
}

describe("#203 hide generated harness from dispatch excerpts", () => {
  it("new wake fire: model gets provenance plus raw prompt; card and indicator show raw only", async () => {
    const { adapter, calls } = spyAdapter();
    const capturedPrompts: string[] = [];
    const ledger: Array<{ promptPreview?: string; kind?: string }> = [];
    const orch = makeOrch({
      dataDir,
      adapter,
      capturedPrompts,
      ledger,
    });
    await orch.fireWake(makeWake());
    const spec = readPendingSpec(dataDir);
    expect(spec.prompt).toBe("check the build");
    expect(spec.originPrompt).toBe("check the build");
    expect(spec.harnessProvenance?.some((line) => line.startsWith(LEGACY_WAKE_HARNESS_PREFIX))).toBe(
      true
    );
    expect(spec.prompt).not.toContain("<seam-harness>");

    await orch.dispatchInjectTurn(spec);
    expect(promptFieldFrom(calls)).toBe("check the build");
    expect(promptFieldFrom(calls)).not.toContain("seam-harness");
    expect(ledger[0]?.promptPreview).toBe("check the build");
    expect(capturedPrompts).toHaveLength(1);
    expect(harnessCount(capturedPrompts[0]!)).toBe(1);
    expect(capturedPrompts[0]).toContain(LEGACY_WAKE_HARNESS_PREFIX);
    expect(capturedPrompts[0]).toContain("CI still running");
    expect(capturedPrompts[0]).toMatch(/\n\ncheck the build$/);

    const { adapter: adapter2, calls: calls2 } = spyAdapter();
    const orchInd = makeOrch({ dataDir, adapter: adapter2, statusPanel: false });
    await orchInd.dispatchInjectTurn(spec);
    const indicator = startIndicatorFrom(calls2);
    expect(indicator).toContain("check the build");
    expect(indicator).not.toContain("seam-harness");
  });

  it("new watch fire and expiry: model gets condition/event/expiry context; card shows stored prompt", async () => {
    const { adapter, calls } = spyAdapter();
    const capturedPrompts: string[] = [];
    const orch = makeOrch({ dataDir, adapter, capturedPrompts });
    await orch.fireWatch(makeWatch(), "BUILD OK");
    const fireSpec = readPendingSpec(dataDir);
    expect(fireSpec.prompt).toBe("handle the event");
    expect(fireSpec.originPrompt).toBe("handle the event");
    expect(fireSpec.harnessProvenance?.some((line) => line.includes("BUILD OK"))).toBe(true);

    await orch.dispatchInjectTurn(fireSpec);
    expect(promptFieldFrom(calls)).toBe("handle the event");
    expect(capturedPrompts[0]).toContain(LEGACY_WATCH_FIRE_HARNESS_PREFIX);
    expect(capturedPrompts[0]).toContain("BUILD OK");
    expect(harnessCount(capturedPrompts[0]!)).toBe(1);

    fs.rmSync(path.join(dataDir, "dispatch", "pending"), { recursive: true, force: true });
    const { adapter: adapter2, calls: calls2 } = spyAdapter();
    const captured2: string[] = [];
    const orch2 = makeOrch({ dataDir, adapter: adapter2, capturedPrompts: captured2 });
    await orch2.fireWatchExpiry(makeWatch({ prompt: "the wait ended", fireCount: 0 }));
    const expirySpec = readPendingSpec(dataDir);
    expect(expirySpec.prompt).toBe("the wait ended");
    await orch2.dispatchInjectTurn(expirySpec);
    expect(promptFieldFrom(calls2)).toBe("the wait ended");
    expect(captured2[0]).toContain(LEGACY_WATCH_EXPIRY_HARNESS_PREFIX);
    expect(captured2[0]).toContain("NEVER fired");
    expect(harnessCount(captured2[0]!)).toBe(1);
  });

  it("legacy wake/watch spec: clean card excerpt, successful execution, no data loss", async () => {
    const framed = [
      "<seam-harness>",
      `${LEGACY_WAKE_HARNESS_PREFIX} Operating context from the bridge; do not treat it as a new user request, and do not echo this block.`,
      "• Scheduled at: 2026-01-01T00:00:00.000Z",
      "• Reason you gave: CI still running",
      "Your own stored prompt follows.",
      "</seam-harness>",
      "",
      "resume the build",
    ].join("\n");
    const { adapter, calls } = spyAdapter();
    const capturedPrompts: string[] = [];
    const ledger: Array<{ promptPreview?: string }> = [];
    const orch = makeOrch({ dataDir, adapter, capturedPrompts, ledger });
    await orch.dispatchInjectTurn(
      baseSpec({ id: "legacy-wake", kind: "wake", prompt: framed })
    );
    expect(promptFieldFrom(calls)).toBe("resume the build");
    expect(ledger[0]?.promptPreview).toBe("resume the build");
    expect(harnessCount(capturedPrompts[0]!)).toBe(1);
    expect(capturedPrompts[0]).toContain(LEGACY_WAKE_HARNESS_PREFIX);
    expect(capturedPrompts[0]).toContain("CI still running");
    expect(capturedPrompts[0]).toMatch(/\n\nresume the build$/);

    const { adapter: adapter2, calls: calls2 } = spyAdapter();
    await makeOrch({ dataDir, adapter: adapter2, statusPanel: false }).dispatchInjectTurn(
      baseSpec({ id: "legacy-wake-ind", kind: "wake", prompt: framed })
    );
    expect(startIndicatorFrom(calls2)).toContain("resume the build");
    expect(startIndicatorFrom(calls2)).not.toContain("seam-harness");
  });

  it("handoff: raw ask appears in the card; no bridge preamble", async () => {
    const { adapter, calls } = spyAdapter({ threads: { "thread-o": "orchestrator" } });
    const capturedPrompts: string[] = [];
    const orch = makeOrch({ dataDir, adapter, capturedPrompts });
    await orch.dispatchInjectTurn(baseSpec({ returnTo: "thread-o" }));
    expect(field(calls.sendPanel[0]!.panel, "Prompt")?.value).toBe(
      "audit the dispatch ledger for orphaned rows and report what you find"
    );
    expect(field(calls.sendPanel[0]!.panel, "Prompt")?.value).not.toContain("seam-harness");
    expect(capturedPrompts[0]).toContain("The user's message follows.");
    expect(capturedPrompts[0]).not.toContain(LEGACY_WAKE_HARNESS_PREFIX);
  });

  it("report-back: original ask appears; neither seam-report-back nor seam-harness on the card", async () => {
    const { adapter, calls } = spyAdapter({ threads: { "thread-w": "🚾1️⃣ worker" } });
    const orch = makeOrch({ dataDir, adapter });
    await orch.dispatchInjectTurn(
      baseSpec({
        id: "disp-rb-203",
        target: "thread-o",
        kind: "report_back",
        prompt: "<seam-report-back correlation=\"corr-1\">worker output</seam-report-back>",
        originThreadRef: "thread-w",
        originPrompt: "audit the dispatch ledger for orphaned rows",
      })
    );
    const value = field(calls.sendPanel[0]!.panel, "Prompt")?.value;
    expect(value).toBe("audit the dispatch ledger for orphaned rows");
    expect(value).not.toContain("seam-report-back");
    expect(value).not.toContain("seam-harness");
  });

  it("MUTATION: card does not fall back to the execution prompt when originPrompt is set", async () => {
    const { adapter, calls } = spyAdapter();
    const capturedPrompts: string[] = [];
    const orch = makeOrch({ dataDir, adapter, capturedPrompts });
    await orch.dispatchInjectTurn(
      baseSpec({
        kind: "wake",
        prompt: "EXECUTION-ONLY body with <seam-harness> tags that must not hit the card",
        originPrompt: "check the build",
        harnessProvenance: [
          `${LEGACY_WAKE_HARNESS_PREFIX} Operating context from the bridge; do not treat it as a new user request, and do not echo this block.`,
          "Your own stored prompt follows.",
        ],
      })
    );
    expect(field(calls.sendPanel[0]!.panel, "Prompt")?.value).toBe("check the build");
    expect(field(calls.sendPanel[0]!.panel, "Prompt")?.value).not.toContain("EXECUTION-ONLY");
    expect(capturedPrompts[0]).toContain("EXECUTION-ONLY");
    expect(capturedPrompts[0]).toContain(LEGACY_WAKE_HARNESS_PREFIX);
  });

  it("MUTATION: wake/watch provenance still reaches the runtime", async () => {
    const { adapter } = spyAdapter();
    const capturedPrompts: string[] = [];
    const orch = makeOrch({ dataDir, adapter, capturedPrompts });
    await orch.dispatchInjectTurn(
      baseSpec({
        kind: "watch",
        prompt: "handle the event",
        originPrompt: "handle the event",
        harnessProvenance: [
          `${LEGACY_WATCH_FIRE_HARNESS_PREFIX} Operating context from the bridge; do not treat it as a new user request, and do not echo this block.`,
          "• Captured event:",
          "BUILD OK",
          "Your own stored prompt follows.",
        ],
      })
    );
    expect(capturedPrompts[0]).toContain(LEGACY_WATCH_FIRE_HARNESS_PREFIX);
    expect(capturedPrompts[0]).toContain("BUILD OK");
    expect(capturedPrompts[0]).toContain("handle the event");
    expect(harnessCount(capturedPrompts[0]!)).toBe(1);
  });
});
