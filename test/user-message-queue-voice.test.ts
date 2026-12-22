import { afterEach, describe, expect, it, vi } from "vitest";
import { userQueueFixture } from "./helpers/user-message-queue.js";
import { parseDispatchSpec } from "../packages/core/src/core/dispatch/types.js";

const fixtures: Awaited<ReturnType<typeof userQueueFixture>>[] = [];
async function fixture(platform: string, inbox = false, directory?: string, config?: Record<string, unknown>) {
  const h = await userQueueFixture(platform, inbox, { directory, config }); fixtures.push(h); return h;
}
afterEach(async () => { for (const h of fixtures.splice(0).reverse()) await h.close(); vi.restoreAllMocks(); });
const wait = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 10 });
const voice = [{ filename: "native.ogg", contentType: "audio/ogg", size: 4, url: "data:audio/ogg;base64,T2dnUw==" }];

const speechConfig = { SEAM_GEMINI_API_KEY: "synthetic-only", SEAM_GEMINI_STT_MODEL: "gemini-3.7-flash" };
function speech(h: Awaited<ReturnType<typeof fixture>>, fail = false) {
  Object.assign((h.host as any).config, speechConfig);
  return mockSpeech(fail);
}
function mockSpeech(fail = false) {
  const originalFetch = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("data:")) return originalFetch(input, init);
    if (!url.startsWith("https://generativelanguage.googleapis.com/")) throw new Error(`Unexpected fixture network: ${url}`);
    return fail ? Response.json({ error: { message: "synthetic audio decode rejection" } }, { status: 400 })
      : Response.json({ candidates: [{ content: { parts: [{ text: "SPOKEN_PARKED_INSTRUCTIONS" }] } }] });
  });
}

async function drain(h: Awaited<ReturnType<typeof fixture>>) {
  await wait(() => expect(h.store.turnAttempts.list("pending").some(a => a.spec.kind === "parked")).toBe(true));
  await h.watcher.tick();
}

