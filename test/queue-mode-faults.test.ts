// Queue mode must not lose text, forget who wrote it, or answer only in another topic.
import { afterEach, describe, expect, it, vi } from "vitest";
import { userQueueFixture } from "./helpers/user-message-queue.js";
import { isRestrictedParticipant, UNKNOWN_AUTHOR_ID } from "../packages/core/src/config.js";
import { isChoiceAuthoringRefused } from "../packages/core/src/core/choice/types.js";
import { elicitationCustomId } from "../packages/core/src/core/elicitation/types.js";
import { limitingAuthorId, parkedAuthors } from "../packages/core/src/core/turn-authors.js";
import type { ParkedPrompt } from "../packages/core/src/core/parked-prompts/types.js";

type Harness = Awaited<ReturnType<typeof userQueueFixture>>;
type Files = Array<{ filename: string; contentType: string; size: number; url: string }>;
const ADMIN = "42", STUDENT = "43";
const fixtures: Harness[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) await fixture.close();
  vi.restoreAllMocks();
});
const wait = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 10 });
const pending = (h: Harness) => h.store.getParkedByChannel(h.channel.platform, h.channel.id);

async function fixture(platform: string, config: Record<string, unknown> = {}) {
  const h = await userQueueFixture(platform, false, { config: { SEAM_MIDTURN_REPLY_MODE: "queue", ...config } });
  fixtures.push(h);
  await h.message("active", "ACTIVE");
  await h.began.promise;
  return h;
}

/** An ordinary message from either allowed user, which the shared fixture cannot send. */
function say(h: Harness, id: string, text: string,
  options: { user?: string; name?: string; topic?: string; files?: Files } = {}): Promise<unknown> {
  const { user = ADMIN, name = "Tester", topic = "topic-a", files } = options;
  if (h.channel.platform === "google-chat") {
    return h.input.receiveEvent({ type: "MESSAGE",
      space: { name: "spaces/home", spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES" },
      user: { name: `users/${user}`, displayName: name, type: "HUMAN" },
      message: { name: `spaces/home/messages/${id}`, text, thread: { name: `spaces/home/threads/${topic}` }, threadReply: true,
        attachment: files?.map(f => ({ contentName: f.filename, contentType: f.contentType,
          attachmentDataRef: { resourceName: f.url } })) } }, undefined, undefined, "workspace");
  }
  return (h.host as any).handleIncomingMessage({ messageId: id, channel: h.channel, text, raw: { id },
    authorId: user, authorName: name, authorIsBot: false, attachments: files });
}
const student = { user: STUDENT, name: "Student" };

/** Runs `look` while the batch's turn is executing. */
function duringBatch(h: Harness, look: () => unknown) {
  const original = h.runtime.prompt.getMockImplementation()!;
  h.runtime.prompt.mockImplementation(async (text: string) => {
    if (!text.endsWith("ACTIVE")) await look();
    return original(text);
  });
}
const identity = (h: Harness) => ({ author: h.host.currentAuthorId(h.channel.id), speaker: h.host.currentSpeaker(h.channel.id) });

async function runBatch(h: Harness) {
  h.active.resolve();
  await h.activeEnded.promise;
  await wait(() => expect(h.store.turnAttempts.list("pending").some(a => a.spec.kind === "parked")).toBe(true));
  await h.watcher.tick();
  await wait(() => expect(h.prompts).toHaveLength(2));
}

describe.each(["discord", "google-chat"])("%s queued files", platform => {
  const file: Files = [{ filename: "big.bin", contentType: "application/octet-stream", size: 0,
    url: "data:application/octet-stream;base64,AAAA" }];

  async function expectTextKept(h: Harness, reason: string) {
    await wait(() => expect(h.posted.some(p => p.text?.includes("not sent to the agent") && p.text.includes(reason))).toBe(true));
    expect(pending(h)?.prompt).toContain("PLEASE_READ");
    expect(pending(h)?.prompt).toContain(reason);
    expect(pending(h)?.attachments).toHaveLength(0);
    await runBatch(h);
    expect(h.prompts[1]).toContain("PLEASE_READ");
    expect(h.prompts[1]).toContain("big.bin");
  }

  it("keeps the text when a file is over the queued limit", async () => {
    const h = await fixture(platform);
    const bytes = 25 * 1024 * 1024 + 1;
    // Google Chat does not declare a size, so its limit applies to the download.
    h.output.downloadAttachment.mockResolvedValue(Buffer.alloc(bytes));
    await say(h, "b", "PLEASE_READ", { files: [{ ...file[0]!, size: platform === "discord" ? bytes : 0 }] });
    await expectTextKept(h, "over the 25 MB limit");
  });

  it("keeps the text when a file cannot be downloaded", async () => {
    const h = await fixture(platform);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 404, statusText: "Not Found" }));
    h.output.downloadAttachment.mockRejectedValue(new Error("download 404 Not Found"));
    await say(h, "b", "PLEASE_READ", { files: file });
    await expectTextKept(h, "download 404 Not Found");
  });
});

