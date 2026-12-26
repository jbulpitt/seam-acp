// A provider retry arrives as a warning-level session failure; the card shows its text while it lasts (#1519).
import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnStatus } from "../packages/core/src/core/status-panel.js";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";

const warning = { title: "Reconnecting... 1/5", details: "Selected model is at capacity. Please try a different model." };
const shown = `⚠️ ${warning.title} — ${warning.details}`;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(kind: string, retry: { later?: { title: string; category: string }; fail?: string } = {}) {
  const h = await savedSessionHost({ promptGate: true, retry: { warning, ...retry } });
  cleanups.push(() => h.close());
  const cards: string[] = [];
  const card = (panel: unknown) => { cards.push(JSON.stringify(panel)); };
  const orch = h.makeOrchestrator(h.makeRouter(), {
    sendPanel: async (channel: unknown, panel: unknown) => { card(panel); return { channel, id: "card" }; },
    editPanel: async (_ref: unknown, panel: unknown) => card(panel),
    editMessage: async () => {}, sendTyping: async () => {}, isAllowedUser: () => true });
  await orch.loadPlugins();
  cleanups.push(async () => orch.suspendForRestart());
  const turn: Promise<unknown> = kind === "a handoff"
    ? orch.dispatchInjectTurn({ id: "handoff", target: h.record.channelRef, prompt: "ORIGINAL-WORK",
        session: "live", kind: "handoff", createdUtc: new Date().toISOString() })
    : orch.handleIncomingMessage({ messageId: "typed", authorId: "fixture-user", authorName: "Fixture",
        authorIsBot: false, text: "ORIGINAL-WORK", channel: { platform: "discord", id: h.record.channelRef } } as any);
  turn.catch(() => {});
  const last = () => cards.at(-1) ?? "";
  const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000 });
  await until(() => expect(last()).toContain(shown));
  return { h, turn, last, until };
}

describe.each(["a typed message", "a handoff"])("a provider retry during %s", kind => {
  it("stays on the card through silence and goes when output resumes", async () => {
    const t = await start(kind);
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(t.last()).toContain(shown);
    await t.h.releaseRetry();
    await t.until(() => expect(t.last()).not.toContain(warning.title));
    expect(t.last()).toContain("Working");
    await t.h.releasePrompt();
    await t.turn;
    expect(t.last()).not.toContain(warning.title);
  }, 60_000);

  it("leaves a later warning on the card", async () => {
    const t = await start(kind, { later: { title: "Configuration warning", category: "unknown" } });
    await t.h.releaseRetry();
    await t.h.releasePrompt();
    await t.turn;
    expect(t.last()).toContain("⚠️ Configuration warning");
  }, 60_000);

  it("leaves the real cause on the card of a turn that fails", async () => {
    const t = await start(kind, { fail: "the provider refused this request" });
    await t.h.releaseRetry();
    await t.turn.catch(() => {});
    await t.until(() => expect(t.last()).toContain("Failed"));
    expect(t.last()).toContain("the provider refused this request");
    expect(t.last()).not.toContain(warning.title);
  }, 60_000);
});

it("still drops a retry line from a card restored after a restart", () => {
  const status = new TurnStatus({ model: "m", repoDisplay: "r" });
  status.setNotice("Reconnecting... 1/5", true);
  const restored = TurnStatus.restore(status.snapshot());
  expect(restored.clearRetryNotice()).toBe(true);
  expect(restored.notice).toBeUndefined();
});
