// Copilot reports provider trouble as reply chunks without a `messageId` (#1497). The texts and the
// missing id are as captured from Copilot CLI 1.0.129 against a fake provider.
import { afterEach, describe, expect, it } from "vitest";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";

const RETRYING = "Info: Request failed due to a transient API error. Retrying...";
const REJECTED = "Error: 400 injected provider failure";
const LOOP = "I will now read the file again to check the value.";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function host(promptChunks: Array<{ text: string; messageId?: string }>, olderBridge = false) {
  const h = await savedSessionHost({ agentId: "copilot", promptChunks, olderBridge });
  cleanups.push(() => h.close());
  const orch = h.makeOrchestrator(h.makeRouter(), { sendPanel: async (channel: unknown) => ({ channel, id: "card" }),
    editMessage: async () => {}, sendTyping: async () => {}, isAllowedUser: () => true });
  await orch.loadPlugins();
  cleanups.push(async () => orch.suspendForRestart());
  const handoff = () => orch.dispatchInjectTurn({ id: "handoff", target: h.record.channelRef, prompt: "ORIGINAL-WORK",
    session: "live", kind: "handoff", createdUtc: new Date().toISOString() });
  const message = () => orch.handleIncomingMessage({ messageId: "typed", authorId: "fixture-user", authorName: "Fixture",
    authorIsBot: false, text: "ORIGINAL-WORK", channel: { platform: "discord", id: h.record.channelRef } } as any);
  const said = () => h.notices.map(notice => notice.text).join("\n");
  const prompts = async () => (await h.requests()).filter(row => row.method === "session/prompt");
  return { h, handoff, message, said, prompts };
}

describe("a Copilot turn the CLI ends with its own error line", () => {
  it.each(["the bridge owns recovery", "an older bridge"])(
    "fails a handoff with that text instead of returning it as the answer (%s)", async bridge => {
    const t = await host([{ text: REJECTED }], bridge === "an older bridge");
    await expect(t.handoff()).rejects.toMatchObject({ workerStatus: "failed", workerError: REJECTED });
    expect(t.h.store.turnAttempts.get("handoff")?.outcome).toMatchObject({ status: "failed" });
    expect(await t.prompts()).toHaveLength(1);
  }, 60_000);

  it("returns a model reply that quotes the same line", async () => {
    const t = await host([{ text: REJECTED, messageId: "reply" }]);
    await expect(t.handoff()).resolves.toMatchObject({ output: REJECTED });
  }, 60_000);

  it("does not take the CLI's repeated retry notices for a stuck agent", async () => {
    const t = await host([...Array.from({ length: 5 }, () => ({ text: RETRYING })), { text: "fine reply", messageId: "reply" }]);
    await t.message();
    expect(t.said()).not.toContain("stuck repeating");
    expect(t.said()).toContain("fine reply");
    expect(t.h.store.turnAttempts.get("inbound-typed")?.outcome).toMatchObject({ status: "completed" });
  }, 60_000);

  it("still stops a model that repeats itself", async () => {
    const t = await host(Array.from({ length: 5 }, () => ({ text: LOOP, messageId: "reply" })));
    await t.message();
    expect(t.said()).toContain("stuck repeating");
  }, 60_000);
});
