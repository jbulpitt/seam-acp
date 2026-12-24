import { afterEach, describe, expect, it, vi } from "vitest";
import { userQueueFixture, deferred } from "./helpers/user-message-queue.js";

type Fixture = Awaited<ReturnType<typeof userQueueFixture>>;
const all: Fixture[] = [], held: Array<() => void> = [];
afterEach(async () => {
  for (const release of held.splice(0)) release();
  for (const h of all.splice(0).reverse()) await h.close();
  vi.restoreAllMocks();
});

/** A running reply, with one message already waiting behind it. */
async function waitingBehindReply(platform: string) {
  const h = await userQueueFixture(platform); all.push(h); h.installComponents();
  await h.command("mode", "queue-mode", "on");
  await h.message("active", "ACTIVE"); await h.began.promise;
  await h.message("first", "FIRST");
  return { h, first: h.batchCard() };
}
const waitingCards = (h: Fixture) => [...h.panels.values()].filter(({ panel }) => panel.title?.startsWith("⏳"));
const row = (h: Fixture) => h.store.getParkedByChannel(h.channel.platform, h.channel.id);

/** Hold the next waiting card's post open. */
function holdNextCard(h: Fixture) {
  const posting = deferred(), release = deferred();
  const send = h.output.sendPanel.getMockImplementation()!;
  let holding = true;
  h.output.sendPanel.mockImplementation(async (target: any, panel: any) => {
    if (holding && panel.title?.startsWith("⏳")) { holding = false; posting.resolve(); await release.promise; }
    return send(target, panel);
  });
  held.push(release.resolve);
  return { posting: posting.promise, release: release.resolve };
}

/** A thread whose session advertised `/review`, so it takes its own turn. */
async function waitingBehindReplyWithCommand(platform = "discord") {
  const { h, first } = await waitingBehindReply(platform);
  const record = h.store.get(h.record.id)!;
  h.store.upsert({ ...record, configJson: h.store.writeConfig({ ...h.store.readConfig(record),
    advertisedCommands: { sessionId: "same-acp", names: ["review"] } }) });
  Object.assign(h.runtime, { advertisesCommand: (text: string) => text === "/review" });
  return { h, first };
}

/** Hold the first redraw of a card other than the one given. */
function holdRedraw(h: Fixture, oldCard: string) {
  const redrawing = deferred(), proceed = deferred();
  const edit = h.output.editPanel.getMockImplementation()!;
  h.output.editPanel.mockImplementation(async (ref: any, panel: any) => {
    if (ref.id !== oldCard && panel.title?.startsWith("⏳")) { redrawing.resolve(); await proceed.promise; }
    return edit(ref, panel);
  });
  held.push(proceed.resolve);
  return { redrawing: redrawing.promise, proceed: proceed.resolve };
}

describe.each(["discord", "google-chat"])("%s waiting card moves below a new message", platform => {
  it("ends with one card after quick messages, moving once for those that arrive mid-post", async () => {
    const { h, first } = await waitingBehindReply(platform);
    const { posting, release } = holdNextCard(h);
    await h.message("second", "SECOND"); await posting;
    await h.message("third", "THIRD"); await h.message("fourth", "FOURTH");
    release(); await h.moved();

    expect(waitingCards(h)).toHaveLength(1);
    expect(h.panels.has(first.messageId)).toBe(false);
    // The first card, the second message's move, and one move for the last two.
    expect(h.output.sendPanel.mock.calls.filter(([, panel]: any[]) => panel.title?.startsWith("⏳"))).toHaveLength(3);
    expect(row(h)?.prompt).toBe("FIRST\n\n---\n\nSECOND\n\n---\n\nTHIRD\n\n---\n\nFOURTH");
    await h.click(h.batchCard(), "Cancel");
    expect(row(h)).toBeNull();
  });

  // What a restart mid-move leaves behind: the old card is the recorded one.
  it("keeps the old card's buttons working until the new one is recorded", async () => {
    const { h, first } = await waitingBehindReply(platform);
    const { posting, release } = holdNextCard(h);
    await h.message("second", "SECOND"); await posting;
    const during = h.batchCard();
    expect(during.messageId).toBe(first.messageId);
    const pressed = h.click(during, "Cancel");
    await vi.waitFor(() => expect(row(h)).toBeNull());
    // Buttons drawn before the second message joined are refused.
    expect((await h.click(first, "Cancel")).join(" ")).toContain("no longer waiting");
    release(); await h.moved(); await pressed;

    expect(h.panels.has(first.messageId)).toBe(false);
    expect([...h.panels.values()].filter(({ panel }) => panel.title === "🚫 Cancelled")).toHaveLength(1);
    expect(waitingCards(h)).toHaveLength(0);
  });

  it("gives the leftover batch's card current buttons when a message joins after a split mid-move", async () => {
    const { h } = await waitingBehindReplyWithCommand(platform);
    const { posting, release } = holdNextCard(h);
    const edit = vi.spyOn(h.host as any, "editParkedNotice");
    await h.message("second", "/review"); await posting;
    // The reply ends and FIRST starts, so the card is owed to what is left.
    h.active.resolve();
    await vi.waitFor(() => expect(edit).toHaveBeenCalled());
    await h.message("third", "THIRD");
    release(); await h.moved();
    await Promise.all(edit.mock.results.map(result => result.value));

    expect(row(h)?.prompt).toBe("/review\n\n---\n\nTHIRD");
    await h.click(h.batchCard(), "Cancel");
    expect(row(h)).toBeNull();
  });

  it("records the new card only once it shows what joined while it posted", async () => {
    const { h, first } = await waitingBehindReply(platform);
    const { posting, release } = holdNextCard(h);
    await h.message("second", "SECOND"); await posting;
    await h.message("third", "THIRD");
    const { redrawing, proceed } = holdRedraw(h, first.messageId);
    release(); await redrawing;
    // A restart here leaves the old card recorded, with current buttons.
    expect(h.batchCard().messageId).toBe(first.messageId);
    proceed(); await h.moved();
    await h.click(h.batchCard(), "Cancel");
    expect(row(h)).toBeNull();
  });

  it("keeps the old card working when the new one cannot be posted", async () => {
    const { h, first } = await waitingBehindReply(platform);
    h.output.sendPanel.mockImplementationOnce(async () => { throw new Error("post failed"); });
    await h.message("second", "SECOND"); await h.moved();

    expect(h.batchCard().messageId).toBe(first.messageId);
    expect(h.output.deleteMessage).not.toHaveBeenCalled();
    await h.click(h.batchCard(), "Cancel");
    expect(row(h)).toBeNull();
  });

  it("takes the buttons off an old card it cannot delete", async () => {
    const { h, first } = await waitingBehindReply(platform);
    h.output.deleteMessage.mockRejectedValueOnce(new Error("Missing Permissions"));
    await h.message("second", "SECOND"); await h.moved();

    expect(h.panels.get(first.messageId)?.panel).toMatchObject({ title: "Moved below", actions: [] });
    expect(h.batchCard().messageId).not.toBe(first.messageId);
    expect(waitingCards(h)).toHaveLength(1);
  });

  it("puts Started on the card that remains when the batch starts mid-move", async () => {
    const { h, first } = await waitingBehindReply(platform);
    const { posting, release } = holdNextCard(h);
    const edit = vi.spyOn(h.host as any, "editParkedNotice");
    await h.message("second", "SECOND"); await posting;
    h.active.resolve();
    await vi.waitFor(() => expect(edit.mock.calls.some(([, notice]: any[]) => notice.title === "▶️ Started")).toBe(true));
    release(); await h.moved();

    await vi.waitFor(() => expect([...h.panels.values()].filter(({ panel }) => panel.title === "▶️ Started")).toHaveLength(1));
    expect(h.panels.has(first.messageId)).toBe(false);
    expect(waitingCards(h)).toHaveLength(0);
  });
});

