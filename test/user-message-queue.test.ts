import { afterEach, describe, expect, it, vi } from "vitest";
import { userQueueFixture, deferred } from "./helpers/user-message-queue.js";

const fixtures: Awaited<ReturnType<typeof userQueueFixture>>[] = [];
afterEach(async () => { for (const h of fixtures.splice(0).reverse()) await h.close(); vi.restoreAllMocks(); });
async function fixture(platform: string, inbox = false, options?: Parameters<typeof userQueueFixture>[2]) {
  const h = await userQueueFixture(platform, inbox, options); fixtures.push(h); return h;
}
const wait = (check: () => void) => vi.waitFor(check, { timeout: 2000, interval: 10 });
const pending = (h: Awaited<ReturnType<typeof fixture>>) => h.store.getParkedByChannel(h.channel.platform, h.channel.id);
async function runBatch(h: Awaited<ReturnType<typeof fixture>>) {
  h.active.resolve(); await h.activeEnded.promise;
  await wait(() => expect(h.store.turnAttempts.list("pending").some(a => a.spec.kind === "parked"), JSON.stringify({
    inbound: h.store.listInboundNonterminal(), logs: h.logs.slice(-10),
  })).toBe(true));
  await h.watcher.tick();
}

describe.each(["discord", "google-chat"])("%s user-message queue and explicit interrupt", platform => {
  it("keeps ordinary messages preemptive in abort mode without overlapping prompts", async () => {
    const h = await fixture(platform);
    await h.message("a", "ACTIVE"); await h.began.promise;
    await h.message("b", "REPLACEMENT");
    await wait(() => expect(h.prompts).toHaveLength(2));
    expect(h.router.abortTurn).toHaveBeenCalledOnce();
    expect(h.prompts[1]).toContain("REPLACEMENT");
    expect(h.maxConcurrent()).toBe(1);
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("same-acp");
  });

  it("queues ordinary messages when the deployment default is queue, unless the session turns it off", async () => {
    const h = await fixture(platform, false, { config: { SEAM_MIDTURN_REPLY_MODE: "queue" } });
    expect(h.host.messagesWhileBusy(h.channel)).toBe("queue");
    await h.message("a", "ACTIVE"); await h.began.promise;
    await h.message("b", "WAITS");
    expect(pending(h)?.prompt).toBe("WAITS");
    expect(h.router.abortTurn).not.toHaveBeenCalled();
    await h.command("off", "queue-mode", "off");
    await h.message("c", "REPLACEMENT");
    await wait(() => expect(h.prompts).toHaveLength(2));
    expect(h.router.abortTurn).toHaveBeenCalledOnce();
    expect(h.prompts[1]).toContain("REPLACEMENT");
  });

  it("closes the running turn's question when a typed answer is queued, but not for /queue", async () => {
    const h = await fixture(platform, false, { config: { SEAM_MIDTURN_REPLY_MODE: "queue" } });
    await h.message("a", "ACTIVE"); await h.began.promise;
    // Spy once the turn runs: the first message closes older questions on its way in.
    const cancel = vi.spyOn((h.host as any).elicitations, "cancelForSession").mockImplementation(async () => {
      expect(pending(h)?.prompt).toContain("MY_ANSWER");
      return 1;
    });
    await h.command("q", "queue", "LATER");
    expect(cancel).not.toHaveBeenCalled();
    await h.message("b", "MY_ANSWER");
    await wait(() => expect(cancel).toHaveBeenCalledOnce());
    expect(cancel).toHaveBeenCalledWith(h.record.id, "superseded", expect.any(String));
    expect(h.router.abortTurn).not.toHaveBeenCalled();
    await runBatch(h);
    expect(h.prompts[1]).toContain("LATER\n\n---\n\nMY_ANSWER");
  });

  it("runs an idle ordinary message in Queue mode and lets default-mode ordinary input clear a waiting batch", async () => {
    const h = await fixture(platform);
    await h.command("mode", "queue-mode", "on");
    await h.message("a", "ACTIVE"); await h.began.promise;
    expect(pending(h)).toBeNull();
    await h.command("q", "queue", "DO_NOT_RUN");
    await h.command("off", "queue-mode", "off");
    await h.message("b", "DEFAULT_REPLACEMENT");
    await wait(() => expect(h.prompts).toHaveLength(2));
    expect(pending(h)).toBeNull();
    expect(h.prompts[1]).toContain("DEFAULT_REPLACEMENT");
    expect(h.prompts.join("\n")).not.toContain("DO_NOT_RUN");
  });

  it("merges ordinary and command contributions in order, deduplicates, and preserves a batch when mode changes", async () => {
    const h = await fixture(platform);
    await h.command("mode", "queue-mode", "on");
    await h.message("a", "ACTIVE"); await h.began.promise;
    await h.message("b", "one", "topic-a");
    await h.command("q", "queue", "two", "topic-b");
    await h.message("c", "three", "topic-b");
    await h.message("b", "DUPLICATE", "topic-a");
    await h.command("q", "queue", "DUPLICATE", "topic-b");
    const row = pending(h)!;
    expect(row.prompt).toBe("one\n\n---\n\ntwo\n\n---\n\nthree");
    expect(h.router.abortTurn).not.toHaveBeenCalled();
    expect(h.prompts).toHaveLength(1);
    if (platform === "google-chat") expect(row.deliveryChannel?.id).toBe("home.topic-a");
    await h.command("off", "queue-mode", "off");
    expect(pending(h)?.id).toBe(row.id);
    expect(h.store.get(h.record.id)?.acpSessionId).toBe("same-acp");
    await runBatch(h);
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1]).toContain(row.prompt);
    expect(pending(h)).toBeNull();
    expect(h.maxConcurrent()).toBe(1);
    if (platform === "google-chat") {
      const final = h.posted.filter(p => p.text?.includes("SYNTHETIC_FINAL")).at(-1);
      expect(final?.channel.id).toBe("home.topic-a");
      expect(h.output.getThreadLiveState).not.toHaveBeenCalled();
    }
  });

  it("appends to an idle batch while its claim is waiting, then admits it only once", async () => {
    const h = await fixture(platform), preparing = deferred(), release = deferred();
    h.output.editPanel.mockImplementation(async (_ref: unknown, panel: any) => {
      if (panel.title === "▶️ Running") { preparing.resolve(); await release.promise; }
    });
    try {
      await h.command("q1", "queue", "first"); await preparing.promise;
      await h.command("q2", "queue", "second");
      expect(pending(h)?.prompt).toBe("first\n\n---\n\nsecond");
    } finally { release.resolve(); }
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    await h.watcher.tick();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("first\n\n---\n\nsecond");
  });

  it("explicit interrupt clears a pending batch and cancels once in either mode", async () => {
    const h = await fixture(platform);
    await h.command("mode", "queue-mode", "on");
    await h.message("a", "ACTIVE"); await h.began.promise;
    await h.command("q", "queue", "DO_NOT_RUN");
    await h.command("i", "interrupt", "EXPLICIT_REPLACEMENT");
    await h.command("i", "interrupt", "EXPLICIT_REPLACEMENT");
    await wait(() => expect(h.prompts).toHaveLength(2));
    expect(h.router.abortTurn).toHaveBeenCalledOnce();
    expect(pending(h)).toBeNull();
    expect(h.prompts[1]).toContain("EXPLICIT_REPLACEMENT");
    expect(h.prompts.join("\n")).not.toContain("DO_NOT_RUN");
    expect(h.maxConcurrent()).toBe(1);
  });

  it("interrupt wins against an idle batch preparing to drain", async () => {
    const h = await fixture(platform), preparing = deferred(), release = deferred();
    h.output.editPanel.mockImplementation(async (_ref: unknown, panel: any) => {
      if (panel.title === "▶️ Running") { preparing.resolve(); await release.promise; }
    });
    try {
      await h.command("q", "queue", "DO_NOT_RUN"); await preparing.promise;
      await h.command("i", "interrupt", "ONLY_REPLACEMENT");
      await wait(() => expect(h.prompts).toHaveLength(1));
    } finally { release.resolve(); }
    await (h.host as any).settleTrackedContinuations();
    await h.watcher.tick();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("ONLY_REPLACEMENT");
    expect(pending(h)).toBeNull();
  });

  it("retains an offline interrupt replacement and runs it after bridge readiness", async () => {
    const h = await fixture(platform);
    h.setReady(false); h.manager.start();
    await h.command("i", "interrupt", "OFFLINE_REPLACEMENT");
    await wait(() => expect(pending(h)?.prompt).toBe("OFFLINE_REPLACEMENT"));
    expect(h.prompts).toHaveLength(0);
    h.setReady(true);
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    await h.watcher.tick();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("OFFLINE_REPLACEMENT");
  });

  it("keeps a later queue command when offline interrupt admission pauses before parking", async () => {
    const h = await fixture(platform), editingCancellation = deferred(), releaseEdit = deferred();
    h.setReady(false);
    h.manager.start();
    await h.command("q1", "queue", "DISCARDED_BATCH");
    h.output.editPanel.mockImplementation(async (_ref: unknown, panel: { title: string }) => {
      if (panel.title === "🚫 Cancelled") {
        editingCancellation.resolve();
        await releaseEdit.promise;
      }
    });
    const interrupt = h.command("i", "interrupt", "OFFLINE_REPLACEMENT");
    try {
      await editingCancellation.promise;
      const later = h.command("q2", "queue", "AFTER_INTERRUPT");
      await new Promise<void>(resolve => setImmediate(resolve));
      releaseEdit.resolve();
      await Promise.all([interrupt, later]);
      await wait(() => expect(pending(h)?.prompt).toBe("OFFLINE_REPLACEMENT\n\n---\n\nAFTER_INTERRUPT"));
    } finally { releaseEdit.resolve(); }
    h.setReady(true);
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    await h.watcher.tick();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("OFFLINE_REPLACEMENT\n\n---\n\nAFTER_INTERRUPT");
    expect(h.prompts[0]).not.toContain("DISCARDED_BATCH");
  });

  it("admits a later queue command while the interrupt replacement is running", async () => {
    const h = await fixture(platform);
    await h.command("i", "interrupt", "REPLACEMENT_ACTIVE");
    await h.began.promise;
    await h.command("q1", "queue", "AFTER_INTERRUPT");
    expect(h.prompts).toHaveLength(1);
    expect(pending(h)?.prompt).toBe("AFTER_INTERRUPT");
    await runBatch(h);
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1]).toContain("AFTER_INTERRUPT");
  });

  it("retains two attachments with the same filename as distinct files", async () => {
    const h = await fixture(platform);
    await h.command("mode", "queue-mode", "on");
    await h.message("a", "ACTIVE"); await h.began.promise;
    const file = (text: string) => [{ filename: "same.txt", contentType: "text/plain", size: text.length,
      url: `data:text/plain;base64,${Buffer.from(text).toString("base64")}` }];
    await h.message("b", "one", "topic-a", file("first"));
    await h.message("c", "two", "topic-b", file("second"));
    expect(pending(h)?.attachments).toHaveLength(2);
    await runBatch(h);
    expect(h.hub.writeAttachment).toHaveBeenCalledTimes(2);
    const calls = h.hub.writeAttachment.mock.calls as unknown[][];
    expect(calls[0]![2]).not.toBe(calls[1]![2]);
    expect(calls.map(c => c[3])).toEqual([Buffer.from("first"), Buffer.from("second")]);
  });

  it("keeps explicitly configured legacy inbox behavior when no session override exists", async () => {
    const h = await fixture(platform, true);
    await h.message("a", "ACTIVE"); await h.began.promise;
    await h.message("b", "COOPERATIVE_NOTE");
    await h.message("b", "COOPERATIVE_NOTE");
    expect(h.router.abortTurn).not.toHaveBeenCalled();
    expect(pending(h)).toBeNull();
    const drained = h.host.drainInbox(h.record);
    expect(drained).toHaveLength(1);
    expect(drained[0]!.body).toContain("COOPERATIVE_NOTE");
    await h.message("b", "COOPERATIVE_NOTE");
    expect(h.host.drainInbox(h.record)).toHaveLength(0);
  });

  it("rehydrates an offline batch after restart and keeps the session preference", async () => {
    let h = await fixture(platform);
    h.setReady(false);
    await h.command("mode", "queue-mode", "on");
    await h.command("q1", "queue", "BEFORE_RESTART");
    await h.command("q2", "queue", "SECOND_CONTRIBUTION");
    const dir = h.dir; await h.close(true);
    h = await fixture(platform, false, { directory: dir });
    expect(h.host.messagesWhileBusy(h.channel)).toBe("queue");
    h.manager.start(); await h.manager.drain();
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    await h.watcher.tick();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("BEFORE_RESTART\n\n---\n\nSECOND_CONTRIBUTION");
  });

  it("recovers a durable interrupt admitted before cancellation was applied, once", async () => {
    const h = await fixture(platform);
    h.store.admitUserInterrupt({ messageId: "durable-interrupt", platform, channelRef: h.channel.id,
      sessionRecordId: h.record.id, authorId: "42", text: "RECOVERED_REPLACEMENT", createdUtc: new Date().toISOString() });
    await (h.host as any).startRecoveredInbound(h.store.getInbound("durable-interrupt"));
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("RECOVERED_REPLACEMENT");
    expect(h.store.getInbound("durable-interrupt")?.interruptApplied).toBe(true);
    await h.host.submitUserMessage({ messageId: "durable-interrupt", channel: h.channel,
      authorId: "42", authorIsBot: false, text: "RECOVERED_REPLACEMENT", userMessageAction: "interrupt" });
    expect(h.prompts).toHaveLength(1);
  });

  it("puts a post-claim append in the next batch without overwriting the claimed prompt", async () => {
    const h = await fixture(platform);
    await h.command("q1", "queue", "CLAIMED_FIRST");
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    await h.command("q2", "queue", "NEXT_BATCH");
    expect(pending(h)?.prompt).toBe("NEXT_BATCH");
    await h.watcher.tick();
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    await h.watcher.tick();
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[0]).toContain("CLAIMED_FIRST");
    expect(h.prompts[0]).not.toContain("NEXT_BATCH");
    expect(h.prompts[1]).toContain("NEXT_BATCH");
  });

  it("cancels a claimed but not started user batch without cancelling independent scheduled work", async () => {
    const h = await fixture(platform);
    await h.command("q", "queue", "CLAIMED_DO_NOT_RUN");
    await wait(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    const wake = { id: "independent-wake", target: h.channel.id, targetPlatform: platform, kind: "wake",
      session: "live", prompt: "INDEPENDENT", createdUtc: new Date().toISOString() } as const;
    h.store.admitTriggeredDispatch(wake, () => {});
    await h.command("i", "interrupt", "ONLY_REPLACEMENT");
    await wait(() => expect(h.prompts).toHaveLength(1));
    expect(h.store.turnAttempts.get(wake.id)?.state).toBe("pending");
    expect(h.prompts[0]).toContain("ONLY_REPLACEMENT");
    expect(h.store.turnAttempts.list("cancelled").filter(a => a.spec.kind === "parked")).toHaveLength(1);
  });
});

