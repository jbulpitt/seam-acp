import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pino } from "pino";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import type { DurableDeliveryPayload } from "../packages/core/src/core/dispatch/attempt-store.js";
import type { DispatchSpec } from "../packages/core/src/core/dispatch/types.js";
import { discordRenderer } from "../packages/core/src/platforms/discord/renderer.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";
import { discordHistory, type Posted } from "./helpers/discord-history.js";
import { fixtureModelCatalog } from "./model-catalog-fixture.js";
import { visualConfig } from "./plugin-card-visuals-fixture.js";

const channel = { platform: "discord", id: "thread" };
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

/** A completed turn whose delivery began an hour ago and was never acknowledged. */
async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seam-delivery-lookup-"));
  const store = new SessionStore(path.join(dir, "seam.db"));
  cleanups.push(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const history = discordHistory();
  const startedMs = Date.now() - 3_600_000;
  const lines: string[] = [];
  const ref = (posted: Posted) => ({ channel, id: history.post(channel.id, posted) });
  const adapter = {
    sendMessage: vi.fn(async (_channel: unknown, text: string) => ref({ content: text })),
    sendFile: vi.fn(async (_channel: unknown, file: { filename: string; data: Buffer; caption?: string }) =>
      ref({ content: file.caption, files: [{ name: file.filename, size: file.data.length }] })),
    sendPanel: vi.fn(async (_channel: unknown, panel: { title?: string; description?: string }) => ref({ embed: panel })),
    appendFile: vi.fn(async (message: { id: string }, file: { filename: string; data: Buffer }) => {
      const found = history.messages.find(row => row.id === message.id)!;
      if (![...found.attachments.values()].some(a => a.name === file.filename))
        found.attachments.set(file.filename, { name: file.filename, size: file.data.length });
    }),
    findMessageByNonce: vi.fn(history.find),
  };
  const orch = new Orchestrator({
    logger: pino({ level: "info" }, { write: (line: string) => { lines.push(line); } }) as never,
    modelCatalog: fixtureModelCatalog([]), store, router: { setElicitationHandlers: () => {} } as never, adapter: adapter as never,
    renderer: discordRenderer as never, config: { ...visualConfig, DATA_DIR: dir, REPOS_ROOT: dir, ATTACH_ROOTS: [],
      REPO_EMOJIS: new Map(), channelPresets: new Map(), threadPresets: new Map() } as never });
  await orch.loadPlugins();
  const attempts = store.turnAttempts;
  const spec = { id: "turn", target: channel.id, session: "live", prompt: "write",
    createdUtc: new Date(startedMs).toISOString() } as DispatchSpec;
  attempts.admit(spec);
  const attempt = attempts.claim(spec, "identity", "boot");
  attempts.bind(attempt, "acp");
  attempts.startPrompt(attempt);
  const complete = () => attempts.complete(attempt, { id: spec.id, target: channel.id, status: "completed",
    output: "written", finishedUtc: new Date().toISOString() });
  return {
    history, adapter, attempts, attempt, lines, dir,
    /** A message that reached Discord `afterMs` after delivery began. */
    arrived: (posted: Posted, afterMs = 200) => history.post(channel.id, { createdTimestamp: startedMs + afterMs, ...posted }),
    record(payload: DurableDeliveryPayload) {
      complete();
      attempts.prepareDelivery(spec.id, channel.id, payload, new Date(startedMs).toISOString());
    },
    stream(texts: string[], delivered = 0) {
      for (const [index, text] of texts.entries()) attempts.prepareStreamDelivery(attempt, channel.id, text, index);
      for (let index = 0; index < delivered; index++) attempts.acknowledgeStreamDelivery(attempt, index);
      complete();
      (store as never as { db: { prepare(sql: string): { run(...values: unknown[]): void } } }).db
        .prepare("UPDATE turn_attempts SET delivery_started_utc=? WHERE id=?").run(new Date(startedMs).toISOString(), spec.id);
    },
    speech() {
      attempts.recordReplyAudio(attempt, { requestKey: "clip", acpSessionId: "acp", state: "prepared",
        file: { filename: "speech-1.ogg", mimeType: "audio/ogg", dataBase64: Buffer.from("OggS").toString("base64") } });
    },
    recover: () => (orch as never as { recoverRecordedDelivery(a: unknown, c: unknown): Promise<string> })
      .recoverRecordedDelivery(attempts.get(spec.id), channel),
    sends: () => adapter.sendMessage.mock.calls.length + adapter.sendFile.mock.calls.length + adapter.sendPanel.mock.calls.length,
    files: () => history.messages.map(row => [...row.attachments.values()].map(a => a.name)),
  };
}