describe.each(["discord", "google-chat"])("%s cached voice uses the ordinary transcription step", platform => {
  it("transcribes an ordinary offline-host voice note with mode off on the real manager/watcher drain", async () => {
    const h = await fixture(platform), stt = speech(h);
    h.setReady(false); h.manager.start();
    await h.message("offline-voice", "ORIGINAL_CAPTION", "topic-a", voice);
    await wait(() => expect(h.store.getParkedByChannel(platform, h.channel.id)).not.toBeNull());
    expect(h.prompts).toHaveLength(0);
    h.setReady(true);
    await drain(h);
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("ORIGINAL_CAPTION");
    expect(h.prompts[0]).toContain("SPOKEN_PARKED_INSTRUCTIONS");
    expect(h.prompts[0]).not.toContain("data:audio/");
    const heard = h.posted.filter(p => p.text?.includes("Heard:"));
    expect(heard).toHaveLength(1);
    expect(heard[0]?.channel.id).toBe(platform === "google-chat" ? "home.topic-a" : h.channel.id);
    expect(h.hub.writeAttachment).not.toHaveBeenCalled();
    expect(stt.mock.calls.filter(([input]) => String(input).startsWith("https://generativelanguage.googleapis.com/"))).toHaveLength(1);
  });

  it("transcribes a naturally drained batch and keeps its first topic and caption", async () => {
    const h = await fixture(platform); speech(h);
    await h.command("mode", "queue-mode", "on");
    await h.message("active", "ACTIVE"); await h.began.promise;
    await h.message("queued-voice", "FIRST_CAPTION", "topic-a", voice);
    await h.command("append", "queue", "FOLLOW_UP_TEXT", "topic-b");
    h.active.resolve(); await h.activeEnded.promise;
    await drain(h);
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1]).toContain("FIRST_CAPTION\n\n---\n\nFOLLOW_UP_TEXT");
    expect(h.prompts[1]).toContain("SPOKEN_PARKED_INSTRUCTIONS");
    expect(h.posted.filter(p => p.text?.includes("Heard:")).map(p => p.channel.id))
      .toEqual([platform === "google-chat" ? "home.topic-a" : h.channel.id]);
  });

  it("retains voice bytes across restart after batch claim and source-file cleanup", async () => {
    let h = await fixture(platform);
    h.setReady(false);
    await h.message("restart-voice", "RESTART_CAPTION", "topic-a", voice);
    await wait(() => expect(h.store.getParkedByChannel(platform, h.channel.id)).not.toBeNull());
    await wait(() => expect(h.host.isChannelBusy(h.channel)).toBe(false));
    h.setReady(true);
    await (h.host as any).tryFireParked(h.channel.id, platform);
    const attempt = h.store.turnAttempts.list("pending").find(a => a.spec.kind === "parked")!;
    expect(attempt).toBeDefined();
    const wire = parseDispatchSpec(attempt.id, JSON.stringify(attempt.spec));
    expect(wire.voiceNotes?.attachments[0]?.url).toBe(voice[0]!.url);
    if (platform === "google-chat") expect(wire.deliveryChannel?.id).toBe("home.topic-a");
    expect(h.store.getParkedByChannel(platform, h.channel.id)).toBeNull();
    const directory = h.dir; await h.close(true);
    // Startup drains the retained batch, so speech must be ready first, as at a real boot.
    mockSpeech(); h = await fixture(platform, false, directory, speechConfig);
    await h.watcher.tick();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("RESTART_CAPTION");
    expect(h.prompts[0]).toContain("SPOKEN_PARKED_INSTRUCTIONS");
    expect(h.posted.filter(p => p.text?.includes("Heard:")).map(p => p.channel.id))
      .toEqual([platform === "google-chat" ? "home.topic-a" : h.channel.id]);
    await h.watcher.tick(); expect(h.prompts).toHaveLength(1);
  });

  it("keeps the ordinary fail-visible voice semantics on natural drain", async () => {
    const h = await fixture(platform); speech(h, true);
    h.setReady(false); h.manager.start();
    await h.message("failed-voice", "KEEP_CAPTION_ON_ERROR", "topic-a", voice);
    await wait(() => expect(h.store.getParkedByChannel(platform, h.channel.id)).not.toBeNull());
    h.setReady(true); await drain(h);
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("KEEP_CAPTION_ON_ERROR");
    expect(h.prompts[0]).toMatch(/transcription failed/i);
    expect(h.posted.some(p => p.text?.includes("Couldn't transcribe"))).toBe(true);
  });

  it("also transcribes the same cached input when its waiting card Interrupt is chosen", async () => {
    const h = await fixture(platform); h.installComponents(); speech(h);
    await h.command("mode", "queue-mode", "on");
    await h.message("active", "ACTIVE"); await h.began.promise;
    await h.message("voice-interrupt", "INTERRUPT_CAPTION", "topic-a", voice);
    await h.click(h.batchCard(), "Interrupt");
    await wait(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).toContain("INTERRUPT_CAPTION");
    expect(h.prompts[1]).toContain("SPOKEN_PARKED_INSTRUCTIONS");
    expect(h.prompts[1]).not.toContain("data:audio/");
    expect(h.posted.filter(p => p.text?.includes("Heard:")).map(p => p.channel.id))
      .toEqual([platform === "google-chat" ? "home.topic-a" : h.channel.id]);
    expect(h.maxConcurrent()).toBe(1);
  });

  it("gives an honest unavailable-audio outcome when speech is not configured", async () => {
    const h = await fixture(platform), stt = speech(h);
    delete (h.host as any).config.SEAM_GEMINI_API_KEY;
    h.setReady(false); h.manager.start();
    await h.message("unconfigured-voice", "KEEP_UNAVAILABLE_CAPTION", "topic-a", voice);
    await wait(() => expect(h.store.getParkedByChannel(platform, h.channel.id)).not.toBeNull());
    h.setReady(true); await drain(h);
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("KEEP_UNAVAILABLE_CAPTION");
    expect(h.prompts[0]).toMatch(/transcription failed:.*not configured/i);
    expect(h.posted.filter(p => p.text?.includes("Couldn't transcribe")).map(p => p.channel.id))
      .toEqual([platform === "google-chat" ? "home.topic-a" : h.channel.id]);
    expect(stt.mock.calls.filter(([input]) => String(input).startsWith("https://generativelanguage.googleapis.com/"))).toHaveLength(0);
  });
});

it("does not acknowledge or terminalize an attachment-only legacy inbox reply that it cannot deliver", async () => {
  const h = await fixture("discord", true);
  await h.message("active-inbox", "ACTIVE"); await h.began.promise;
  const react = vi.fn(async () => {}), onAdmitted = vi.fn();
  await (h.host as any).handleIncomingMessage({ messageId: "attachment-only-inbox", channel: h.channel,
    authorId: "42", authorName: "Tester", authorIsBot: false, text: "  ", attachments: voice,
    raw: { id: "attachment-only-inbox", react }, onAdmitted });
  expect(h.host.drainInbox(h.record)).toEqual([]);
  expect(react).not.toHaveBeenCalled();
  expect(onAdmitted).not.toHaveBeenCalled();
  expect(h.store.getInbound("attachment-only-inbox")).toBeNull();
  expect(h.router.abortTurn).not.toHaveBeenCalled();
  expect(h.prompts).toHaveLength(1);
});

it("the durable inbox boundary cannot mint a completed receipt for an empty item", async () => {
  const h = await fixture("discord", true);
  expect(h.store.pushInboundInbox({ messageId: "empty-inbox", platform: "discord", channelRef: h.channel.id,
    sessionRecordId: h.record.id, authorId: "42", text: "", attachments: voice,
    createdUtc: new Date().toISOString() }, h.record.id, "human:Tester", "")).toBeNull();
  expect(h.store.getInbound("empty-inbox")).toBeNull();
  expect(h.store.countInbox(h.record.id)).toBe(0);
});
