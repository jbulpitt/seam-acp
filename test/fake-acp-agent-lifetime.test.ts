import { spawn } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("exits with a prompt gate still closed when the fixture loses its input", async () => {
  const fixture = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
  const agent = spawn(process.execPath, [fixture], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, FAKE_AGENT_PROMPT_GATE: path.join(os.tmpdir(), "closed-gate") },
  });
  const output = createInterface({ input: agent.stdout });
  const closed = once(agent, "close");
  try {
    const first = once(output, "line", { signal: AbortSignal.timeout(5_000) });
    agent.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt",
      params: { sessionId: "fixture", prompt: [{ type: "text", text: "long job" }] } }) + "\n");
    expect(JSON.parse((await first)[0])).toMatchObject({ method: "session/update",
      params: { update: { content: { text: "working on it" } } } });
    const exited = once(agent, "exit", { signal: AbortSignal.timeout(5_000) });
    agent.stdin.end();
    expect(await exited).toEqual([0, null]);
  } finally {
    output.close();
    if (agent.exitCode === null && agent.signalCode === null) agent.kill("SIGKILL");
    await closed;
  }
}, 15_000);
