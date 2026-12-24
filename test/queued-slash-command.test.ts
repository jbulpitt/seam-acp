import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { pino } from "pino";
import { createRuntimeDispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import { deferred, userQueueFixture } from "./helpers/user-message-queue.js";
import { savedSessionHost } from "./helpers/saved-session-recovery.js";
import { simulateRetiredOwnerProcess } from "./restart-process-fixture.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

type Fixture = Awaited<ReturnType<typeof userQueueFixture>>;
const fixtures: Fixture[] = [];
afterEach(async () => { for (const h of fixtures.splice(0).reverse()) await h.close(); vi.restoreAllMocks(); });

/** A thread in queue mode whose session advertised `/review`. */
async function fixture(platform: string,
  options: { config?: Record<string, unknown>; listedFor?: string; directory?: string } = {}) {
  const h = await userQueueFixture(platform, false, { config: options.config, directory: options.directory }); fixtures.push(h);
  const record = h.store.get(h.record.id)!;
  h.store.upsert({ ...record, configJson: h.store.writeConfig({ ...h.store.readConfig(record),
    advertisedCommands: { sessionId: options.listedFor ?? "same-acp", names: ["review"] } }) });
  Object.assign(h.runtime, { advertisesCommand: (text: string) => /^\/review(\s|$)/.test(text) });
  h.installComponents();
  await h.command("mode", "queue-mode", "on");
  return h;
}
/** Each turn's prompt: the words alone, or `+ words` behind a preamble. */
const turns = (h: Fixture) => h.prompts.map(p => p.startsWith("<seam-harness>")
  ? `+ ${p.slice(p.indexOf("</seam-harness>\n\n") + "</seam-harness>\n\n".length)}` : p);
const joined = (...parts: string[]) => `+ ${parts.join("\n\n---\n\n")}`;
/** Runs what is waiting until the agent has had `count` turns and nothing is left. */
async function settle(h: Fixture, count: number) {
  await vi.waitFor(async () => {
    await h.watcher.tick(); await h.watcher.drain();
    expect(h.prompts).toHaveLength(count);
    expect(h.store.turnAttempts.list("pending")).toEqual([]);
    expect(h.store.getParkedByChannel(h.channel.platform, h.channel.id)).toBeNull();
    expect(h.host.isChannelBusy(h.channel)).toBe(false);
  }, { timeout: 5000, interval: 20 });
}
async function busy(h: Fixture) {
  await h.message("first", "FIRST ACTIVE");
  await h.began.promise;
}
/** A report-back waiting behind the running turn. */
const report = (h: Fixture) => h.store.turnAttempts.admit({ id: "job", target: h.channel.id,
  targetPlatform: h.channel.platform, session: "live", kind: "report_back", correlationId: "c", stream: false,
  prompt: "REPORT", createdUtc: new Date(0).toISOString() });
const card = (h: Fixture) => h.batchCard().panel.title as string;

describe.each(["discord", "google-chat"])("%s: a queued slash command (#1389)", platform => {
  it("takes its own turn in its place when the thread was busy", async () => {
    const h = await fixture(platform);
    await busy(h);
    report(h);
    for (const [id, text] of [["a", "one"], ["b", "two"], ["c", "/review the parser"], ["d", "/review"],
      ["e", "three"]] as const) await h.message(id, text);
    h.active.resolve();
    await settle(h, 6);
    expect(turns(h).slice(1, 5)).toEqual([joined("one", "two"), "/review the parser", "/review", joined("three")]);
    // The waiting report still goes after every waiting message.
    expect(turns(h)[5]).toContain("REPORT");
  }, 20_000);

  it("goes alone from /seam queue, busy or idle", async () => {
    const h = await fixture(platform);
    await h.command("q1", "queue", "/review");
    await settle(h, 1);
    await busy(h);
    await h.command("q2", "queue", "one");
    await h.command("q3", "queue", "/review");
    h.active.resolve();
    await settle(h, 4);
    expect(turns(h)).toEqual(["/review", expect.stringContaining("FIRST ACTIVE"), joined("one"), "/review"]);
  }, 20_000);

  it("moves to the front in order when Interrupt releases the card", async () => {
    const h = await fixture(platform);
    await busy(h);
    for (const [id, text] of [["a", "one"], ["b", "/review"], ["c", "three"]] as const) await h.message(id, text);
    await h.moved();
    await h.click(h.batchCard(), "Interrupt");
    await settle(h, 4);
    expect(turns(h).slice(1)).toEqual([joined("one"), "/review", joined("three")]);
    expect(h.router.abortTurn).toHaveBeenCalledOnce();
  }, 20_000);

  it("goes alone when Interrupt releases nothing but the command", async () => {
    const h = await fixture(platform);
    await busy(h);
    await h.message("a", "/review");
    await h.click(h.batchCard(), "Interrupt");
    await settle(h, 2);
    expect(turns(h)[1]).toBe("/review");
  }, 20_000);
});

describe("a queued slash command (#1389)", () => {
  const items = ["one", "/review", "three"];
  it.each([
    ["the list belongs to another session", { listedFor: "an-earlier-session" }],
    ["its author is a restricted participant", { config: {
      SEAM_PARTICIPANT_USER_IDS: new Set(["42"]), SEAM_CONFIG_ADMIN_USER_IDS: new Set() } }],
  ] as const)("stays in the combined turn when %s", async (_why, options) => {
    const h = await fixture("discord", options);
    await busy(h);
    for (const [i, text] of items.entries()) await h.message(`m${i}`, text);
    h.active.resolve();
    await settle(h, 2);
    expect(turns(h)[1]).toBe(joined(...items));
  }, 20_000);

  it("stays in the combined turn when it is not advertised or has a file", async () => {
    const h = await fixture("discord");
    await busy(h);
    await h.message("a", "/etc/hosts looks wrong");
    await h.message("b", "/review", "topic-a", [{ filename: "a.txt", contentType: "text/plain", size: 1,
      platform: "discord", url: "data:text/plain;base64,YQ==" } as never]);
    h.active.resolve();
    await settle(h, 2);
    expect(turns(h)[1]).toContain(joined("/etc/hosts looks wrong", "/review"));
    expect(turns(h)[1]).toContain("a.txt");
  }, 20_000);

  it("keeps each message's file with its own turn", async () => {
    const h = await fixture("discord");
    await busy(h);
    const file = (filename: string) => [{ filename, contentType: "text/plain", size: 1, platform: "discord",
      url: "data:text/plain;base64,YQ==" } as never];
    await h.message("a", "one", "topic-a", file("before.txt"));
    await h.message("b", "/review");
    await h.message("c", "three", "topic-a", file("after.txt"));
    h.active.resolve();
    await settle(h, 4);
    const [, before, command, after] = turns(h);
    expect(command).toBe("/review");
    expect([before!.includes("before.txt"), before!.includes("after.txt")]).toEqual([true, false]);
    expect([after!.includes("before.txt"), after!.includes("after.txt")]).toEqual([false, true]);
  }, 20_000);

  it("leaves the later messages on the card, where Cancel still drops them", async () => {
    const h = await fixture("discord");
    await busy(h);
    for (const [id, text] of [["a", "one"], ["b", "/review"]] as const) await h.message(id, text);
    await h.moved();
    const hold = deferred(), held = deferred();
    const prompt = h.runtime.prompt.getMockImplementation()!;
    h.runtime.prompt.mockImplementation(async text => {
      if (text.endsWith("one")) { held.resolve(); await hold.promise; }
      return prompt(text);
    });
    h.active.resolve();
    await vi.waitFor(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    const running = h.watcher.tick();
    await held.promise;
    await vi.waitFor(() => expect(card(h)).toMatch(/^⏳ /));
    expect(h.batchCard().batch.prompt).toBe("/review");
    await h.click(h.batchCard(), "Cancel");
    hold.resolve();
    await running;
    await settle(h, 2);
  }, 20_000);

  const STARTING = "The earlier message is just starting. This one runs next.";
  const ACCEPTED = "Interrupt accepted — your waiting message goes next.";
  /** Holds the next turn while its agent is starting. */
  function holdStart(h: Fixture) {
    const start = deferred(), starting = deferred();
    h.router.getOrStartRuntime.mockImplementationOnce(async () => { starting.resolve(); await start.promise; return h.runtime; });
    return { start, starting };
  }
  it.each([
    ["before the watcher picks it up", false, "42"],
    ["while its agent is starting", true, "42"],
    ["by someone else, while its agent is starting", true, "43"],
  ])("keeps the released message when Interrupt is pressed %s", async (_when, picked, presser) => {
    const h = await fixture("discord");
    await busy(h);
    await h.message("a", "one");
    await h.message("b", "/review"); await h.moved();
    const { start, starting } = holdStart(h);
    h.active.resolve();
    await vi.waitFor(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    const running = picked ? h.watcher.tick() : undefined;
    if (picked) await starting.promise;
    expect(await h.click(await redrawn(h), "Interrupt", presser)).toEqual([STARTING]);
    expect(h.batchCard().batch.prompt).toBe("/review");
    start.resolve();
    await running;
    await settle(h, 3);
    expect(turns(h).slice(1)).toEqual([joined("one"), "/review"]);
  }, 20_000);

  it("keeps the released message when Interrupt is pressed on a newer card", async () => {
    const h = await fixture("discord");
    await busy(h);
    await h.message("a", "one");
    const { start } = holdStart(h);
    h.active.resolve();
    await vi.waitFor(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    await h.message("b", "two");
    expect(await h.click(h.batchCard(), "Interrupt", "43")).toEqual([STARTING]);
    start.resolve();
    await settle(h, 3);
    expect(turns(h).slice(1)).toEqual([joined("one"), joined("two")]);
  }, 20_000);

  /** The card is redrawn after the press is acknowledged; wait for the buttons of what is left. */
  async function redrawn(h: Fixture) {
    await vi.waitFor(() => expect(JSON.stringify(h.batchCard().panel.actions)).toContain(h.batchCard().batch.id));
    return h.batchCard();
  }
  /** Holds the turn whose prompt ends with `words`, after its prompt has been sent. */
  function holdPrompt(h: Fixture, words: string) {
    const hold = deferred(), held = deferred();
    const prompt = h.runtime.prompt.getMockImplementation()!;
    h.runtime.prompt.mockImplementation(async text => {
      if (text.endsWith(words)) { held.resolve(); await hold.promise; }
      return prompt(text);
    });
    return { hold, held };
  }

  type Window = (h: Fixture) => Promise<{ release: ReturnType<typeof deferred>; reached: ReturnType<typeof deferred> }>;
  /** The two places a button-released message waits before its prompt is sent. */
  const windows: Array<[string, Window]> = [
    // Nothing is recorded for its turn yet.
    ["the interrupted turn is still ending", async h => {
      const release = deferred(), reached = deferred();
      const prompt = h.runtime.prompt.getMockImplementation()!;
      h.runtime.prompt.mockImplementation(async text => {
        const result = await prompt(text);
        if (text.endsWith("ACTIVE")) { reached.resolve(); await release.promise; }
        return result;
      });
      await busy(h);
      return { release, reached };
    }],
    ["its agent is starting", async h => {
      await busy(h);
      const { start, starting } = holdStart(h);
      return { release: start, reached: starting };
    }],
  ];

  it.each(windows)("keeps the released message when Interrupt is pressed twice while %s", async (_when, holdAt) => {
    const h = await fixture("discord");
    const { release, reached } = await holdAt(h);
    await h.message("a", "one");
    await h.message("b", "/review"); await h.moved();
    expect(await h.click(h.batchCard(), "Interrupt")).toEqual([ACCEPTED]);
    await reached.promise;
    expect(await h.click(await redrawn(h), "Interrupt")).toEqual([STARTING]);
    expect(h.batchCard().batch.prompt).toBe("/review");
    release.resolve();
    await settle(h, 3);
    expect(turns(h).slice(1)).toEqual([joined("one"), "/review"]);
  }, 20_000);

  it.each(windows)("keeps a button-released message when a newer card is pressed while %s", async (_when, holdAt) => {
    const h = await fixture("discord");
    const { release, reached } = await holdAt(h);
    await h.message("a", "one");
    await h.click(h.batchCard(), "Interrupt");
    await reached.promise;
    await h.message("b", "two");
    expect(await h.click(h.batchCard(), "Interrupt", "43")).toEqual([STARTING]);
    release.resolve();
    await settle(h, 3);
    expect(turns(h).slice(1)).toEqual([joined("one"), joined("two")]);
  }, 20_000);

  it("interrupts again once the button-released message has started", async () => {
    const h = await fixture("discord");
    await busy(h);
    await h.message("a", "one");
    await h.message("b", "/review"); await h.moved();
    const { hold, held } = holdPrompt(h, "one");
    await h.click(h.batchCard(), "Interrupt");
    await held.promise;
    expect(await h.click(await redrawn(h), "Interrupt")).toEqual([ACCEPTED]);
    hold.resolve();
    await settle(h, 3);
    expect(turns(h).slice(1)).toEqual([joined("one"), "/review"]);
  }, 20_000);

  it.each([
    // A start Seam does not retry; other errors get a bounded backoff first.
    ["its agent did not start", (h: Fixture) =>
      h.router.getOrStartRuntime.mockRejectedValueOnce(new Error("cwd does not exist"))],
    ["it failed before it was claimed", (h: Fixture) => vi.spyOn(h.store.turnAttempts, "registerOwner")
      .mockImplementationOnce(() => { throw new Error("no claim"); })],
  ])("interrupts again after a button-released message failed because %s", async (_why, fail) => {
    const h = await fixture("discord");
    await busy(h);
    await h.message("a", "one");
    fail(h);
    await h.click(h.batchCard(), "Interrupt");
    await vi.waitFor(() => expect(h.host.isChannelBusy(h.channel)).toBe(false));
    const { hold, held } = holdPrompt(h, "later");
    await h.command("q1", "queue", "later");
    await vi.waitFor(() => expect(h.store.turnAttempts.list("pending")).toHaveLength(1));
    const running = h.watcher.tick();
    await held.promise;
    await h.message("b", "two"); await h.moved();
    expect(await h.click(h.batchCard(), "Interrupt")).toEqual([ACCEPTED]);
    hold.resolve();
    await running;
    await settle(h, 3);
    expect(turns(h).slice(1)).toEqual([joined("later"), joined("two")]);
  }, 20_000);

  it("is not sent again when its cut-off turn resumes", async () => {
    simulateRetiredOwnerProcess();
    const before = await fixture("discord");
    await before.command("q1", "queue", "/review ACTIVE");
    const running = before.watcher.tick();
    await before.began.promise;
    expect(before.prompts).toEqual(["/review ACTIVE"]);
    before.host.suspendForRestart();
    await before.close(true);
    await running;

    vi.restoreAllMocks();
    const after = await fixture("discord", { directory: before.dir });
    await settle(after, 1);
    expect(after.prompts[0]).not.toContain("/review");
  }, 20_000);

  it.each([
    ["may use commands", new Set<string>(), ["/review"]],
    // The presser can only narrow what the writer may do.
    ["is a restricted participant", new Set(["43"]), [expect.stringContaining("/review")]],
  ])("is released by someone else who %s", async (_who, participants, expected) => {
    const h = await fixture("discord", { config: { SEAM_PARTICIPANT_USER_IDS: participants } });
    await busy(h);
    await h.message("a", "/review");
    await h.click(h.batchCard(), "Interrupt", "43");
    await settle(h, 2);
    expect([h.prompts[1]]).toEqual(expected);
    expect(h.prompts[1]!.startsWith("<seam-harness>")).toBe(participants.size > 0);
  }, 20_000);
});

describe("a queued slash command on a real session (#1389)", () => {
  const agentFixture = fileURLToPath(new URL("./fixtures/commands-agent.mjs", import.meta.url));
  let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
  beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
  afterAll(async () => { await executables?.close(); });

  it("reaches the agent alone through the dispatch queue", async () => {
    const h = await savedSessionHost({ ...executables, agentFixture, promptGate: true });
    await h.releasePrompt();
    const orch = h.makeOrchestrator(h.makeRouter(), {
      sendPanel: async (channel: unknown) => ({ channel, id: "fixture-card" }) });
    const watcher = createRuntimeDispatchWatcher({ runtime: orch, attempts: h.store.turnAttempts, dataDir: h.root,
      logger: pino({ level: "silent" }), pollMs: 1_000_000 });
    orch.setDispatchWatcher(watcher);
    try {
      await watcher.start();
      const channel = { platform: "discord", id: h.record.channelRef };
      const prompts = async () => (await h.requests().catch(() => []))
        .filter(row => row.method === "session/prompt").map(row => row.params.prompt);
      const send = async (count: number, messageId: string, text: string, extra: object = {}) => {
        await orch.submitUserMessage({ channel, messageId, authorId: "fixture-user", authorIsBot: false, text, ...extra });
        await vi.waitFor(async () => {
          await watcher.tick(); await watcher.drain();
          expect(await prompts()).toHaveLength(count);
          expect(orch.isChannelBusy(channel)).toBe(false);
        }, { timeout: 10_000 });
      };
      // The first turn loads the session, which is when the agent advertises its commands.
      await send(1, "typed-1", "hello");
      await send(2, "queue_1", "/review", { userMessageAction: "queue" });
      await send(3, "queue_2", "/etc/hosts looks wrong", { userMessageAction: "queue" });
      const [, command, ordinary] = await prompts();
      expect(command).toEqual([{ type: "text", text: "/review" }]);
      expect(ordinary[0].text).toMatch(/^<seam-harness>[\s\S]*<\/seam-harness>\n\n\/etc\/hosts looks wrong$/);
    } finally {
      watcher.stop(); await watcher.drain();
      await h.close();
    }
  }, 60_000);
});
