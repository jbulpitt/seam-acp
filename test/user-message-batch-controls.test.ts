import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import path from "node:path";
import { userQueueFixture, deferred } from "./helpers/user-message-queue.js";
import { renderGoogleChatPanel } from "../packages/core/src/platforms/google-chat/card-renderer.js";
const all: Awaited<ReturnType<typeof userQueueFixture>>[] = [];
afterEach(async () => { for (const h of all.splice(0).reverse()) await h.close(); vi.restoreAllMocks(); });
async function fixture(platform: string, options?: Parameters<typeof userQueueFixture>[2]) {
  const h = await userQueueFixture(platform, false, options); all.push(h); h.installComponents(); return h;
}
const wait = (f: () => void) => vi.waitFor(f, { timeout: 2000, interval: 10 });

describe.each(["discord", "google-chat"])("%s exact queued batch controls", platform => {
  it("says what happens to the waiting messages, and that the reply was interrupted", async () => {
    const h = await fixture(platform);
    await h.command("mode", "queue-mode", "on");
    await h.message("active", "ACTIVE"); await h.began.promise;
    await h.message("next", "NEXT");
    await wait(() => expect(h.batchCard().panel.title).toBe("⏳ Waiting for the last reply to finish"));
    expect(h.batchCard().panel).toMatchObject({ description: "NEXT", fields: [] });
    const card = h.batchCard();
    const replies = await h.click(card, "Interrupt");
    expect(replies.join(" ")).toContain("your waiting message goes next");
    expect(h.panels.get(card.messageId)?.panel).toMatchObject({ title: "⏭️ Interrupted",
      description: "⏭️ Interrupted — your waiting message was moved to the front.\n\nNEXT" });
    await wait(() => expect([...h.panels.values()].some(({ panel }) =>
      panel.title === "Interrupted" || panel.author === "Interrupted")).toBe(true));
  });

  it("says /interrupt replaced the waiting messages rather than running them", async () => {
    const h = await fixture(platform);
    await h.message("active", "ACTIVE"); await h.began.promise;
    await h.command("q", "queue", "REPLACED"); const card = h.batchCard();
    await h.command("i", "interrupt", "INSTEAD");
    expect(h.panels.get(card.messageId)?.panel.description).toContain("will not run");
  });

  it("names an away host, then shows Started over the message text", async () => {
    const h = await fixture(platform); h.setReady(false);
    await h.command("q", "queue", "LATER"); const card = h.batchCard();
    expect(card.panel.title).toMatch(/^⏳ Waiting for .+ to reconnect$/);
    await h.command("q2", "queue", "MORE"); await h.moved();
    const current = h.batchCard();
    expect(current.messageId).not.toBe(card.messageId);
    expect(h.output.editPanel.mock.calls.filter(([ref]: any[]) => ref.id === card.messageId)).toHaveLength(1);
    h.setReady(true); await h.host.tryFireParked(h.channel.id, platform);
    await wait(() => expect(h.panels.get(current.messageId)?.panel).toMatchObject({ title: "▶️ Started",
      description: "LATER\n\nMORE", fields: [] }));
  });

  it("names the host in the title when the messages start somewhere else", async () => {
    const h = await fixture(platform); h.setReady(false);
    await h.command("q", "queue", "LATER"); const card = h.batchCard();
    (h.host as any).config.threadPresets.set(h.channel.id, { location: "office" });
    h.setReady(true); await h.host.tryFireParked(h.channel.id, platform);
    await wait(() => expect(h.panels.get(card.messageId)?.panel).toMatchObject({
      title: "▶️ Started on office", description: "LATER" }));
  });

  it("shows each waiting message on its own, and sends the agent what it did before", async () => {
    const h = await fixture(platform);
    await h.command("mode", "queue-mode", "on");
    await h.message("active", "ACTIVE"); await h.began.promise;
    await h.message("one", "ONE\n\n---\n\nSTILL ONE");
    await h.message("two", "TWO"); await h.moved();
    const card = h.batchCard();
    expect(card.panel.description).toBe("ONE --- STILL ONE\n\nTWO");
    h.active.resolve();
    await wait(() => expect(h.panels.get(card.messageId)?.panel.title).toBe("▶️ Started"));
    await h.watcher.tick();
    await wait(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).toContain("ONE\n\n---\n\nSTILL ONE\n\n---\n\nTWO");
  });

  it.each([["the waiting message", ["ONLY"]], ["the waiting messages", ["ONE", "TWO"]]])(
    "says %s will not run when cancelled", async (subject, texts) => {
    const h = await fixture(platform);
    await h.message("active", "ACTIVE"); await h.began.promise;
    for (const [i, text] of texts.entries()) await h.command(`q${i}`, "queue", text);
    await h.moved();
    const card = h.batchCard();
    await h.click(card, "Cancel");
    await wait(() => expect(h.panels.get(card.messageId)?.panel.description)
      .toContain(`🚫 Cancelled — ${subject} will not run.`));
  });

  it("gives a valid card when the waiting message is only a file", async () => {
    const h = await fixture(platform);
    await h.command("mode", "queue-mode", "on");
    await h.message("active", "ACTIVE"); await h.began.promise;
    await h.message("file", "", "topic-a", [{ filename: "only.txt", contentType: "text/plain", size: 4,
      url: "data:text/plain;base64,ZmlsZQ==" }]);
    await h.moved();
    const card = h.batchCard();
    expect(card.panel).toMatchObject({ title: "⏳ Waiting for the last reply to finish", fields: [] });
    expect(card.panel.description).toBeUndefined();
    expect(card.panel.actions.flat()).toHaveLength(2);
    h.active.resolve();
    await wait(() => expect(h.panels.get(card.messageId)?.panel.title).toBe("▶️ Started"));
    expect(h.panels.get(card.messageId)?.panel.description).toBeUndefined();
    if (platform === "google-chat") {
      expect(renderGoogleChatPanel(h.panels.get(card.messageId)!.panel, "c").cardsV2[0]!.card)
        .toEqual({ header: { title: "▶️ Started" }, sections: [] });
    }
  });

  it("keeps a turn that was cancelled first as cancelled when a newer message follows", async () => {
    const h = await fixture(platform);
    await h.message("active", "ACTIVE"); await h.began.promise;
    const attempt = h.store.turnAttempts.list("active")[0]!;
    h.store.turnAttempts.cancel(attempt.id);
    await h.command("i", "interrupt", "INSTEAD");
    expect(h.store.turnAttempts.get(attempt.id)?.outcome?.error).toBe("cancelled by operator");
    await wait(() => expect([...h.panels.values()].some(({ panel }) =>
      panel.title === "Failed" || panel.author === "Failed")).toBe(true));
  });

  it("stores why a newer message stopped the reply", async () => {
    const h = await fixture(platform);
    await h.message("active", "ACTIVE"); await h.began.promise;
    const attempt = h.store.turnAttempts.list("active")[0]!;
    await h.command("i", "interrupt", "INSTEAD");
    expect(h.store.turnAttempts.get(attempt.id)?.outcome?.error).toBe("replaced by a newer message");
  });

  it("does not keep naming a host that came back while a reply was running", async () => {
    const h = await fixture(platform);
    await h.message("active", "ACTIVE"); await h.began.promise;
    h.setReady(false);
    await h.command("q", "queue", "LATER"); const card = h.batchCard();
    expect(card.panel.title).toBe("⏳ Waiting for the last reply to finish");
    // Still away when the reply ends: now the card names the host.
    h.active.resolve();
    await wait(() => expect(h.panels.get(card.messageId)?.panel.title).toContain("to reconnect"));
  });

  it("shows Interrupt and Cancel, and cancels only the shown waiting batch while active work continues", async () => {
    const h = await fixture(platform);
    await h.message("active", "ACTIVE"); await h.began.promise;
    await h.command("queue", "queue", "WAITING");
    const card = h.batchCard();
    expect(card.panel.actions.flat().map((b: any) => b.label)).toEqual(["Interrupt", "Cancel"]);
    const independent = { id: "independent", target: h.channel.id, targetPlatform: platform, session: "live", kind: "wake", prompt: "INDEPENDENT", createdUtc: new Date().toISOString() } as const;
    h.store.admitTriggeredDispatch(independent, () => {});
    h.store.pushInbox(h.record.id, "someone", "KEEP_INBOX");
    const replies = await h.click(card, "Cancel", "43");
    expect(replies.join(" ")).toMatch(/cancelled.*waiting/i);
    expect(h.store.getParked(card.batch.id)).toBeNull();
    expect(h.router.abortTurn).not.toHaveBeenCalled();
    expect(h.prompts).toHaveLength(1);
    expect(h.store.turnAttempts.get(independent.id)?.state).toBe("pending");
    expect(h.host.drainInbox(h.record)[0]?.body).toContain("KEEP_INBOX");
    expect(h.panels.get(card.messageId)?.panel.actions ?? []).toEqual([]);
    await h.command("next", "queue", "NEXT_BATCH");
    await h.click(card, "Cancel", "42");
    expect(h.store.getParkedByChannel(platform, h.channel.id)?.prompt).toBe("NEXT_BATCH");
  });

  it.each([true, false])("interrupts using all queued text and distinct attachments without overlap (embeddedContext=%s)", async embeddedContext => {
    const h = await fixture(platform);
    h.runtime.getPromptCapabilities = () => ({ embeddedContext });
    await h.command("mode", "queue-mode", "on");
    await h.message("a", "ACTIVE"); await h.began.promise;
    const file = (s: string) => [{ filename: "same.txt", contentType: "text/plain", size: s.length, url: `data:text/plain;base64,${Buffer.from(s).toString("base64")}` }];
    await h.message("b", "FIRST", "topic-a", [...file("one"), { filename: "payload.bin", contentType: "application/octet-stream", size: 6,
      url: `data:application/octet-stream;base64,${Buffer.from("binary").toString("base64")}` }]);
    await h.message("c", "SECOND", "topic-b", file("two")); await h.moved();
    const card = h.batchCard();
    await Promise.all([h.click(card, "Interrupt", "42", "first-click"), h.click(card, "Interrupt", "43", "second-click")]);
    await h.click(card, "Interrupt", "42", "first-click");
    await wait(() => expect(h.prompts).toHaveLength(2));
    expect(h.router.abortTurn).toHaveBeenCalledOnce();
    expect(h.prompts[1]).toContain("FIRST\n\n---\n\nSECOND");
    expect(h.maxConcurrent()).toBe(1);
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("same-acp");
    const staged = h.hub.writeAttachment.mock.calls;
    expect(staged.map((c: any) => c[3]?.toString())).toEqual(embeddedContext ? ["binary"] : ["one", "binary", "two"]);
    expect(new Set(staged.map((c: any) => c[2])).size).toBe(staged.length);
    const inline = ((h.runtime.prompt.mock.calls[1] as any)[1] ?? []) as Array<{ filename: string; url: string }>;
    expect(inline.map(a => Buffer.from(a.url.split(",")[1]!, "base64").toString()).sort()).toEqual(embeddedContext ? ["one", "two"] : []);
    expect(new Set(inline.map(a => a.filename)).size).toBe(inline.length);
    expect(h.panels.get(card.messageId)?.panel.actions ?? []).toEqual([]);
    if (platform === "google-chat") expect(h.posted.filter(p => p.text?.includes("SYNTHETIC_FINAL")).at(-1)?.channel.id).toBe("home.topic-a");
  });

  it("ignores an old revision, a claimed card, and an unauthorized user", async () => {
    const h = await fixture(platform); h.setReady(false);
    await h.command("q1", "queue", "FIRST"); const old = h.batchCard();
    await h.command("q2", "queue", "SECOND"); await h.moved();
    await h.click(old, "Interrupt"); await h.click(old, "Cancel");
    expect(h.store.getParked(old.batch.id)?.prompt).toBe("FIRST\n\n---\n\nSECOND");
    const current = h.batchCard();
    await h.click(current, "Cancel", "999");
    expect(h.store.getParked(current.batch.id)).not.toBeNull();
    h.setReady(true); await h.host.tryFireParked(h.channel.id, platform);
    expect(h.store.getParked(current.batch.id)).toBeNull();
    await h.click(current, "Interrupt"); await h.click(current, "Cancel");
    expect(h.router.abortTurn).not.toHaveBeenCalled();
    await h.watcher.tick();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("FIRST\n\n---\n\nSECOND");
  });

  it("retains the button interrupt offline across restart and lets later input append", async () => {
    let h = await fixture(platform); h.setReady(false);
    await h.command("q", "queue", "OFFLINE_BATCH");
    await h.command("mode", "queue-mode", "on");
    await h.message("file", "WITH_FILE", "topic-a", [{ filename: "offline.bin", contentType: "application/octet-stream", size: 4,
      url: "data:application/octet-stream;base64,ZmlsZQ==" }]); await h.moved();
    const card = h.batchCard(); await h.click(card, "Interrupt");
    await h.command("later", "queue", "LATER");
    await wait(() => expect(h.store.getParkedByChannel(platform, h.channel.id)?.prompt).toBe("OFFLINE_BATCH\n\n---\n\nWITH_FILE\n\n---\n\nLATER"));
    const dir = h.dir; await h.close(true);
    h = await fixture(platform, { directory: dir }); h.manager.start(); await h.manager.drain();
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    await h.watcher.tick();
    expect(h.hub.writeAttachment.mock.calls.map((c: any) => c[3]?.toString())).toEqual(["file"]);
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("OFFLINE_BATCH\n\n---\n\nWITH_FILE\n\n---\n\nLATER");
  });

  it("serializes competing Cancel and Interrupt clicks without touching any later batch", async () => {
    const h = await fixture(platform); h.setReady(false);
    await h.command("q", "queue", "OLD_BATCH"); const card = h.batchCard();
    await Promise.all([h.click(card, "Cancel", "42", "cancel-race"), h.click(card, "Interrupt", "43", "interrupt-race")]);
    await h.command("later", "queue", "LATER_BATCH");
    const later = h.store.getParkedByChannel(platform, h.channel.id)!;
    await h.click(card, "Interrupt", "43", "interrupt-race");
    await h.click(card, "Cancel", "42", "cancel-race");
    expect(h.store.getParked(later.id)?.prompt).toBe(later.prompt);
    expect(later.prompt).toContain("LATER_BATCH");
    expect(h.prompts).toHaveLength(0);
    expect(h.router.abortTurn).not.toHaveBeenCalled();
  });

  it("retires a queued card whose post finishes after the batch was claimed", async () => {
    const h = await fixture(platform), posting = deferred(), release = deferred();
    h.setReady(false); h.manager.start();
    const send = h.output.sendPanel.getMockImplementation()!;
    h.output.sendPanel.mockImplementation(async (target: any, panel: any) => {
      if (panel.title?.startsWith("⏳")) { posting.resolve(); await release.promise; }
      return send(target, panel);
    });
    const queued = h.command("q", "queue", "CLAIM_BEFORE_POST");
    try {
      await posting.promise; h.setReady(true); await h.manager.drain();
      expect(h.store.getParkedByChannel(platform, h.channel.id)).toBeNull();
    } finally { release.resolve(); }
    await queued;
    expect([...h.panels.values()].every(p => !p.panel.actions?.flat().length)).toBe(true);
    await h.watcher.tick();
    expect(h.prompts).toHaveLength(1);
  });

  it("keeps persistent controls usable after restart and refuses a different binding", async () => {
    let h = await fixture(platform); h.setReady(false);
    await h.command("q", "queue", "STORED_BATCH"); const card = h.batchCard();
    if (platform === "discord") {
      await h.click(card, "Interrupt", "42", "wrong-binding", { platform, id: "other" });
      expect(h.store.getParked(card.batch.id)).not.toBeNull();
    }
    const dir = h.dir; await h.close(true);
    h = await fixture(platform, { directory: dir }); h.setReady(false);
    const replies = await h.click(card, "Cancel");
    expect(replies.join(" ")).toMatch(/cancelled.*waiting/i);
    expect(h.store.getParked(card.batch.id)).toBeNull();
    expect(h.router.abortTurn).not.toHaveBeenCalled();
  });

  it("cleans cancelled files durably without a duplicate cancel affecting a new batch", async () => {
    let h = await fixture(platform); h.setReady(false);
    await h.command("mode", "queue-mode", "on");
    await h.command("seed", "queue", "SEED");
    await h.message("file", "FILE", "topic-a", [{ filename: "test.txt", contentType: "text/plain", size: 4, url: "data:text/plain;base64,ZmlsZQ==" }]); await h.moved();
    const card = h.batchCard(), manifest = card.batch.attachments[0]!;
    const file = path.join(h.dir, "parked-attachments", manifest.storageId ?? card.batch.id, manifest.storageName ?? manifest.filename);
    expect(existsSync(file)).toBe(true);
    vi.spyOn(h.host as any, "cleanupParkedAttachments").mockRejectedValueOnce(new Error("synthetic cleanup failure"));
    const reply = await h.click(card, "Cancel", "42", "cancel-files");
    expect(reply.join(" ")).toContain("synthetic cleanup failure");
    expect(h.store.getParked(card.batch.id)).toBeNull();
    const dir = h.dir; await h.close(true);
    h = await fixture(platform, { directory: dir }); h.setReady(false);
    await wait(() => expect(existsSync(file)).toBe(false));
    await h.command("new", "queue", "NEW_BATCH");
    await h.click(card, "Cancel", "42", "cancel-files");
    expect(h.store.getParkedByChannel(platform, h.channel.id)?.prompt).toBe("NEW_BATCH");
    expect(h.router.abortTurn).not.toHaveBeenCalled();
  });
});