const bytes = (text: string) => Buffer.from(text).length;
const longCode = "const line = 1;\n".repeat(200).trimEnd();
const card = { color: 1, title: "⏰ Nightly", description: "All quiet.\n", fields: [] };
const report = { dataBase64: Buffer.from("# report").toString("base64"), filename: "scheduled-nightly.md", mimeType: "text/markdown" };

const delivered: Array<[string, DurableDeliveryPayload, Posted]> = [
  ["text Discord trimmed", { kind: "message", text: "\n\nHello there\n" }, { content: "Hello there" }],
  ["an inline code block", { kind: "message", text: "```ts\nconst a = 1;\n```" }, { content: "```ts\nconst a = 1;\n```" }],
  ["a long block uploaded as a snippet", { kind: "message", text: `\`\`\`ts\n${longCode}\n\`\`\`` },
    { files: [{ name: "snippet-3.ts", size: bytes(longCode) }] }],
  ["a file a fence attached", { kind: "message", text: "```seam-attach\n/work/my notes.txt\n```" },
    { files: [{ name: "my notes.txt", size: 9 }] }],
  ["a result file", { kind: "file", file: report }, { files: [{ name: report.filename, size: bytes("# report") }] }],
  ["a scheduled card", { kind: "panel", panel: card }, { embed: { title: card.title, description: "All quiet." } }],
];

describe("#1458 recovering a Discord delivery when history has no nonce", () => {
  it.each(delivered)("does not post %s again", async (_name, payload, posted) => {
    const f = await fixture();
    f.record(payload);
    f.arrived(posted);

    expect(await f.recover()).toBe("delivered");

    expect(f.sends()).toBe(0);
  });

  it.each(delivered.filter(([name]) => name !== "a file a fence attached"))(
    "still sends %s that never arrived", async (_name, payload) => {
      const f = await fixture();
      f.record(payload);

      expect(await f.recover()).toBe("delivered");

      expect(f.sends()).toBe(1);
    });

  it("sends a reply that only matches the previous turn's", async () => {
    const f = await fixture();
    f.record({ kind: "message", text: "Done." });
    f.arrived({ content: "Done." }, -10_000);

    await f.recover();

    expect(f.sends()).toBe(1);
  });

  it.each([
    { arrived: 0, acknowledged: 0, sends: 2 },
    { arrived: 1, acknowledged: 0, sends: 1 },
    { arrived: 1, acknowledged: 1, sends: 1 },
    { arrived: 2, acknowledged: 0, sends: 0 },
    { arrived: 2, acknowledged: 1, sends: 0 },
  ])("counts one message for one of two identical lines ($arrived arrived, $acknowledged acknowledged)",
    async ({ arrived, acknowledged, sends }) => {
      const f = await fixture();
      f.stream(["Done.", "Done."], acknowledged);
      for (let index = 0; index < arrived; index++) f.arrived({ content: "Done." }, 200 + index);

      expect(await f.recover()).toBe("delivered");

      expect(f.sends()).toBe(sends);
      expect(f.history.messages).toHaveLength(2);
    });

  it("sends both of two identical code blocks that never arrived", async () => {
    const f = await fixture();
    f.stream(["```sh\nmake\n```", "```sh\nmake\n```"]);

    await f.recover();

    expect(f.history.messages).toHaveLength(2);
  });

  it("logs how each part was settled, without its text", async () => {
    const f = await fixture();
    f.stream(["private first line", "private second line"]);
    f.arrived({ content: "private first line" });

    await f.recover();

    expect(f.lines.map(line => JSON.parse(line)).filter(line => line.msg === "recorded delivery part looked up")
      .map(({ id, part, outcome, matched }) => ({ id, part, outcome, matched }))).toEqual([
      { id: "turn", part: 0, outcome: "found", matched: "content" },
      { id: "turn", part: 1, outcome: "sent", matched: undefined },
    ]);
    expect(f.lines.join("")).not.toContain("private");
  });

  it("adds prepared speech to the reply that had arrived", async () => {
    const f = await fixture();
    f.speech();
    f.record({ kind: "message", text: "Written lesson" });
    f.arrived({ content: "Written lesson" });

    expect(await f.recover()).toBe("delivered");

    expect(f.sends()).toBe(0);
    expect(f.files()).toEqual([["speech-1.ogg"]]);
  });

  it("does not post a speech-only reply again", async () => {
    const f = await fixture();
    f.speech();
    f.record({ kind: "file", file: { filename: "speech-1.ogg", mimeType: "audio/ogg",
      dataBase64: Buffer.from("OggS").toString("base64"), speech: true } });
    f.arrived({ files: [{ name: "speech-1.ogg", size: 4 }] });

    expect(await f.recover()).toBe("delivered");

    expect(f.sends()).toBe(0);
  });

  it("does not post speech again after it went out beside a code-only reply", async () => {
    const f = await fixture();
    f.speech();
    f.record({ kind: "message", text: "```sh\nmake\n```" });
    f.arrived({ content: "```sh\nmake\n```" });
    f.arrived({ files: [{ name: "speech-1.ogg", size: 4 }] }, 400);

    expect(await f.recover()).toBe("delivered");

    expect(f.sends()).toBe(0);
  });
});

