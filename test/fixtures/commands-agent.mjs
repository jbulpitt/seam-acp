#!/usr/bin/env node
// The fake ACP agent, plus an advertised command list on session/load, sent before the reply as
// Copilot does. A new session gets none, like an agent that advertises nothing (Antigravity).
let input = "";
process.stdin.on("data", (chunk) => {
  input += chunk.toString();
  const lines = input.split("\n");
  input = lines.pop();
  for (const line of lines.filter((row) => row.trim())) {
    const { method, params } = JSON.parse(line);
    if (method !== "session/load") continue;
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId: params.sessionId,
      update: { sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "review", description: "Review changes" }] },
    } })}\n`);
  }
});
await import("./fake-acp-agent.mjs");
