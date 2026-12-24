#!/usr/bin/env node
// The first agent to be sent a prompt dies on the first bytes of it, while the rest is still being written.
import fs from "node:fs";
const died = `${process.env.FAKE_AGENT_PIDS}.died`;
let seen = "";
process.stdin.on("data", chunk => {
  if (fs.existsSync(died)) return;
  seen = (seen + chunk).slice(-1_000_000);
  if (!seen.includes('"session/prompt"')) return;
  fs.writeFileSync(died, "");
  process.kill(process.pid, "SIGKILL");
});
await import("./fake-acp-agent.mjs");
