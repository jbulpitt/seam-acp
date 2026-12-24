#!/usr/bin/env node
// Dies on every prompt it is sent. `<pids>.work` makes it do some work first; `<pids>.live` lets prompts through.
import fs from "node:fs";
const flag = name => fs.existsSync(`${process.env.FAKE_AGENT_PIDS}.${name}`);
let buffer = "";
process.stdin.on("data", chunk => {
  const lines = (buffer + chunk).split("\n");
  buffer = lines.pop();
  const prompt = lines.find(line => line.includes('"session/prompt"'));
  if (!prompt || flag("live")) return;
  fs.appendFileSync(process.env.FAKE_AGENT_REQUESTS, `${JSON.stringify({ pid: process.pid, ...JSON.parse(prompt) })}\n`);
  if (flag("work")) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId: JSON.parse(prompt).params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "some work. " } } } })}\n`);
    // Let the reader take it before the exit, without letting the fake answer.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  process.kill(process.pid, "SIGKILL");
});
await import("./fake-acp-agent.mjs");
