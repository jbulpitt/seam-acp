/**
 * #631 — a turn interrupted by a host restart continues by itself.
 *
 * Real sessiond, slot holder, adapter-child and SupervisedSlots, with a fake
 * ACP agent. The "restart" kills every process the way a shutdown does, then
 * starts a new sessiond against the same resume directory.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_REMOTE_RUNG1_POLICY } from "../packages/core/src/core/remote-spawn.js";
import { SessiondClient } from "../packages/bridge/src/sessiond-client.js";
import { SessiondServer, readSessiondProcessIdentity } from "../packages/bridge/src/sessiond-server.js";
import { SupervisedSlots, type SupervisedBridgeFrame } from "../packages/bridge/src/supervised-slots.js";

import { prepareSessionExecutables } from "./helpers/saved-session-executables.js";

let executables: Awaited<ReturnType<typeof prepareSessionExecutables>>;
beforeAll(async () => { executables = await prepareSessionExecutables(); }, 20_000);
afterAll(async () => { await executables?.close(); });

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAgent = path.join(here, "fixtures/fake-acp-agent.mjs");
const roots: string[] = [];
const servers: SessiondServer[] = [];
const clients: SessiondClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const server of servers.splice(0)) await server.close({ terminateChildren: true });
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function until<T>(read: () => T | undefined | Promise<T | undefined>, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const line = (message: Record<string, unknown>) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;

async function host(root: string, modeId?: string, options: { legacy?: boolean; loadGate?: string; env?: NodeJS.ProcessEnv } = {}) {
  const bin = path.join(root, "bin");
  if (modeId) {
    await fs.mkdir(bin, { recursive: true });
    if (!existsSync(path.join(bin, "codex-acp"))) await fs.symlink(fakeAgent, path.join(bin, "codex-acp"));
  }
  const socketPath = path.join(root, "control.sock");
  const server = new SessiondServer({ socketPath, statePath: path.join(root, "slots.json"), resumeDir: path.join(root, "resume"), holderPath: executables.holderPath });
  servers.push(server);
  await server.start();
  const client = await SessiondClient.connect(socketPath);
  clients.push(client);
  const frames: Array<SupervisedBridgeFrame & { slot: number }> = [];
  const slots = new SupervisedSlots({
    client,
    copilotCmd: fakeAgent,
    localCwd: root,
    adapterChildPath: options.legacy ? executables.legacyAdapterChildPath : executables.adapterChildPath,
    environment: {
      HOME: root,
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      FAKE_AGENT_PIDS: path.join(root, "agent.pids"),
      ...(modeId ? { FAKE_AGENT_REQUIRE_MODE: modeId } : {}),
      ...(options.loadGate ? { FAKE_AGENT_LOAD_GATE: options.loadGate } : {}),
      ...options.env,
    },
    onStderr: () => undefined,
    onFrame: (frame) => frames.push(frame),
  });
  return { server, client, slots, frames };
}

describe("large prompts reach the agent", () => {
  it("delivers a 20 MB prompt (several full-size photos) through sessiond, the holder and adapter-child", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "seam-big-"));
    roots.push(root);
    await fs.chmod(root, 0o700);
    const one = await host(root);
    one.slots.configure(6, { agentId: "copilot", cwd: root });
    await one.slots.writeInput(6, line({ id: 1, method: "initialize", params: { protocolVersion: 1 } }));
    await one.slots.writeInput(6, line({ id: 2, method: "session/new", params: { cwd: root, mcpServers: [] } }));
    await until(() => one.frames.find((f) => f.data?.includes("\"sessionId\":\"s1\"")), "session/new");
    const image = { type: "image", mimeType: "image/jpeg", data: Buffer.alloc(15 * 1024 * 1024, 5).toString("base64") };
    const prompt = line({ id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [image, { type: "text", text: "long job" }] } });
    expect(prompt.length).toBeGreaterThan(20 * 1024 * 1024);
    const delivered = await one.slots.writeInput(6, prompt);
    expect(one.slots.undeliverableReason(6)).toBeUndefined();
    expect(delivered).toBe(true);
    await until(() => one.frames.find((f) => f.data?.includes("working on it")), "the agent to answer the large prompt", 60_000);
  }, 90_000);
});

describe("#777 the retained adapter child decides reconciliation", () => {
  it("reconciles the same owner's cached terminal result without another prompt", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "seam-terminal-owner-"));
    roots.push(root);
    const one = await host(root);
    one.slots.configure(9, { agentId: "copilot", cwd: root, rung1Recovery: DEFAULT_REMOTE_RUNG1_POLICY });
    await one.slots.writeInput(9, line({ id: 1, method: "initialize", params: { protocolVersion: 1 } }));
    await one.slots.writeInput(9, line({ id: 2, method: "session/new", params: { cwd: root, mcpServers: [] } }));
    await until(() => one.frames.find(f => f.data?.includes('"sessionId":"s1"')), "session/new");
    await one.slots.armRecovery(9, { submissionId: "terminal", acpSessionId: "s1", continuation: "continue" });
    await one.slots.writeInput(9, line({ id: 3, method: "session/prompt", params: {
      sessionId: "s1", prompt: [{ type: "text", text: "continue" }],
    } }));
    const terminal = await until(() => one.frames.find(f => f.type === "recovery_result"), "terminal result");
    const before = (await one.client.listSlots()).health.find(row => row.slot === 9)!;
    one.frames.length = 0;
    expect(await one.slots.reconcileRecovery(9, { submissionId: "terminal", acpSessionId: "s1" }))
      .toEqual({ state: "owned" });
    const reconciled = await until(() => one.frames.find(f => f.type === "recovery_result"), "cached terminal result");
    expect(reconciled.recoveryResult).toEqual(terminal.recoveryResult);
    expect((await one.client.listSlots()).health.find(row => row.slot === 9)).toMatchObject({ alive: true, pid: before.pid });
    expect((await fs.readFile(path.join(root, "agent.pids"), "utf8")).trim().split("\n")).toHaveLength(1);
  }, 30_000);

  it.each([
    { legacy: false, unrelatedInput: false },
    { legacy: true, unrelatedInput: false },
    { legacy: true, unrelatedInput: true },
  ])("settles a never-submitted arm after bridge rebind: %j", async ({ legacy, unrelatedInput }) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "seam-777-owner-"));
    roots.push(root);
    const first = await host(root, undefined, { legacy });
    first.slots.configure(8, { agentId: "copilot", cwd: root, rung1Recovery: DEFAULT_REMOTE_RUNG1_POLICY });
    await first.slots.writeInput(8, line({ id: 1, method: "initialize", params: { protocolVersion: 1 } }));
    await first.slots.writeInput(8, line({ id: 2, method: "session/new", params: { cwd: root, mcpServers: [] } }));
    await until(() => first.frames.find(f => f.data?.includes('"sessionId":"s1"')), "session/new");
    const snapshot = await first.slots.armRecovery(8, { submissionId: "never-submitted", acpSessionId: "s1", continuation: "continue" });
    if (unrelatedInput) await first.slots.writeInput(8, line({ id: 3, method: "session/get_config", params: { sessionId: "s1" } }));
    expect(snapshot.reconcileSupported).toBe(legacy ? undefined : true);
    const before = (await first.client.listSlots()).health.find(row => row.slot === 8)!;
    expect(before.resumePending).toBe(false);
    first.client.close();
    const client = await SessiondClient.connect(path.join(root, "control.sock"));
    clients.push(client);
    const frames: SupervisedBridgeFrame[] = [];
    const rebound = new SupervisedSlots({ client, copilotCmd: fakeAgent, localCwd: root,
      onFrame: frame => frames.push(frame), onStderr: () => undefined });
    await rebound.rebind();
    const replay = await rebound.replay(8, 0);
    replay.activate();
    const result = await rebound.reconcileRecovery(8, { submissionId: "never-submitted", acpSessionId: "s1" });
    if (legacy) expect(result).toMatchObject({ state: "missing", cause: expect.stringContaining("never received") });
    else {
      expect(result).toEqual({ state: "owned" });
      const terminal = await until(() => frames.find(frame => frame.recoveryResult), "owner failure result");
      expect(terminal.recoveryResult).toMatchObject({ status: "failed", stopReason: "prompt_not_received",
        error: expect.stringContaining("never received") });
    }
    const after = (await client.listSlots()).health.find(row => row.slot === 8)!;
    expect(after).toMatchObject({ pid: before.pid, alive: true, attached: true });
    expect(frames.some(frame => frame.type === "exit")).toBe(false);
    expect(frames.some(frame => frame.data?.includes("working on it"))).toBe(false);
  }, 45_000);

  it.each([false, true])("leaves executing work owned; legacy=%s", async legacy => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "seam-777-running-"));
    roots.push(root);
    const one = await host(root, undefined, { legacy });
    one.slots.configure(8, { agentId: "copilot", cwd: root, rung1Recovery: DEFAULT_REMOTE_RUNG1_POLICY });
    await one.slots.writeInput(8, line({ id: 1, method: "initialize", params: { protocolVersion: 1 } }));
    await one.slots.writeInput(8, line({ id: 2, method: "session/new", params: { cwd: root, mcpServers: [] } }));
    await until(() => one.frames.find(f => f.data?.includes('"sessionId":"s1"')), "session/new");
    await one.slots.armRecovery(8, { submissionId: "running", acpSessionId: "s1", continuation: "continue" });
    await one.slots.writeInput(8, line({ id: 7, method: "session/prompt", params: {
      sessionId: "s1", prompt: [{ type: "text", text: "long job" }],
    } }));
    await until(() => one.frames.find(f => f.data?.includes("working on it")), "prompt acceptance");
    const before = (await one.client.listSlots()).health.find(row => row.slot === 8)!;
    expect(before.resumePending).toBe(true);
    expect(await one.slots.reconcileRecovery(8, { submissionId: "running", acpSessionId: "s1" })).toEqual({ state: "owned" });
    expect((await one.client.listSlots()).health.find(row => row.slot === 8)?.pid).toBe(before.pid);
    expect(one.frames.some(frame => frame.recoveryResult)).toBe(false);
  }, 45_000);
});

describe("#631 host restart mid-turn", () => {
  it("does not continue a turn cancelled while the session reloads", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "seam-cancel-"));
    roots.push(root);
    await fs.chmod(root, 0o700);
    const requests = path.join(root, "requests.jsonl");
    const loadGate = path.join(root, "load.ready");
    const first = await host(root, undefined, { loadGate, env: { FAKE_AGENT_REQUESTS: requests } });
    first.slots.configure(5, { agentId: "copilot", cwd: root, rung1Recovery: DEFAULT_REMOTE_RUNG1_POLICY });
    await first.slots.writeInput(5, line({ id: 1, method: "initialize", params: { protocolVersion: 1 } }));
    await first.slots.writeInput(5, line({ id: 2, method: "session/new", params: { cwd: root, mcpServers: [] } }));
    await until(() => first.frames.find((f) => f.data?.includes("\"sessionId\":\"s1\"")), "session/new");
    await first.slots.armRecovery(5, { submissionId: "sub-5", acpSessionId: "s1", continuation: "continue" });
    await first.slots.writeInput(5, line({ id: 7, method: "session/prompt",
      params: { sessionId: "s1", prompt: [{ type: "text", text: "long job" }] } }));
    await until(() => first.frames.find((f) => f.data?.includes("working on it")), "the turn to start");
    await until(() => existsSync(path.join(root, "resume", "5.json")) ? true : undefined, "the resume record");

    await first.server.close();
    servers.splice(servers.indexOf(first.server), 1);
    first.client.close();
    const state = JSON.parse(await fs.readFile(path.join(root, "slots.json"), "utf8")) as { slots: Array<{ identity: { pid: number; pgid: number } }> };
    for (const slot of state.slots) try { process.kill(-slot.identity.pgid, "SIGKILL"); } catch { /* gone */ }
    const agentPids = (await fs.readFile(path.join(root, "agent.pids"), "utf8")).trim().split("\n").map(Number);
    for (const pid of agentPids) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    await until(() => [...state.slots.map(slot => slot.identity.pid), ...agentPids]
      .every(pid => !readSessiondProcessIdentity(pid)) ? true : undefined, "shutdown to finish");
    await fs.writeFile(requests, "");
    const sent = async () => (await fs.readFile(requests, "utf8")).split("\n").filter(Boolean)
      .map((text) => JSON.parse(text) as { method: string; params: { prompt?: Array<{ text: string }> } });

    const second = await host(root);
    await second.slots.rebind();
    const replay = await second.slots.replay(5, 0);
    replay.activate();
    const seen = () => [...replay.result.frames, ...second.frames];
    await until(async () => (await sent()).find((r) => r.method === "session/load"), "the session to start loading");
    await second.slots.writeInput(5, line({ method: "session/cancel", params: { sessionId: "s1" } }));
    const result = await until(() => seen().find((f) => f.type === "recovery_result"), "the cancelled result");
    expect(result.recoveryResult).toMatchObject({ submissionId: "sub-5", errorKind: "cancelled" });
    await until(() => seen().find((f) => f.data?.includes('"id":7') && f.data.includes('"cancelled"')), "the prompt's answer");

    // The next prompt arrives before the load finishes, and waits for it.
    await second.slots.armRecovery(5, { submissionId: "sub-6", acpSessionId: "s1", continuation: "continue" });
    await second.slots.writeInput(5, line({ id: 8, method: "session/prompt",
      params: { sessionId: "s1", prompt: [{ type: "text", text: "next: continue" }] } }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await sent()).map((r) => r.method)).not.toContain("session/prompt");
    await fs.writeFile(loadGate, "ready");
    const next = await until(() => seen().find((f) => f.recoveryResult?.submissionId === "sub-6"), "the next turn");
    expect(next.recoveryResult).toMatchObject({ status: "completed", text: "resumed ok" });
    expect((await sent()).filter((r) => r.method === "session/prompt").map((r) => r.params.prompt![0]!.text))
      .toEqual(["next: continue"]);
  }, 60_000);

  it("restores the session's _meta and config options before continuing", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "seam-settings-"));
    roots.push(root);
    await fs.chmod(root, 0o700);
    const requests = path.join(root, "requests.jsonl");
    const reject = path.join(root, "reject-option");
    // sessiond relaunches with this host's environment, so both go in now.
    const env = { FAKE_AGENT_REQUESTS: requests, FAKE_AGENT_REJECT_CONFIG: reject };
    const first = await host(root, undefined, { env });
    const meta = { claudeCode: { options: { effort: "low" } } };
    first.slots.configure(5, { agentId: "copilot", cwd: root, rung1Recovery: DEFAULT_REMOTE_RUNG1_POLICY });
    await first.slots.writeInput(5, line({ id: 1, method: "initialize", params: { protocolVersion: 1 } }));
    await first.slots.writeInput(5, line({ id: 2, method: "session/new", params: { cwd: root, mcpServers: [], _meta: meta } }));
    await until(() => first.frames.find((f) => f.data?.includes("\"sessionId\":\"s1\"")), "session/new");
    const sets: Array<[string, string]> = [["model", "a"], ["reasoning_effort", "low"], ["fast-mode", "on"], ["model", "b"]];
    for (const [index, [configId, value]] of sets.entries()) {
      await first.slots.writeInput(5, line({ id: 10 + index, method: "session/set_config_option",
        params: { sessionId: "s1", configId, value } }));
      await until(() => first.frames.find((f) => f.data?.includes(`"id":${10 + index},"result"`)), "the option acknowledgement");
    }
    await first.slots.armRecovery(5, { submissionId: "sub-5", acpSessionId: "s1", continuation: "continue" });
    await first.slots.writeInput(5, line({ id: 7, method: "session/prompt",
      params: { sessionId: "s1", prompt: [{ type: "text", text: "long job" }] } }));
    await until(() => first.frames.find((f) => f.data?.includes("working on it")), "the turn to start");
    await until(() => existsSync(path.join(root, "resume", "5.json")) ? true : undefined, "the resume record");

    await first.server.close();
    servers.splice(servers.indexOf(first.server), 1);
    first.client.close();
    const state = JSON.parse(await fs.readFile(path.join(root, "slots.json"), "utf8")) as { slots: Array<{ identity: { pid: number; pgid: number } }> };
    for (const slot of state.slots) try { process.kill(-slot.identity.pgid, "SIGKILL"); } catch { /* gone */ }
    const agentPids = (await fs.readFile(path.join(root, "agent.pids"), "utf8")).trim().split("\n").map(Number);
    for (const pid of agentPids) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    await until(() => [...state.slots.map(slot => slot.identity.pid), ...agentPids]
      .every(pid => !readSessiondProcessIdentity(pid)) ? true : undefined, "shutdown to finish");
    await fs.writeFile(requests, "");
    await fs.writeFile(reject, "fast-mode");

    const second = await host(root);
    await second.slots.rebind();
    const replay = await second.slots.replay(5, 0);
    replay.activate();
    const result = await until(() => [...replay.result.frames, ...second.frames]
      .find((f) => f.type === "recovery_result"), "the recovery result");
    expect(result.recoveryResult).toMatchObject({ status: "completed" });
    const sent = (await fs.readFile(requests, "utf8")).trim().split("\n")
      .map((text) => JSON.parse(text) as { method: string; params: Record<string, unknown> });
    expect(sent.map(({ method, params }) => params.configId ? `${params.configId}=${params.value}` : method))
      .toEqual(["initialize", "session/load", "reasoning_effort=low", "fast-mode=on", "model=b", "session/prompt"]);
    expect(sent[1]!.params._meta).toEqual(meta);
    expect(existsSync(`${reject}.hit`)).toBe(true);
  }, 60_000);

  // A record written by the release before has no hash of the prompt.
  it.each([false, true])("keeps only the interrupted turn's text from a long replay; older record=%s", async older => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "seam-history-"));
    roots.push(root);
    await fs.chmod(root, 0o700);
    const history = path.join(root, "history.json");
    const first = await host(root, undefined, { env: { FAKE_AGENT_HISTORY: history } });
    first.slots.configure(5, { agentId: "copilot", cwd: root, rung1Recovery: DEFAULT_REMOTE_RUNG1_POLICY });
    await first.slots.writeInput(5, line({ id: 1, method: "initialize", params: { protocolVersion: 1 } }));
    await first.slots.writeInput(5, line({ id: 2, method: "session/new", params: { cwd: root, mcpServers: [] } }));
    await until(() => first.frames.find((f) => f.data?.includes("\"sessionId\":\"s1\"")), "session/new");
    await first.slots.armRecovery(5, { submissionId: "sub-5", acpSessionId: "s1", continuation: "continue" });
    await first.slots.writeInput(5, line({ id: 7, method: "session/prompt",
      params: { sessionId: "s1", prompt: [{ type: "text", text: "long job" }] } }));
    await until(() => first.frames.find((f) => f.data?.includes("working on it")), "the turn to start");
    await until(() => existsSync(path.join(root, "resume", "5.json")) ? true : undefined, "the resume record");

    await first.server.close();
    servers.splice(servers.indexOf(first.server), 1);
    first.client.close();
    const state = JSON.parse(await fs.readFile(path.join(root, "slots.json"), "utf8")) as { slots: Array<{ identity: { pid: number; pgid: number } }> };
    for (const slot of state.slots) try { process.kill(-slot.identity.pgid, "SIGKILL"); } catch { /* gone */ }
    const agentPids = (await fs.readFile(path.join(root, "agent.pids"), "utf8")).trim().split("\n").map(Number);
    for (const pid of agentPids) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    await until(() => [...state.slots.map(slot => slot.identity.pid), ...agentPids]
      .every(pid => !readSessiondProcessIdentity(pid)) ? true : undefined, "shutdown to finish");
    const chunk = (sessionUpdate: string, text: string) => ({ sessionUpdate, content: { type: "text", text } });
    await fs.writeFile(history, JSON.stringify([
      chunk("user_message_chunk", "an earlier prompt"),
      chunk("agent_message_chunk", "x".repeat(3 * 1024 * 1024)),
      chunk("user_message_chunk", "long job"),
      chunk("agent_message_chunk", "half done"),
      { sessionUpdate: "tool_call", toolCallId: "t1", title: "Fixture tool" },
      // A provider retry and Claude's interrupt marker; only the prompt's hash sees past them.
      ...(older ? [] : [
        chunk("user_message_chunk", "continue"),
        chunk("agent_message_chunk", "after the retry. "),
        chunk("user_message_chunk", "[Request interrupted by user for tool use]"),
      ]),
    ]));
    const record = path.join(root, "resume", "5.json");
    const saved = JSON.parse(await fs.readFile(record, "utf8"));
    const bootstrap = JSON.parse(Buffer.from(saved.initialStdinBase64, "base64").toString());
    expect(bootstrap.resume.recovery.promptHash).toEqual(expect.any(String));
    if (older) {
      delete bootstrap.resume.recovery.promptHash;
      saved.initialStdinBase64 = Buffer.from(`${JSON.stringify(bootstrap)}\n`).toString("base64");
      await fs.writeFile(record, JSON.stringify(saved));
    }

    const second = await host(root);
    await second.slots.rebind();
    const replay = await second.slots.replay(5, 0);
    replay.activate();
    const seen = () => [...replay.result.frames, ...second.frames];
    const result = await until(() => seen().find((f) => f.type === "recovery_result"), "the recovery result");
    expect(result.recoveryResult).toMatchObject({ status: "completed",
      text: `half done\n\n${older ? "" : "after the retry. "}resumed ok` });
    expect(seen().some((f) => f.data?.includes("an earlier prompt"))).toBe(false);
  }, 60_000);

  it("does not call a resumed turn unsent when the new agent dies while loading", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "seam-1419r-"));
    roots.push(root);
    await fs.chmod(root, 0o700);
    const loadGate = path.join(root, "load.ready");
    const first = await host(root, undefined, { loadGate });
    first.slots.configure(5, { agentId: "copilot", cwd: root, rung1Recovery: DEFAULT_REMOTE_RUNG1_POLICY });
    await first.slots.writeInput(5, line({ id: 1, method: "initialize", params: { protocolVersion: 1 } }));
    await first.slots.writeInput(5, line({ id: 2, method: "session/new", params: { cwd: root, mcpServers: [] } }));
    await until(() => first.frames.find((f) => f.data?.includes("\"sessionId\":\"s1\"")), "session/new");
    await first.slots.armRecovery(5, { submissionId: "sub-5", acpSessionId: "s1", continuation: "continue" });
    await first.slots.writeInput(5, line({ id: 7, method: "session/prompt",
      params: { sessionId: "s1", prompt: [{ type: "text", text: "long job" }] } }));
    await until(() => first.frames.find((f) => f.data?.includes("working on it")), "the turn to start");
    await until(() => existsSync(path.join(root, "resume", "5.json")) ? true : undefined, "the resume record");

    // Host shutdown: sessiond stops, then every remaining process is killed.
    await first.server.close();
    servers.splice(servers.indexOf(first.server), 1);
    first.client.close();
    const state = JSON.parse(await fs.readFile(path.join(root, "slots.json"), "utf8")) as { slots: Array<{ identity: { pid: number; pgid: number } }> };
    for (const slot of state.slots) try { process.kill(-slot.identity.pgid, "SIGKILL"); } catch { /* gone */ }
    const pids = async () => (await fs.readFile(path.join(root, "agent.pids"), "utf8")).trim().split("\n").map(Number);
    const before = await pids();
    for (const pid of before) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    await until(() => [...state.slots.map(slot => slot.identity.pid), ...before]
      .every(pid => !readSessiondProcessIdentity(pid)) ? true : undefined, "shutdown to finish");

    const second = await host(root, undefined, { loadGate });
    await second.slots.rebind();
    const replay = await second.slots.replay(5, 0);
    replay.activate();
    const resumed = await until(async () => (await pids())[before.length], "the resumed agent");
    process.kill(resumed, "SIGKILL");
    const result = await until(() => [...replay.result.frames, ...second.frames]
      .find((f) => f.type === "recovery_result"), "the recovery result");
    expect(result.recoveryResult).toMatchObject({ status: "failed", errorKind: "connection_closed" });
    expect(result.recoveryResult?.stopReason).toBeUndefined();
  }, 60_000);

  it.each([
    { modeId: undefined, legacy: false },
    { modeId: "agent-full-access", legacy: false },
    { modeId: undefined, legacy: true },
  ])("reloads and continues under the original id: %j", async ({ modeId, legacy }) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "seam-631r-"));
    roots.push(root);
    await fs.chmod(root, 0o700);
    const loadGate = path.join(root, "load.ready");
    const first = await host(root, modeId, { legacy, loadGate });
    first.slots.configure(5, { agentId: modeId ? "codex" : "copilot", cwd: root, rung1Recovery: DEFAULT_REMOTE_RUNG1_POLICY });
    await first.slots.writeInput(5, line({ id: 1, method: "initialize", params: { protocolVersion: 1 } }));
    await first.slots.writeInput(5, line({ id: 2, method: "session/new", params: { cwd: root, mcpServers: [] } }));
    await until(() => first.frames.find((f) => f.data?.includes("\"sessionId\":\"s1\"")), "session/new");
    if (modeId) {
      await first.slots.writeInput(5, line({ id: 3, method: "session/set_mode", params: { sessionId: "s1", modeId } }));
      await until(() => first.frames.find(f => f.data?.includes('"id":3') && f.data.includes('"result"')), "the mode acknowledgement");
    }
    await first.slots.armRecovery(5, { submissionId: "sub-5", acpSessionId: "s1", continuation: "continue" });
    await first.slots.writeInput(5, line({ id: 7, method: "session/prompt",
      params: { sessionId: "s1", prompt: [{ type: "text", text: "long job" }] } }));
    await until(() => first.frames.find((f) => f.data?.includes("working on it")), "the turn to start");
    const record = path.join(root, "resume", "5.json");
    await until(() => existsSync(record) ? true : undefined, "the resume record");
    const saved = JSON.parse(await fs.readFile(record, "utf8"));
    expect(JSON.parse(Buffer.from(saved.initialStdinBase64, "base64").toString()).resume.modeId).toBe(modeId);

    // Host shutdown: sessiond stops, then every remaining process is killed.
    await first.server.close();
    servers.splice(servers.indexOf(first.server), 1);
    first.client.close();
    const state = JSON.parse(await fs.readFile(path.join(root, "slots.json"), "utf8")) as { slots: Array<{ identity: { pid: number; pgid: number } }> };
    for (const slot of state.slots) try { process.kill(-slot.identity.pgid, "SIGKILL"); } catch { /* gone */ }
    const agentPids = (await fs.readFile(path.join(root, "agent.pids"), "utf8")).trim().split("\n").map(Number);
    for (const pid of agentPids) {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
    // A new host cannot still observe processes from the previous boot.
    await until(() => [...state.slots.map(slot => slot.identity.pid), ...agentPids]
      .every(pid => !readSessiondProcessIdentity(pid)) ? true : undefined, "shutdown to finish");
    expect(existsSync(record)).toBe(true);

    const second = await host(root, modeId, { legacy, loadGate });
    await second.slots.rebind();
    const replay = await second.slots.replay(5, 0);
    replay.activate();
    const seen = () => [...replay.result.frames, ...second.frames];
    expect((await second.client.listSlots()).health.find(row => row.slot === 5)?.resumePending).toBe(true);
    expect(await second.slots.reconcileRecovery(5, { submissionId: "sub-5", acpSessionId: "s1" })).toEqual({ state: "owned" });
    expect(seen().some(frame => frame.recoveryResult?.status === "failed")).toBe(false);
    await fs.writeFile(loadGate, "ready");
    const answer = await until(() => seen().find((f) => f.data?.includes("\"id\":7") && f.data.includes("end_turn")), "the original prompt's answer");
    expect(answer.data).toContain("\"id\":7");
    const result = await until(() => seen().find((f) => f.type === "recovery_result"), "the recovery result");
    expect(result.recoveryResult).toMatchObject({ submissionId: "sub-5", status: "completed" });
    expect(result.recoveryResult?.text).toBe("resumed ok");
    // The reload's history replay is not the controller's to see again.
    expect(seen().some((f) => f.data?.includes("replayed history"))).toBe(false);
    await until(() => existsSync(record) ? undefined : true, "the record to be cleared");
  }, 60_000);
});
