import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import type { ParkedPrompt } from "../packages/core/src/core/parked-prompts/types.js";
import { saveParkedAttachment, loadParkedAttachmentBytes } from "../packages/core/src/core/parked-prompts/attachments.js";

let dir: string;
let store: SessionStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-user-batch-"));
  store = new SessionStore(path.join(dir, "seam.db"));
});
afterEach(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const first = { platform: "google-chat", id: "SPACE.TOPIC_A" };
const second = { platform: "google-chat", id: "SPACE.TOPIC_B" };
function contribution(id: string, prompt = id): ParkedPrompt {
  return { id, platform: "google-chat", channelRef: "SPACE", parentRef: null, location: "local",
    kind: "user_queue", prompt, authorId: "tester", authorName: null, noticeMessageId: null,
    attachments: [], deliveryChannel: id === "a" ? first : second, createdUtc: "2026-12-21T00:00:00Z" };
}
function admission(id: string) {
  return { messageId: id, platform: "google-chat", channelRef: "SPACE", sessionRecordId: "google-chat:SPACE",
    authorId: "tester", text: id, preemptive: false, createdUtc: "2026-12-21T00:00:00Z" };
}
function spec(p: ParkedPrompt) {
  return { id: `parked-${p.id}`, target: p.channelRef, targetPlatform: p.platform,
    prompt: p.prompt, session: "live" as const, kind: "parked" as const };
}

describe("durable user-message batch admission", () => {
  it("appends in admission order, retains first delivery topic and survives reopen", () => {
    store.appendParkedBatch(contribution("a"), admission("m1"));
    store.appendParkedBatch(contribution("b"), admission("m2"));
    store.close(); store = new SessionStore(path.join(dir, "seam.db"));
    const p = store.getParkedByChannel("google-chat", "SPACE")!;
    expect(p).toMatchObject({ id: "a", prompt: "a\n\n---\n\nb", deliveryChannel: first });
    expect(store.getInbound("m1")?.state).toBe("completed");
    expect(store.getInbound("m2")?.state).toBe("completed");
  });

  it("deduplicates a contribution even after its batch has been claimed", () => {
    const p = store.appendParkedBatch(contribution("a"), admission("m1")).parked!;
    expect(store.admitParkedBatch(p, spec(p))).toBeTruthy();
    expect(store.appendParkedBatch(contribution("b"), admission("m1")).duplicate).toBe(true);
    expect(store.getParkedByChannel("google-chat", "SPACE")).toBeNull();
  });

  it("an append before the conditional claim belongs to that batch; later appends start the next", () => {
    const old = store.appendParkedBatch(contribution("a"), admission("m1")).parked!;
    const merged = store.appendParkedBatch(contribution("b"), admission("m2")).parked!;
    expect(store.admitParkedBatch(old, spec(old))).toBeNull();
    expect(store.turnAttempts.list("pending")).toHaveLength(0);
    expect(store.admitParkedBatch(merged, spec(merged))).toMatchObject({ prompt: "a\n\n---\n\nb" });
    const next = store.appendParkedBatch(contribution("c"), admission("m3")).parked!;
    expect(next).toMatchObject({ id: "c", prompt: "c", deliveryChannel: second });
  });

  it("does not claim a cleared batch or consume a replacement batch", () => {
    const old = store.appendParkedBatch(contribution("a"), admission("m1")).parked!;
    store.deleteParked(old.id);
    store.appendParkedBatch(contribution("b"), admission("m2"));
    expect(store.admitParkedBatch(old, spec(old))).toBeNull();
    expect(store.getParkedByChannel("google-chat", "SPACE")?.id).toBe("b");
  });

  it("appends to existing stored rows without replacing their text or attachments", () => {
    const legacy = contribution("a");
    delete legacy.deliveryChannel;
    legacy.attachments = [{ filename: "old.txt", mime: "text/plain", size: 3 }];
    store.upsertParked(legacy);
    store.close(); store = new SessionStore(path.join(dir, "seam.db"));
    const merged = store.appendParkedBatch(contribution("b"), admission("m2")).parked!;
    expect(merged.prompt).toBe("a\n\n---\n\nb");
    expect(merged.attachments).toEqual(legacy.attachments);
    expect(merged.deliveryChannel).toBeUndefined();
  });

  it("retains distinct files with the same filename without overwriting bytes", async () => {
    const a = await saveParkedAttachment(dir, "batch", { filename: "same.txt", mime: "text/plain", bytes: Buffer.from("first"), unique: true });
    const b = await saveParkedAttachment(dir, "batch", { filename: "same.txt", mime: "text/plain", bytes: Buffer.from("second"), unique: true });
    expect(a.filename).toBe(b.filename);
    expect(await loadParkedAttachmentBytes(dir, "batch", a)).toEqual(Buffer.from("first"));
    expect(await loadParkedAttachmentBytes(dir, "batch", b)).toEqual(Buffer.from("second"));
  });

  it("an interrupt cancels only unstarted user batches and leaves independent work and other platforms intact", () => {
    const p = store.appendParkedBatch(contribution("a"), admission("m1")).parked!;
    store.admitParkedBatch(p, spec(p));
    store.turnAttempts.admit({ ...spec(p), id: "wake-independent", kind: "wake" });
    store.admitInbound({ ...admission("discord-source"), platform: "discord" });
    expect(store.admitUserInterrupt(admission("interrupt"))).not.toBeNull();
    expect(store.turnAttempts.get(`parked-${p.id}`)?.state).toBe("cancelled");
    expect(store.turnAttempts.get("wake-independent")?.state).toBe("pending");
    expect(store.getInbound("discord-source")?.state).toBe("pending");
    expect(store.getInbound("interrupt")).toMatchObject({ userMessageAction: "interrupt", interruptApplied: false });
    store.appendParkedBatch(contribution("b"), admission("m2"));
    expect(store.admitUserInterrupt(admission("interrupt"))).toBeNull();
    expect(store.getParkedByChannel("google-chat", "SPACE")?.id).toBe("b");
    store.markInboundInterruptApplied("interrupt");
    store.close(); store = new SessionStore(path.join(dir, "seam.db"));
    expect(store.getInbound("interrupt")?.interruptApplied).toBe(true);
  });
});
