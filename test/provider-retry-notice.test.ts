// A provider retry arrives as a warning-level session failure; the card shows its text (#1519).
import { afterEach, describe, expect, it, vi } from "vitest";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";

const retryWarning = { title: "Reconnecting... 1/5", details: "Selected model is at capacity. Please try a different model." };
const shown = `⚠️ ${retryWarning.title} — ${retryWarning.details}`;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe("a provider retry during a turn", () => {
  it.each(["a typed message", "a handoff"])("shows the provider's text on the card of %s while it runs", async kind => {
    const h = await savedSessionHost({ promptGate: true, retryWarning });
    cleanups.push(() => h.close());
    const cards: string[] = [];
    const card = async (panel: { description?: string }) => { cards.push(panel.description ?? ""); };
    const orch = h.makeOrchestrator(h.makeRouter(), {
      sendPanel: async (channel: unknown, panel: { description?: string }) => { await card(panel); return { channel, id: "card" }; },
      editPanel: async (_ref: unknown, panel: { description?: string }) => card(panel),
      editMessage: async () => {}, sendTyping: async () => {}, isAllowedUser: () => true });
    await orch.loadPlugins();
    cleanups.push(async () => orch.suspendForRestart());
    const turn = kind === "a handoff"
      ? orch.dispatchInjectTurn({ id: "handoff", target: h.record.channelRef, prompt: "ORIGINAL-WORK",
          session: "live", kind: "handoff", createdUtc: new Date().toISOString() })
      : orch.handleIncomingMessage({ messageId: "typed", authorId: "fixture-user", authorName: "Fixture",
          authorIsBot: false, text: "ORIGINAL-WORK", channel: { platform: "discord", id: h.record.channelRef } } as any);
    await vi.waitFor(() => expect(cards.join("\n")).toContain(shown), { timeout: 20_000 });
    await h.releasePrompt();
    await turn;
  }, 60_000);
});
