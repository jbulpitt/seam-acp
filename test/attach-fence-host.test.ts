import { testSessionRouter, testSessionStore } from "./helpers/session-fixture.js";
import { afterEach, describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { BridgeUnreachableError } from "@seam/adapters";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";

const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });

function host(allowAny: boolean, hub: Record<string, unknown>, platform = "discord") {
  const dir = mkdtempSync(path.join(tmpdir(), "seam-attach-host-")); dirs.push(dir);
  const channel = { platform, id: "t1" };
  const store = testSessionStore({});
  const now = new Date().toISOString();
  const record = { id: `${platform}:t1`, platform, channelRef: channel.id, parentRef: null, agentId: "codex",
    acpSessionId: "saved-acp", repoPath: null, configJson: "{}", createdUtc: now, updatedUtc: now };
  store.upsert(record);
  const sent: Array<{ filename?: string; text?: string }> = [];
  const adapter = {
    sendFile: vi.fn(async (_c: unknown, f: { filename: string }) => { sent.push({ filename: f.filename }); }),
    sendMessage: vi.fn(async (_c: unknown, text: string) => { sent.push({ text }); }),
  };
  const self = new Orchestrator({
    logger: pino({ level: "silent" }) as any,
    config: { DATA_DIR: dir, ATTACH_ALLOW_ANY_PATH: allowAny, REPOS_ROOT: "/nonexistent-root", ATTACH_ROOTS: [],
      channelPresets: new Map(), threadPresets: new Map() } as any,
    adapter: adapter as any, store,
    router: testSessionRouter({ describeConfig: () => ({ location: { value: "rhc-server" } }) }),
    renderer: {} as any, modelCatalog: fixtureModelCatalog([]),
  });
  Object.assign(self, { effectiveCwd: () => "/home/ubuntu/Projects/pronoa", bridgeHub: hub });
  return { sent, adapter, self, store, record, channel,
    run: (p: string) => (self as any).emitAttachFence(channel, { content: p }, {}) };
}

describe("seam-attach fence on the thread's host", () => {
  it.each(["discord", "google-chat"])("honors ATTACH_ALLOW_ANY_PATH through the real %s delivery host", async platform => {
    const readHostFile = vi.fn(async () => ({ bytesBase64: Buffer.from("pdf").toString("base64"), filename: "a.pdf", size: 3 }));
    const readAttachmentForSession = vi.fn();
    const h = host(true, { sessionBridgeId: () => undefined, muxFor: () => ({}), readHostFile, readAttachmentForSession }, platform);
    await h.run("/tmp/allie_ortho/a.pdf");
    expect(readHostFile).toHaveBeenCalledWith("rhc-server", "/tmp/allie_ortho/a.pdf");
    expect(readAttachmentForSession).not.toHaveBeenCalled();
    expect(h.sent).toEqual([{ filename: "a.pdf" }]);
    expect(h.adapter.sendFile.mock.calls[0]![0]).toEqual(h.channel);
  });

  it.each(["discord", "google-chat"])("keeps %s workspace confinement and reports the real cause", async platform => {
    const readAttachmentForSession = vi.fn(async () => { throw new Error("path escapes workspace root: /tmp/x.pdf"); });
    const h = host(false, { sessionBridgeId: () => "rhc-server", muxFor: () => ({}), readHostFile: vi.fn(), readAttachmentForSession }, platform);
    await h.run("/tmp/x.pdf");
    expect(h.sent[0]!.text).toContain("path escapes workspace root");
  });

  it("uses the real resolver to deliver a Chat file to the executing prompt's native thread", async () => {
    const h = host(true, { sessionBridgeId: () => "rhc-server", muxFor: () => ({}),
      readHostFile: vi.fn(async () => ({ bytesBase64: Buffer.from("pdf").toString("base64"), filename: "a.pdf", size: 3 })) }, "google-chat");
    const deliveryChannel = { platform: "google-chat", id: "t1.topic", parentId: "t1" };
    h.store.admitInbound({ messageId: "file-prompt", platform: "google-chat", channelRef: h.channel.id,
      sessionRecordId: h.record.id, authorId: "42", text: "Attach the report", createdUtc: new Date().toISOString(),
      preemptive: false, deliveryChannel });
    (h.self as any).liveTurnByChannel.set(h.channel.id, "inbound-file-prompt");
    await h.run("/tmp/allie_ortho/a.pdf");
    expect(h.adapter.sendFile.mock.calls[0]![0]).toEqual(deliveryChannel);
    expect(h.sent).toEqual([{ filename: "a.pdf" }]);
    expect(h.store.get(h.record.id)).toMatchObject({ channelRef: h.channel.id, acpSessionId: "saved-acp" });
  });
});

