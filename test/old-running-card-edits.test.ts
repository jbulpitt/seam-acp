import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SnowflakeUtil } from "discord.js";
import { DiscordAdapter } from "../packages/core/src/platforms/discord/adapter.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { DispatchStatusPanel } from "../packages/core/src/core/dispatch-status-panel.js";
import { renderStatusPanel, TurnStatus } from "../packages/core/src/core/status-panel.js";
import type { StructuredPanel, TurnState } from "../packages/core/src/core/types.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-24T12:00:00Z");

function card(ageMinutes: number, sequence = 1) {
  const id = String(SnowflakeUtil.generate({ timestamp: NOW - ageMinutes * MINUTE, increment: BigInt(sequence) }));
  return { channel: { platform: "discord", id: "thread" }, id };
}

function panel(action: string, state: TurnState = "Working"): StructuredPanel {
  const status = new TurnStatus({ model: "fixture-model", repoDisplay: "/fixture" });
  status.setState(state);
  status.setAction(action);
  return renderStatusPanel(discordRenderer, status.toInput(), Date.now());
}

function setup() {
  const logger = { child: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  logger.child.mockReturnValue(logger);
  const adapter = new DiscordAdapter({ config: {} as never, logger: logger as never, slashHandler: vi.fn() });
  const writes: string[] = [];
  let slowMs = 0;
  const edit = vi.fn(async (messageId: string, payload: { embeds: Array<{ toJSON(): unknown }> }) => {
    writes.push(JSON.stringify(payload.embeds[0]!.toJSON()));
    if (slowMs) await new Promise(resolve => setTimeout(resolve, slowMs));
    return { id: messageId, channelId: "thread", editedTimestamp: 1, embeds: [] };
  });
  Object.defineProperty(adapter, "fetchSendableChannel", { value: async () => ({ messages: { edit } }) });
  /** Which of these actions each write showed, in order. */
  const shown = (...actions: string[]) => writes.map(write => actions.find(action => write.includes(action)) ?? "?");
  return { adapter, logger, edit, shown, slow: (ms: number) => { slowMs = ms; } };
}

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

describe("editing a running card over an hour old", () => {
  it("writes at most once a minute, ending on the latest panel", async () => {
    const h = setup();
    const ref = card(70);
    for (const action of ["read", "grep", "build"]) {
      await h.adapter.editPanel(ref, panel(action));
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(h.shown("read", "grep", "build")).toEqual(["read"]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.shown("read", "grep", "build")).toEqual(["read", "build"]);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.edit).toHaveBeenCalledTimes(2);
  });

  it("leaves a card under an hour old alone", async () => {
    const h = setup();
    const ref = card(10);
    for (const action of ["read", "grep", "build"]) await h.adapter.editPanel(ref, panel(action));
    expect(h.shown("read", "grep", "build")).toEqual(["read", "grep", "build"]);
  });

  it("writes the finished card at once, and nothing held follows it", async () => {
    const h = setup();
    const ref = card(70);
    await h.adapter.editPanel(ref, panel("read"));
    await h.adapter.editPanel(ref, panel("grep"));
    await h.adapter.editPanel(ref, panel("end_turn", "Done"));
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.shown("read", "grep", "end_turn")).toEqual(["read", "end_turn"]);
  });

  it("writes a change of state at once", async () => {
    const h = setup();
    const ref = card(70);
    await h.adapter.editPanel(ref, panel("read"));
    await h.adapter.editPanel(ref, panel("usage limit", "Waiting"));
    expect(h.shown("read", "usage limit")).toEqual(["read", "usage limit"]);
  });

  it("drops the held panel when the card is rewritten as something else", async () => {
    const h = setup();
    const ref = card(70);
    await h.adapter.editPanel(ref, panel("read"));
    await h.adapter.editPanel(ref, panel("grep"));
    await h.adapter.editPanel(ref, { color: 0, title: "Moved below", fields: [] });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.shown("read", "grep", "Moved below")).toEqual(["read", "Moved below"]);
  });

  it("paces each card on its own", async () => {
    const h = setup();
    await h.adapter.editPanel(card(70, 1), panel("read"));
    await h.adapter.editPanel(card(70, 2), panel("grep"));
    expect(h.shown("read", "grep")).toEqual(["read", "grep"]);
  });

  it("still shows an action that a dispatch reported between writes", async () => {
    const h = setup();
    const ref = card(70);
    const dispatch = new DispatchStatusPanel(discordRenderer,
      new TurnStatus({ model: "fixture-model", repoDisplay: "/fixture" }), {
        post: async () => ref,
        edit: async (target, rendered) => h.adapter.editPanel(target, rendered),
      });
    await dispatch.start(ref);
    await vi.advanceTimersByTimeAsync(3_000);
    dispatch.handleEvent({ kind: "tool-start", title: "long-build" } as never);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.shown("long-build")).toEqual(["?"]);
    await vi.advanceTimersByTimeAsync(30_000);
    dispatch.stop();
    expect(h.shown("long-build")).toEqual(["?", "long-build"]);
  });
});

describe("the slow message edit log", () => {
  it("writes one line a minute per message, counting the slow edits", async () => {
    const h = setup();
    h.slow(6_000);
    const lines = () => h.logger.info.mock.calls.filter(call => call[1] === "slow message edit").map(call => call[0]);
    const edit = async (ref: ReturnType<typeof card>) => {
      const done = h.adapter.editPanel(ref, panel("read"));
      await vi.advanceTimersByTimeAsync(6_000);
      await done;
    };
    const ref = card(10, 1);
    for (let i = 0; i < 10; i++) await edit(ref);
    expect(lines()).toEqual([expect.objectContaining({ messageId: ref.id, count: 1 })]);
    await edit(card(10, 2));
    expect(lines()).toHaveLength(2);
    await edit(ref);
    expect(lines()[2]).toEqual(expect.objectContaining({ messageId: ref.id, count: 10 }));
  });
});
