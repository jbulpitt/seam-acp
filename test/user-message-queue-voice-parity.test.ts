import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userQueueFixture } from "./helpers/user-message-queue.js";
import { PARKED_ATTACH_MAX_BYTES } from "../packages/core/src/core/parked-prompts/attachments.js";
import { dispatchDirs, parseDispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { parkedTurnContext } from "../packages/core/src/core/parked-turn-card.js";
import { projectAttemptCard } from "../packages/core/src/core/attempt-card-projection.js";

const all: Awaited<ReturnType<typeof userQueueFixture>>[] = [];
async function fixture(platform: string, directory?: string, config?: Record<string, unknown>) {
  const h = await userQueueFixture(platform, false, { directory, config }); all.push(h); return h;
}
afterEach(async () => { for (const h of all.splice(0).reverse()) await h.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const wait = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 10 });
type Outcome = "transcribed" | "failed" | "unavailable" | "one-of-several-failed";
const originalFetch = globalThis.fetch;

function speech(outcome: Outcome) {
  let calls = 0;
  const bytes = Buffer.from("Q1219_PARITY_AUDIO");
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("data:")) return originalFetch(input, init);
    if (url.startsWith("https://cdn.synthetic.invalid/")) return new Response(new Uint8Array(bytes));
    if (!url.startsWith("https://generativelanguage.googleapis.com/")) throw new Error(`Unexpected fixture network: ${url}`);
    ++calls;
    const fails = outcome === "failed" || outcome === "one-of-several-failed" && calls === 2;
    return fails ? Response.json({ error: { message: "synthetic one-note decode failure" } }, { status: 400 })
      : Response.json({ candidates: [{ content: { parts: [{ text: `PARITY_TRANSCRIPT_${calls}` }] } }] });
  });
  return { bytes, count: () => calls, reset: () => { calls = 0; } };
}

const speechConfig = (outcome: Outcome) => ({ SEAM_GEMINI_STT_MODEL: "gemini-3.7-flash",
  ...(outcome === "unavailable" ? {} : { SEAM_GEMINI_API_KEY: "synthetic-only" }) });