it("gives the new card current buttons when a message from another topic arrives mid-move", async () => {
  const { h } = await waitingBehindReply("google-chat");
  const { posting, release } = holdNextCard(h);
  await h.message("second", "SECOND"); await posting;
  await h.message("third", "THIRD", "topic-b");
  release(); await h.moved();
  await h.click(h.batchCard(), "Cancel");
  expect(row(h)).toBeNull();
});

it("redraws again for a message that joins while the new card is being redrawn", async () => {
  const { h, first } = await waitingBehindReply("google-chat");
  const { posting, release } = holdNextCard(h);
  await h.message("second", "SECOND"); await posting;
  await h.message("third", "THIRD", "topic-b");
  const { redrawing, proceed } = holdRedraw(h, first.messageId);
  release(); await redrawing;
  await h.message("fourth", "FOURTH", "topic-b");
  proceed(); await h.moved();
  await h.click(h.batchCard(), "Cancel");
  expect(row(h)).toBeNull();
});

it("keeps the moved card on what an Interrupt leaves behind when it is pressed mid-move", async () => {
  const { h, first } = await waitingBehindReplyWithCommand();
  const { posting, release } = holdNextCard(h);
  await h.message("second", "/review"); await posting;
  // Hold the press after it has read the row, so the move records its card in between.
  const reading = deferred(), proceed = deferred();
  const submit = h.host.submitUserMessage.bind(h.host);
  vi.spyOn(h.host, "submitUserMessage").mockImplementationOnce(async (...args) => {
    reading.resolve(); await proceed.promise; return submit(...args);
  });
  held.push(proceed.resolve);
  const pressed = h.click(h.batchCard(), "Interrupt");
  await reading.promise;
  release(); await h.moved();
  const moved = row(h)!.noticeMessageId;
  expect(moved).not.toBe(first.messageId);
  proceed.resolve(); await pressed;

  expect(row(h)).toMatchObject({ prompt: "/review", noticeMessageId: moved });
});

it("keeps the moved card on messages left behind by a command when the batch starts mid-move", async () => {
  const { h, first } = await waitingBehindReplyWithCommand();
  const { posting, release } = holdNextCard(h);
  await h.message("second", "/review"); await posting;
  // Hold the start after it has read the row, so the move records its card in between.
  // The turn's end tries twice: once at once, and once in the thread's queue, which is the one that starts it.
  const proceed = deferred();
  h.output.getThreadLiveState.mockImplementation(async () => { await proceed.promise; return { locked: false, archived: false }; });
  held.push(proceed.resolve);
  h.active.resolve();
  await vi.waitFor(() => expect(h.output.getThreadLiveState).toHaveBeenCalledTimes(2));
  release(); await h.moved();
  const moved = row(h)!.noticeMessageId;
  expect(moved).not.toBe(first.messageId);
  proceed.resolve();

  await vi.waitFor(() => expect(row(h)?.prompt).toBe("/review"));
  expect(row(h)!.noticeMessageId).toBe(moved);
  // The leftover messages are a new batch; wait for the card to carry its buttons.
  await vi.waitFor(() => expect(JSON.stringify(h.batchCard().panel.actions)).toContain(row(h)!.id));
  await h.click(h.batchCard(), "Cancel");
  expect(row(h)).toBeNull();
});