describe("#1458 matching a message by what was posted", () => {
  const since = 0;
  const at = (createdTimestamp: number, posted: Posted) => ({ ...posted, createdTimestamp });

  it("takes the oldest match, or the newest when asked, and skips claimed ones", async () => {
    const history = discordHistory();
    const first = history.post(channel.id, at(10_000, { content: "Done." }));
    const second = history.post(channel.id, at(11_000, { content: "Done." }));
    const sent = { startedMs: 10_000, text: "Done." };

    expect(await history.find(channel, "n", since, sent)).toMatchObject({ message: { id: first }, by: "content" });
    expect(await history.find(channel, "n", since, { ...sent, newest: true })).toMatchObject({ message: { id: second } });
    expect(await history.find(channel, "n", since, { ...sent, claimed: new Set([first]) }))
      .toMatchObject({ message: { id: second } });
  });

  it("leaves other authors, other deliveries' nonces and older messages alone", async () => {
    const history = discordHistory();
    history.post(channel.id, at(10_000, { content: "Done.", author: "someone" }));
    history.post(channel.id, at(10_000, { content: "Done.", nonce: "another" }));
    history.post(channel.id, at(7_000, { content: "Done." }));

    expect(await history.find(channel, "n", since, { startedMs: 10_000, text: "Done." })).toEqual({ status: "absent" });
    expect(await history.find(channel, "another", since)).toMatchObject({ status: "found" });
  });

  it("needs a file's size to agree as well as its name", async () => {
    const history = discordHistory();
    history.post(channel.id, at(10_000, { files: [{ name: "out.md", size: 3 }] }));

    expect(await history.find(channel, "n", since, { startedMs: 10_000, file: { name: "out.md", size: 4 } }))
      .toEqual({ status: "absent" });
  });
});

