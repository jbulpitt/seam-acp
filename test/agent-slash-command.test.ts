import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { executionIdentity } from "../packages/core/src/core/dispatch/execution-identity.js";
import { savedSessionHost, SAVED_SESSION } from "./helpers/saved-session-recovery.js";
import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

const agentFixture = fileURLToPath(new URL("./fixtures/commands-agent.mjs", import.meta.url));
let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

type Host = Awaited<ReturnType<typeof savedSessionHost>>;

async function host() {
  const h = await savedSessionHost({ ...executables, agentFixture, promptGate: true });
  await h.releasePrompt();
  return h;
}

function thread(h: Host, router = h.makeRouter()) {
  const orch = h.makeOrchestrator(router, {
    sendPanel: async (channel: unknown) => ({ channel, id: "fixture-card" }),
  });
  const channel = { platform: "discord", id: h.record.channelRef };
  const prompts = async () => (await h.requests().catch(() => []))
    .filter(row => row.method === "session/prompt").map(row => row.params.prompt);
  /** Runs `start` and returns what the agent received for that one turn. */
  const turn = async (start: () => unknown) => {
    const before = (await prompts()).length;
    await start();
    await vi.waitFor(async () => {
      expect(await prompts()).toHaveLength(before + 1);
      expect(orch.isChannelBusy(channel)).toBe(false);
    }, { timeout: 10_000 });
    return (await prompts()).at(-1) as Array<{ type: string; text: string }>;
  };
  let sent = 0;
  const send = (text: string, extra: Record<string, unknown> = {}) => turn(() => orch.submitUserMessage({
    channel, messageId: `typed-${++sent}-${randomUUID()}`, authorId: "fixture-user", authorIsBot: false, text, ...extra }));
  return { orch, channel, turn, send };
}

/** Sends typed messages one turn at a time. */
const typist = (h: Host, router = h.makeRouter()) => thread(h, router).send;

const withPreamble = (text: string) => [{ type: "text", text: expect.toSatisfy((sent: string) =>
  sent.startsWith("<seam-harness>") && sent.endsWith(`</seam-harness>\n\n${text}`)) }];

describe("an agent's own slash command (#1382)", () => {
  it("goes to the agent alone, and everything else keeps the preamble", async () => {
    const h = await host();
    try {
      const send = typist(h);
      expect(await send("/review the parser")).toEqual([{ type: "text", text: "/review the parser" }]);
      expect(await send("/review")).toEqual([{ type: "text", text: "/review" }]);
      for (const text of ["/etc/hosts looks wrong", "/reviewer", "please /review", "what changed?"]) {
        expect(await send(text), text).toEqual(withPreamble(text));
      }
      // Waiting messages run together carry their authors and are not one command.
      const batch = "/review\n\nalso check the tests";
      expect(await send(batch, { authors: [{ id: "fixture-user", name: "Fixture" }] })).toEqual(withPreamble(batch));
    } finally { await h.close(); }
  }, 40_000);

  it("stays text for a restricted participant and an unknown author", async () => {
    const h = await host();
    try {
      const { orch, channel, turn, send } = thread(h);
      Object.assign((orch as any).config, {
        SEAM_PARTICIPANT_USER_IDS: new Set(["student", "both"]), SEAM_CONFIG_ADMIN_USER_IDS: new Set(["both"]) });
      expect(await send("/review", { authorId: "student" })).toEqual(withPreamble("/review"));
      expect(await send("/review", { authorId: "unknown" })).toEqual(withPreamble("/review"));
      // Admin wins over participant, as everywhere else.
      expect(await send("/review", { authorId: "both" })).toEqual([{ type: "text", text: "/review" }]);
      // A message replayed from its saved admission is judged by the author saved with it.
      for (const [authorId, expected] of [["unknown", withPreamble("/review")], ["student", withPreamble("/review")],
        ["fixture-user", [{ type: "text", text: "/review" }]]] as const) {
        const messageId = `replayed-${authorId}`;
        h.store.admitInbound({ messageId, platform: channel.platform, channelRef: channel.id, parentRef: null,
          sessionRecordId: h.record.id, authorId, text: "/review", attachments: [],
          createdUtc: new Date().toISOString() });
        expect(await turn(() => (orch as any).startRecoveredInbound(h.store.getInbound(messageId))), authorId)
          .toEqual(expected);
      }
    } finally { await h.close(); }
  }, 40_000);

  it("is only a typed message: a preset's opening turn keeps the preamble", async () => {
    const h = await host();
    try {
      const { orch, channel, turn } = thread(h);
      expect(await turn(() => (orch as any).startPresetOpeningTurn(channel, h.record,
        { instructions: "/review" }, "fixture-user"))).toEqual(withPreamble("/review"));
    } finally { await h.close(); }
  }, 40_000);

  it("is still known when a restarted controller adopts the running session", async () => {
    const h = await host();
    try {
      const previous = h.makeRouter();
      await typist(h, previous)("warm up");
      // Unacknowledged output replays on adoption; wait for the ack so the list cannot come from that.
      await vi.waitFor(() => expect(h.commands.some(frame => frame.action === "ackOutput")).toBe(true),
        { timeout: 5_000 });
      await previous.disposeAll();
      expect(JSON.parse(h.store.get(h.record.id)!.configJson!).advertisedCommands)
        .toEqual({ sessionId: SAVED_SESSION, names: ["review"] });
      expect(await typist(h)("/review")).toEqual([{ type: "text", text: "/review" }]);
      // Adopted, not reloaded: the agent did not send its list again.
      expect((await h.requests()).filter(row => row.method === "session/load")).toHaveLength(1);
    } finally { await h.close(); }
  }, 40_000);

  it("is not a configuration change", () => {
    const base = { agentId: "codex", location: "fixture", session: "live", cwd: "/repo", model: "default" };
    expect(executionIdentity({ ...base, config: { model: "default",
      advertisedCommands: { sessionId: SAVED_SESSION, names: ["review"] } } }))
      .toBe(executionIdentity({ ...base, config: { model: "default" } }));
  });
});