it("uses retained Chat voice bytes for the ordinary Heard/caption path when Interrupt takes a batch", async () => {
  const h = await fixture("google-chat");
  Object.assign((h.host as any).config, { SEAM_GEMINI_API_KEY: "fixture-key", SEAM_GEMINI_STT_MODEL: "gemini-3.7-flash" });
  const originalFetch = globalThis.fetch;
  const speech = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("data:")) return originalFetch(input, init);
    if (!url.startsWith("https://generativelanguage.googleapis.com/")) throw new Error("Unexpected fixture network request");
    return Response.json({ candidates: [{ content: { parts: [{ text: "SPOKEN_BATCH_TRANSCRIPT" }] } }] });
  });
  h.output.downloadAttachment.mockImplementation(async a => {
    if (!a.platform) throw new Error("Native media endpoint cannot read a retained data URL");
    return Buffer.from(a.url.split(",")[1]!, "base64");
  });
  await h.command("mode", "queue-mode", "on");
  await h.message("a", "ACTIVE"); await h.began.promise;
  await h.message("voice", "KEEP_CAPTION", "topic-a", [{ filename: "voice.ogg", contentType: "audio/ogg", size: 4, url: "data:audio/ogg;base64,T2dnUw==" }]);
  await h.click(h.batchCard(), "Interrupt");
  await wait(() => expect(h.prompts).toHaveLength(2));
  expect(h.prompts[1]).toContain("KEEP_CAPTION");
  expect(h.prompts[1]).toContain("SPOKEN_BATCH_TRANSCRIPT");
  expect(h.posted.filter(p => p.text?.includes("Heard:")).map(p => p.channel.id)).toEqual(["home.topic-a"]);
  expect(speech.mock.calls.filter(([input]) => String(input).startsWith("https://generativelanguage.googleapis.com/"))).toHaveLength(1);
});