describe("#1461 names and emoji Discord stores differently", () => {
  const report = (name: string): DurableDeliveryPayload => ({ kind: "file",
    file: { filename: name, mimeType: "text/plain", dataBase64: Buffer.from("four").toString("base64") } });
  // What Discord kept of an upload named "report résumé 1.txt".
  const renamed = { name: "report_resume_1.txt", size: 4, title: "report résumé 1" };

  it("does not post a file with an accented name again", async () => {
    const f = await fixture();
    f.record(report("report résumé 1.txt"));
    f.arrived({ files: [renamed] });

    expect(await f.recover()).toBe("delivered");

    expect(f.sends()).toBe(0);
  });

  it("does not post an attach fence's accented file again", async () => {
    const f = await fixture();
    f.stream(["```seam-attach\nout/report résumé 1.txt\n```"]);
    f.arrived({ files: [renamed] });

    expect(await f.recover()).toBe("delivered");

    expect(f.sends()).toBe(0);
  });

  it.each([
    ["another accent", "report résumè 1.txt", renamed],
    ["another extension", "report résumé 1.md", renamed],
    ["another size", "report résumé 1.txt", { ...renamed, size: 5 }],
  ])("still sends a file with %s", async (_label, name, stored) => {
    const f = await fixture();
    f.record(report(name));
    f.arrived({ files: [stored] });

    await f.recover();

    expect(f.sends()).toBe(1);
  });

  // What Discord kept of an upload named "report 報告 1.txt": no title is the case without one.
  const stripped = (title?: string) => ({ name: "report_1.txt", size: 4, ...(title ? { title } : {}) });

  it.each([
    ["its own title", "report 報告 1.txt", stripped("report 報告 1")],
    ["no title", "report 報告 1.txt", stripped()],
    // Not observed: what Discord names an upload with nothing Latin in it.
    ["a title, and only the extension left", "報告.txt", { name: ".txt", size: 4, title: "報告" }],
  ])("does not post a stripped name with %s again", async (_label, name, stored) => {
    const f = await fixture();
    f.record(report(name));
    f.arrived({ files: [stored] });

    expect(await f.recover()).toBe("delivered");

    expect(f.sends()).toBe(0);
  });

  // Not observed: a title Discord composed or trimmed.
  it.each([
    ["a decomposed name", "report résumé 1.txt".normalize("NFD"), renamed],
    ["a space before the extension", "report .txt", { name: "report_.txt", size: 4, title: "report" }],
  ])("does not post %s again when the title is tidied", async (_label, name, stored) => {
    const f = await fixture();
    f.record(report(name));
    f.arrived({ files: [stored] });

    expect(await f.recover()).toBe("delivered");

    expect(f.sends()).toBe(0);
  });

  it("sends a file whose name differs only in characters Discord drops", async () => {
    const f = await fixture();
    f.record(report("report 報告 1.txt"));
    f.arrived({ files: [stripped("report 計画 1")] });

    await f.recover();

    expect(f.sends()).toBe(1);
  });

  it("sends an attach fence's file after its look-alike, though a fence has no size", async () => {
    const f = await fixture();
    fs.mkdirSync(path.join(f.dir, "out"));
    fs.writeFileSync(path.join(f.dir, "out", "report 報告 1.txt"), "four");
    f.stream(["```seam-attach\nout/report 報告 1.txt\n```"]);
    f.arrived({ files: [stripped("report 計画 1")] });

    expect(await f.recover()).toBe("delivered");

    expect(f.adapter.sendFile).toHaveBeenCalledOnce();
  });

  it.each([
    ["an unusable one", "Done <:nosuch:100000000000000000>", "Done :nosuch:"],
    ["an animated one", "Done <a:nosuch:100000000000000000>", "Done :nosuch:"],
    ["one of each", "(a.b) <:ours:1> <:nosuch:2>?", "(a.b) <:ours:1> :nosuch:?"],
  ])("does not post a reply with %s again", async (_label, text, stored) => {
    const f = await fixture();
    f.record({ kind: "message", text });
    f.arrived({ content: stored });

    expect(await f.recover()).toBe("delivered");

    expect(f.sends()).toBe(0);
  });

  it.each([
    ["another name", "Done <:nosuch:1>", "Done :other:"],
    ["another id", "Done <:nosuch:1>", "Done <:nosuch:2>"],
    ["other punctuation", "(a.b) <:nosuch:1>", "(aXb) :nosuch:"],
    ["a name where the reply had an id written out", "Done :nosuch:", "Done <:nosuch:1>"],
  ])("still sends a reply when the message has %s", async (_label, text, stored) => {
    const f = await fixture();
    f.record({ kind: "message", text });
    f.arrived({ content: stored });

    await f.recover();

    expect(f.sends()).toBe(1);
  });

  it("does not take an earlier emoji line for a later line naming it", async () => {
    const f = await fixture();
    f.stream(["<:nosuch:1>", ":nosuch:"], 1);
    f.arrived({ content: ":nosuch:" });

    await f.recover();

    expect(f.sends()).toBe(1);
  });
});

describe("#1461 a code block too long for a regular expression", () => {
  // Over the 32,767 characters a pattern may have; it goes out as a file, so nothing caps it.
  const body = Array(2_300).fill("const line = 1;").join("\n");
  const block = `\`\`\`ts\n${body}\n\`\`\``;
  const snippet = { name: "snippet-1.ts", size: Buffer.byteLength(body) };

  it("sends only the last line when the rest had arrived", async () => {
    const f = await fixture();
    f.stream(["Intro.", block, "That is it."]);
    f.arrived({ content: "Intro." });
    f.arrived({ files: [snippet] }, 400);

    expect(await f.recover()).toBe("delivered");

    expect(f.sends()).toBe(1);
    expect(f.history.messages.at(-1)!.content).toBe("That is it.");
  });

  it("completes delivery when everything had arrived", async () => {
    const f = await fixture();
    f.stream(["Intro.", block, "That is it."]);
    f.arrived({ content: "Intro." });
    f.arrived({ files: [snippet] }, 400);
    f.arrived({ content: "That is it." }, 600);

    expect(await f.recover()).toBe("delivered");

    expect(f.sends()).toBe(0);
  });

  it("sends a code-only reply that never arrived, past a later message of Seam's", async () => {
    const f = await fixture();
    f.record({ kind: "message", text: block });
    f.arrived({ content: "Something said later." });

    expect(await f.recover()).toBe("delivered");

    expect(f.files()).toEqual([[], ["snippet-1.ts"]]);
  });
});
