#!/usr/bin/env node
// The fake ACP agent, plus an advertised command list on session/new and session/load.
// It is sent before the reply, as Copilot does.
let input = "";
process.stdin.on("data", (chunk) => {
  input += chunk.toString();
  const lines = input.split("\n");
  input = lines.pop();
  for (const line of lines.filter((row) => row.trim())) {
    const { method, params } = JSON.parse(line);
    if (method !== "session/new" && method !== "session/load") continue;
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId: params.sessionId ?? process.env.FAKE_AGENT_NEW_SESSION_ID,
      update: { sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "review", description: "Review changes" }] },
    } })}\n`);
  }
});
await import("./fake-acp-agent.mjs");
