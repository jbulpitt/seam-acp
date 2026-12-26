// A provider retry arrives as a warning-level session failure; the card shows its text while it lasts (#1519).
import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnStatus } from "../packages/core/src/core/status-panel.js";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";

const warning = { title: "Reconnecting... 1/5", details: "Selected model is at capacity. Please try a different model." };
const shown = `⚠️ ${warning.title} — ${warning.details}`;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function open(kind: string, options: Parameters<typeof savedSessionHost>[0]) {
  const h = await savedSessionHost(options);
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
  const until = (check: () => unknown) => vi.waitFor(check, { timeout: 20_000 });
  return { h, turn, cards, last, until };
}

type Retry = { later?: { title: string; category: string }; fail?: string; signIn?: boolean };

async function start(kind: string, retry: Retry = {}) {
  const t = await open(kind, { promptGate: true, retry: { warning, ...retry } });
  await t.until(() => expect(t.last()).toContain(shown));
  return t;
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

  it("goes from a card parked for sign-in", async () => {
    const t = await start(kind, { fail: "Authentication required", signIn: true });
    await t.h.releaseRetry();
    await t.turn.catch(() => {});
    const attempt = kind === "a handoff" ? "handoff" : "inbound-typed";
    expect(t.h.store.turnAttempts.get(attempt)?.state).toBe("suspended");
    const status = () => t.cards.filter(card => card.includes("Waiting")).at(-1) ?? "";
    await t.until(() => expect(status()).not.toBe(""));
    expect(status()).not.toContain(warning.title);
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

describe.each(["a typed message", "a handoff"])("the bridge's own retry during %s", kind => {
  const line = "Retrying provider failure — attempt 1";

  it("goes once the retried attempt answers", async () => {
    const t = await open(kind, { flaky: {} });
    await t.until(() => expect(t.last()).toContain(line));
    await t.h.releaseRetry();
    await t.turn;
    await t.until(() => expect(t.last()).toContain("Done"));
    expect(t.last()).not.toContain(line);
  }, 60_000);

  it("stays while Copilot writes its own lines during the retry", async () => {
    const notice = "Info: Request failed due to a transient API error. Retrying...";
    const t = await open(kind, { agentId: "copilot", flaky: { cliLine: notice } });
    await t.until(async () => expect((await t.h.requests()).filter(row => row.method === "session/prompt")).toHaveLength(2));
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(t.last()).toContain(line);
    await t.h.releaseRetry();
    await t.turn;
    await t.until(() => expect(t.last()).toContain("Done"));
    expect(t.last()).not.toContain(line);
  }, 60_000);

  it("gives way to the real error when the retried attempt fails for good", async () => {
    const t = await open(kind, { flaky: { fail: "the provider refused this request" } });
    await t.until(() => expect(t.last()).toContain(line));
    await t.h.releaseRetry();
    await t.turn.catch(() => {});
    await t.until(() => expect(t.last()).toContain("Failed"));
    expect(t.last()).toContain("the provider refused this request");
    expect(t.last()).not.toContain(line);
  }, 60_000);
});

it("ignores a retry warning that arrives after a typed message's card has finished", async () => {
  const later = { title: "Configuration warning", category: "unknown" };
  const t = await open("a typed message", { retry: { warning, later, afterEnd: true } });
  await t.turn;
  await t.until(() => expect(t.last()).toContain("Done"));
  await t.h.releaseRetry();
  // The one-off warning is sent after the retry's, so both have been read once it shows.
  await t.until(() => expect(t.last()).toContain("⚠️ Configuration warning"));
  expect(t.cards.filter(card => card.includes(warning.title))).toEqual([]);
}, 60_000);

it("still drops a retry line from a card restored after a restart", () => {
  const status = new TurnStatus({ model: "m", repoDisplay: "r" });
  status.setNotice("Reconnecting... 1/5", true);
  const restored = TurnStatus.restore(status.snapshot());
  expect(restored.clearRetryNotice()).toBe(true);
  expect(restored.notice).toBeUndefined();
});