describe("seam-attach while the host's bridge is reconnecting (#1394)", () => {
  const file = { bytesBase64: Buffer.from("pdf").toString("base64"), filename: "a.pdf", size: 3 };
  const gone = () => { throw new Error('bridge "rhc-server" is not connected'); };
  afterEach(() => { vi.useRealTimers(); });

  /** A host that can be taken away and brought back. */
  function away(allowAny = true) {
    vi.useFakeTimers();
    const ready = new Set<(id: string) => void>();
    let up = false;
    const hub = {
      sessionBridgeId: () => "rhc-server", muxFor: () => ({}),
      isBridgeReady: () => up,
      onBridgeReady: (listener: (id: string) => void) => { ready.add(listener); return () => ready.delete(listener); },
      readHostFile: vi.fn(async (_host: string, requested: string) => up
        ? { ...file, filename: path.basename(requested) } : gone()),
      // Without any-path, an unconnected bridge answers with nothing rather than an error.
      readAttachmentForSession: vi.fn(async () => up ? { bytes: Buffer.from("pdf"), filename: "a.pdf", size: 3 } : null),
    };
    const h = host(allowAny, hub);
    (h.self as any).config.bridgePresets = new Map([["rhc-server", { id: "rhc-server", shortName: "rhc" }]]);
    const reconnect = () => { up = true; for (const listener of [...ready]) listener("rhc-server"); };
    return { ...h, hub, reconnect, texts: () => h.sent.flatMap(s => s.text ? [s.text] : []),
      files: () => h.sent.flatMap(s => s.filename ? [s.filename] : []) };
  }

  function reply(h: ReturnType<typeof away>, output: string[]) {
    const now = new Date().toISOString();
    const attempts = h.store.turnAttempts;
    attempts.registerOwner("test");
    const attempt = attempts.claim({ id: "reply", target: h.channel.id, prompt: "work", session: "live",
      createdUtc: now }, "fixture", "test", "dispatch");
    attempts.complete(attempt, { id: attempt.id, target: h.channel.id, status: "completed", output: "", finishedUtc: now },
      { channel: h.channel.id, texts: output });
    Object.assign(h.adapter, { findMessageByNonce: vi.fn(async () => ({ status: "absent" })) });
    return {
      deliver: () => (h.self as any).recoverRecordedDelivery(attempts.get(attempt.id), h.channel, false, 0),
      receipt: () => attempts.get(attempt.id),
    };
  }

  it("posts the read failure in order and still delivers the next recorded file", async () => {
    const h = away();
    h.reconnect();
    h.hub.readHostFile.mockRejectedValueOnce(new Error("permission denied by the host"));
    const r = reply(h, ["```seam-attach\n/tmp/private.pdf\n```", "```seam-attach\n/tmp/good.pdf\n```"]);
    expect(await r.deliver()).toBe("delivered");
    expect(h.sent).toEqual([
      { text: "_(couldn't read `/tmp/private.pdf` from the host: permission denied by the host)_" },
      { filename: "good.pdf" },
    ]);
    expect(r.receipt()?.deliveryDone).toBe(true);
  });

  it("keeps streaming past a parked recorded file and posts it after reconnect", async () => {
    const h = away();
    const r = reply(h, ["```seam-attach\n/tmp/a.pdf\n```", "later text"]);
    const delivery = r.deliver();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await delivery).toBe("deferred");
    expect(h.texts()).toEqual(["_(`/tmp/a.pdf` will be posted here when **rhc** reconnects.)_", "later text"]);
    expect(r.receipt()?.deliveryPayload).toMatchObject({ stream: { delivered: 0, acknowledged: [1] } });
    h.reconnect();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.files()).toEqual(["a.pdf"]);
    expect(r.receipt()).toMatchObject({ deliveryDone: true, deliveryPayload: { stream: { delivered: 2 } } });
  });

  it.each([true, false])("posts the file in its place once the host is back (any path: %s)", async allowAny => {
    const h = away(allowAny);
    let posted = false;
    const run = h.run("/tmp/a.pdf").then(() => { posted = true; });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(posted).toBe(false);
    expect(h.sent).toEqual([]);
    h.reconnect();
    await vi.advanceTimersByTimeAsync(1_000);
    await run;
    expect(h.sent).toEqual([{ filename: "a.pdf" }]);
  });

  it("retries a read that was cut off on the wire", async () => {
    const h = away();
    h.reconnect();
    h.hub.readHostFile.mockRejectedValueOnce(new BridgeUnreachableError("bridge connection closed", true));
    const run = h.run("/tmp/a.pdf");
    await vi.advanceTimersByTimeAsync(1_000);
    await run;
    expect(h.sent).toEqual([{ filename: "a.pdf" }]);
  });

  it("lets the reply go on after 30s and posts the files, in order, when the host is back", async () => {
    const h = away();
    const first = h.run("/tmp/a.png");
    await vi.advanceTimersByTimeAsync(30_000);
    await first;
    await h.run("/tmp/b.png");  // no second wait in place
    expect(h.texts()).toEqual([
      "_(`/tmp/a.png` will be posted here when **rhc** reconnects.)_",
      "_(`/tmp/b.png` will be posted here when **rhc** reconnects.)_",
    ]);
    expect(h.files()).toEqual([]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    h.reconnect();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.files()).toEqual(["a.png", "b.png"]);
    expect(h.self.pendingContinuationCount).toBe(0);
  });

  it("names the file and why when the host stays away for 15 minutes", async () => {
    const h = away();
    const run = h.run("/tmp/a.pdf");
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 2_000);
    await run;
    expect(h.texts().at(-1)).toBe(
      "_(couldn't read `/tmp/a.pdf` from the host: **rhc** did not reconnect within 15 minutes)_");
    expect(h.files()).toEqual([]);
  });

  it("queues a later file behind one still being read after the host returns", async () => {
    const h = away();
    const read = h.hub.readHostFile.getMockImplementation()!;
    h.hub.readHostFile.mockImplementation(async (host: string, requested: string) => {
      const found = await read(host, requested);
      if (requested.endsWith("a.png")) await new Promise(resolve => setTimeout(resolve, 5_000));
      return found;
    });
    const first = h.run("/tmp/a.png");
    await vi.advanceTimersByTimeAsync(30_000);
    await first;
    h.reconnect();
    await vi.advanceTimersByTimeAsync(1_000);
    await h.run("/tmp/b.png");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.files()).toEqual(["a.png", "b.png"]);
    expect(h.texts()).toEqual(["_(`/tmp/a.png` will be posted here when **rhc** reconnects.)_"]);
  });

  it.each([["in place", 5_000], ["after the reply went on", 60_000]])(
    "says so at once when Seam shuts down while waiting %s, without holding the drain", async (_when, waited) => {
      const h = away();
      const run = h.run("/tmp/a.pdf");
      await vi.advanceTimersByTimeAsync(waited);
      const drain = h.self.quiesce({ timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await drain).drained).toBe(true);
      await run;
      expect(h.texts().at(-1)).toBe("_(couldn't read `/tmp/a.pdf` from the host: "
        + "Seam restarted while waiting for the host to reconnect; ask for the file again)_");
    });

  it("does not wait in place while redelivering a saved reply at boot", async () => {
    const h = away();
    const now = new Date().toISOString();
    h.store.admitInbound({ messageId: "p", platform: "discord", channelRef: h.channel.id, sessionRecordId: h.record.id,
      authorId: "42", text: "Attach the report", createdUtc: now });
    const attempts = h.store.turnAttempts;
    attempts.registerOwner("previous-boot");
    const attempt = attempts.claim({ id: "inbound-p", target: h.channel.id, prompt: "x", session: "live",
      createdUtc: now }, "fixture", "previous-boot", "inbound");
    attempts.bind(attempt, "saved-acp");
    attempts.startPrompt(attempt);
    attempts.complete(attempt, { id: attempt.id, target: h.channel.id, status: "completed", output: "done", finishedUtc: now });
    attempts.prepareDelivery(attempt.id, h.channel.id, { kind: "message", text: "```seam-attach\n/tmp/a.pdf\n```" });
    Object.assign(h.adapter, { findMessageByNonce: vi.fn(async () => ({ status: "absent" })) });
    // The clock is stopped, so this would never return from a wait in place.
    await (h.self as any).recoverInboundOutput();
    expect(h.texts()).toEqual(["_(`/tmp/a.pdf` will be posted here when **rhc** reconnects.)_"]);
    h.reconnect();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.files()).toEqual(["a.pdf"]);
  });
});