function configureSpeech(h: Awaited<ReturnType<typeof fixture>>, outcome: Outcome) {
  Object.assign((h.host as any).config, speechConfig(outcome));
}
const heard = (h: Awaited<ReturnType<typeof fixture>>) => h.posted.filter(p => /Heard:|Couldn't transcribe voice note/.test(p.text ?? ""));
function block(text: string): string {
  const start = text.indexOf("_The user (");
  expect(start).toBeGreaterThanOrEqual(0);
  return text.slice(start);
}

describe.each(["discord", "google-chat"])("%s online/waiting voice parity", platform => {
  it.each<Outcome>(["transcribed", "failed", "unavailable", "one-of-several-failed"])("uses identical agent audio text and user notices for %s", async outcome => {
    const mock = speech(outcome);
    const files = Array.from({ length: outcome === "one-of-several-failed" ? 3 : 1 }, (_, index) => ({
      filename: `native-${index}.ogg`, contentType: "audio/ogg", size: mock.bytes.length,
      url: `https://cdn.synthetic.invalid/native-${index}.ogg`,
    }));
    const online = await fixture(platform); configureSpeech(online, outcome);
    online.output.downloadAttachment.mockResolvedValue(mock.bytes);
    await online.message("online", "SAME_CAPTION", "topic-a", files);
    await wait(() => expect(online.prompts).toHaveLength(1));
    await wait(() => expect(online.host.isChannelBusy(online.channel)).toBe(false));
    const onlineBlock = block(online.prompts[0]!);
    const onlineNotices = heard(online).map(p => p.text);
    expect(onlineNotices).toHaveLength(1);
    expect(online.hub.writeAttachment).not.toHaveBeenCalled();
    expect(mock.count()).toBe(outcome === "unavailable" ? 0 : files.length);
    mock.reset();

    const waiting = await fixture(platform); configureSpeech(waiting, outcome);
    waiting.output.downloadAttachment.mockResolvedValue(mock.bytes);
    waiting.setReady(false); waiting.manager.start();
    await waiting.message("waiting", "SAME_CAPTION", "topic-a", files);
    await wait(() => expect(waiting.store.getParkedByChannel(platform, waiting.channel.id)).not.toBeNull());
    waiting.setReady(true);
    await wait(() => expect(waiting.store.turnAttempts.list("pending")).toHaveLength(1));
    await waiting.watcher.tick();
    expect(waiting.prompts).toHaveLength(1);
    expect(waiting.prompts[0]).toContain("SAME_CAPTION");
    expect(block(waiting.prompts[0]!)).toBe(onlineBlock);
    expect(heard(waiting).map(p => p.text)).toEqual(onlineNotices);
    expect(heard(waiting).map(p => p.channel.id)).toEqual([platform === "google-chat" ? "home.topic-a" : waiting.channel.id]);
    expect(waiting.hub.writeAttachment).not.toHaveBeenCalled();
    expect(mock.count()).toBe(outcome === "unavailable" ? 0 : files.length);
    expect(waiting.prompts[0]?.includes("data:audio/")).toBe(false);
    if (outcome === "one-of-several-failed") {
      expect(waiting.prompts[0]).toContain("PARITY_TRANSCRIPT_1");
      expect(waiting.prompts[0]).toContain("synthetic one-note decode failure");
      expect(waiting.prompts[0]).toContain("PARITY_TRANSCRIPT_3");
    }
  });
});

it("retains a maximum accepted waiting voice note through SQL, ingress and restart without displaying its base64", async () => {
  const bytes = Buffer.alloc(PARKED_ATTACH_MAX_BYTES, "Q1219_MAX_VOICE_BOUNDARY_ONLY_");
  const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
  const expected = digest(bytes);
  const needle = bytes.subarray(0, 96).toString("base64");
  const mock = speech("transcribed");
  let h = await fixture("google-chat"); configureSpeech(h, "transcribed");
  h.output.downloadAttachment.mockResolvedValue(bytes);
  h.setReady(false);
  await h.message("max-voice", "BOUNDARY_CAPTION", "topic-a", [{ filename: "boundary.ogg",
    contentType: "audio/ogg", size: bytes.length, url: "native-max-voice-resource" }]);
  await wait(() => expect(h.store.getParkedByChannel("google-chat", h.channel.id)).not.toBeNull());
  await wait(() => expect(h.host.isChannelBusy(h.channel)).toBe(false));
  const batch = h.store.getParkedByChannel("google-chat", h.channel.id)!;
  expect(batch.attachments[0]?.size).toBe(PARKED_ATTACH_MAX_BYTES);
  h.setReady(true); await (h.host as any).tryFireParked(h.channel.id, "google-chat");
  const a = h.store.turnAttempts.list("pending").find(a => a.spec.kind === "parked")!;
  expect(a).toBeDefined();
  const wireText = await readFile(path.join(dispatchDirs(h.dir).pending, `${a.id}.json`), "utf8");
  const wire = parseDispatchSpec(a.id, wireText);
  const cached = Buffer.from(wire.voiceNotes!.attachments[0]!.url.split(",")[1]!, "base64");
  expect(cached.length).toBe(PARKED_ATTACH_MAX_BYTES);
  expect(digest(cached)).toBe(expected);
  expect(existsSync(path.join(h.dir, "parked-attachments", batch.id))).toBe(false);
  const beforeRestart = { logs: h.logs, posted: h.posted, panels: [...h.panels.values()] };
  const directory = h.dir; await h.close(true);
  // Startup drains the retained batch, so speech must be ready first, as at a real boot.
  h = await fixture("google-chat", directory, speechConfig("transcribed"));
  const reopened = h.store.turnAttempts.get(a.id)!;
  const restored = Buffer.from(reopened.spec.voiceNotes!.attachments[0]!.url.split(",")[1]!, "base64");
  expect(restored.length).toBe(PARKED_ATTACH_MAX_BYTES);
  expect(digest(restored)).toBe(expected);
  const progress = h.host.inspectThreadWorkProgress(h.channel.id);
  const views = await h.host.inspectChannelQueues([h.channel.id]);
  const workflows = await (h.host as any).collectInterruptedRows(h.channel.id);
  const context = parkedTurnContext(reopened, {}, h.channel.id);
  const projection = projectAttemptCard({ ...reopened, state: "suspended", stalledReason: "synthetic wait" }, reopened);
  expect(JSON.stringify([progress, [...views], workflows, context, projection]).includes(needle)).toBe(false);
  await h.watcher.tick(); await h.watcher.tick();
  expect(h.prompts).toHaveLength(1);
  expect(h.prompts[0]).toContain("BOUNDARY_CAPTION");
  expect(h.prompts[0]).toContain("PARITY_TRANSCRIPT_1");
  expect(mock.count()).toBe(1);
  expect(JSON.stringify(beforeRestart).includes(needle)).toBe(false);
  expect(JSON.stringify(h.logs).includes(needle)).toBe(false);
  expect(JSON.stringify([h.posted, [...h.panels.values()]]).includes(needle)).toBe(false);
  expect(h.prompts.some(text => text.includes(needle))).toBe(false);
}, 120_000);