describe.each(["discord", "google-chat"])("%s queued turns keep their authors", platform => {
  it("runs a mixed batch under its most limited contributor and labels each part", async () => {
    const h = await fixture(platform);
    let seen: ReturnType<typeof identity> | undefined;
    let choice: unknown;
    duringBatch(h, async () => {
      seen = identity(h);
      choice = await h.host.createChoice(h.store.get(h.record.id)!, {});
    });
    await say(h, "b", "FROM_ADMIN");
    await say(h, "c", "FROM_STUDENT", student);
    await runBatch(h);
    expect(seen).toEqual({ author: STUDENT, speaker: STUDENT });
    expect(choice).toEqual({ ok: false, error: "Restricted participants cannot publish choice cards." });
    expect(h.prompts[1]).toMatch(/\[From Tester \(id 42\)\]\nFROM_ADMIN/);
    expect(h.prompts[1]).toMatch(/\[From Student \(id 43\)\]\nFROM_STUDENT/);
    expect(h.prompts[1]).toContain("Several people are behind this message");
    await wait(() => expect(h.host.currentAuthorId(h.channel.id)).toBeUndefined());
  });

  it("names a lone admin to the tools that check who is speaking", async () => {
    const h = await fixture(platform, { SPEAKER_IDENTITY_ENABLED: true });
    let seen: ReturnType<typeof identity> | undefined;
    duringBatch(h, () => { seen = identity(h); });
    await say(h, "b", "ADMIN_ONLY");
    await runBatch(h);
    expect(seen).toEqual({ author: ADMIN, speaker: ADMIN });
  });

  it("keeps a participant's limits when someone else presses Interrupt", async () => {
    const h = await fixture(platform);
    h.installComponents();
    let seen: ReturnType<typeof identity> | undefined;
    duringBatch(h, () => { seen = identity(h); });
    await say(h, "b", "FROM_STUDENT", student);
    await wait(() => expect(pending(h)?.noticeMessageId).toBeTruthy());
    await h.click(h.batchCard(), "Interrupt", ADMIN);
    await wait(() => expect(h.prompts).toHaveLength(2));
    expect(seen).toEqual({ author: STUDENT, speaker: STUDENT });
    expect(h.prompts[1]).toContain("[From Student (id 43)]\nFROM_STUDENT");
  });

  it.each([
    ["the only author", [student]],
    ["the second of two authors", [{}, student]],
  ])("lets %s answer a question the queued turn asks", async (_label, authors) => {
    const h = await fixture(platform);
    const card = vi.fn(async (channel: unknown) => ({ channel, id: "question-card" }));
    Object.assign(h.output, { sendElicitationCard: card, editElicitationCard: vi.fn(async () => {}) });
    let answer: Promise<unknown> | undefined;
    duringBatch(h, () => {
      answer = (h.host as any).elicitations.create(h.store.get(h.record.id), {
        mode: "form", sessionId: "same-acp", message: "Proceed?",
        requestedSchema: { type: "object", title: "Proceed", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      }, { requestId: 7, signal: new AbortController().signal });
      return answer;
    });
    for (const [i, author] of authors.entries()) await say(h, `q${i}`, `PART_${i}`, author);
    h.active.resolve();
    await h.activeEnded.promise;
    await wait(() => expect(h.store.turnAttempts.list("pending").some(a => a.spec.kind === "parked")).toBe(true));
    const tick = h.watcher.tick();
    await wait(() => expect(h.store.listOpenElicitations()[0]?.messageId).toBe("question-card"));
    const row = h.store.listOpenElicitations()[0]!;
    await (h.host as any).elicitations.handleComponent({ customId: elicitationCustomId("bool", row.id, "1"),
      messageId: row.messageId, channel: h.channel, userId: STUDENT, userName: "Student", interactionId: "yes",
      kind: "button", replyEphemeral: vi.fn(async () => {}) });
    await expect(answer).resolves.toEqual({ action: "accept", content: { ok: true } });
    await tick;
  });

  it("labels each voice note with the person who sent it", async () => {
    const h = await fixture(platform, { SEAM_GEMINI_API_KEY: "synthetic-only", SEAM_GEMINI_STT_MODEL: "gemini-3.7-flash" });
    const originalFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("data:")) return originalFetch(input, init);
      return Response.json({ candidates: [{ content: { parts: [{ text: "SPOKEN" }] } }] });
    });
    const voice = (name: string): Files => [{ filename: name, contentType: "audio/ogg", size: 4,
      url: "data:audio/ogg;base64,T2dnUw==" }];
    await say(h, "b", "ONE", { files: voice("a.ogg") });
    await say(h, "c", "TWO", { ...student, files: voice("b.ogg") });
    await runBatch(h);
    expect(h.prompts[1]).toContain("The user (Tester) sent a voice note");
    expect(h.prompts[1]).toContain("The user (Student) sent a voice note");
  });
});