it("keeps existing legacy Google Chat topic bindings independent", async () => {
  const h = await fixture("google-chat", false, { legacyTopics: true }); h.setReady(false);
  await h.command("a", "queue", "TOPIC_A", "topic-a");
  await h.command("b", "queue", "TOPIC_B", "topic-b");
  expect(h.store.getParkedByChannel("google-chat", "home.topic-a")?.prompt).toBe("TOPIC_A");
  expect(h.store.getParkedByChannel("google-chat", "home.topic-b")?.prompt).toBe("TOPIC_B");
});

it("shows the native Chat queue-mode picker and applies its selection without touching ACP or queued text", async () => {
  const h = await fixture("google-chat"); h.setReady(false);
  await h.command("q", "queue", "KEEP_PENDING");
  await h.command("show", "queue-mode", "");
  const card = h.api.request.mock.calls.map(c => c[1].data).find(data => data?.cardsV2?.[0]?.cardId === "queue-mode");
  expect(JSON.stringify(card)).toContain("Current: interrupt");
  const buttons = card.cardsV2[0].card.sections[0].widgets[1].buttonList.buttons;
  const button = buttons.find((b: any) => b.text === "Enable Queue");
  const click = { type: "CARD_CLICKED", eventTime: new Date().toISOString(), space: { name: "spaces/home", spaceType: "SPACE" },
    user: { name: "users/42", displayName: "Tester" }, message: { name: "spaces/home/messages/mode-card" },
    action: { actionMethodName: button.onClick.action.function, parameters: button.onClick.action.parameters },
    common: { invokedFunction: button.onClick.action.function } };
  await h.input.receiveEvent(click, undefined, "mode-click"); await h.input.receiveEvent(click, undefined, "mode-click");
  expect(h.host.messagesWhileBusy(h.channel)).toBe("queue");
  expect(pending(h)?.prompt).toBe("KEEP_PENDING");
  expect(h.router.getOrStartRuntime).not.toHaveBeenCalled();
  expect(h.router.abortTurn).not.toHaveBeenCalled();
  expect(h.store.get(h.record.id)?.acpSessionId).toBe("same-acp");
});