describe("unknown authors", () => {
  const admins = new Set([ADMIN]), participants = new Set([STUDENT]);

  it("are restricted, even with no participant list", () => {
    expect(isRestrictedParticipant(UNKNOWN_AUTHOR_ID, undefined, undefined)).toBe(true);
    expect(isChoiceAuthoringRefused(UNKNOWN_AUTHOR_ID, undefined, admins)).toBe(true);
  });

  it("restrict the whole batch, including a merged row stored without its authors", () => {
    const row = { authorId: ADMIN, authorName: "Tester", revision: 2 } as ParkedPrompt;
    expect(limitingAuthorId(parkedAuthors(row), participants, admins)).toBe(UNKNOWN_AUTHOR_ID);
    expect(limitingAuthorId([], participants, admins)).toBe(UNKNOWN_AUTHOR_ID);
    expect(limitingAuthorId(parkedAuthors({ ...row, revision: 1 }), participants, admins)).toBe(ADMIN);
  });
});

describe("Google Chat second topic", () => {
  const notices = (h: Harness) => h.posted.filter(p => p.text?.includes("Added to the messages already waiting"));

  it("tells a second topic that its message joined the batch and where the answer goes", async () => {
    const h = await fixture("google-chat");
    await say(h, "b", "IN_A");
    await say(h, "c", "ALSO_IN_A");
    await say(h, "d", "IN_B", { topic: "topic-b" });
    await wait(() => expect(notices(h)).toHaveLength(1));
    expect(notices(h)[0]!.channel.id).toBe("home.topic-b");
  });

  it("says nothing extra on Discord, where there is one place to answer", async () => {
    const h = await fixture("discord");
    await say(h, "b", "ONE");
    await say(h, "c", "TWO");
    expect(pending(h)?.prompt).toContain("TWO");
    expect(notices(h)).toHaveLength(0);
  });
});
