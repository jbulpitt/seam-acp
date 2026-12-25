#!/usr/bin/env node
// fake-acp-agent, but it takes 1.5 s to exit after SIGTERM and stays up until then.
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 1_500));
setInterval(() => {}, 1_000);
await import("./fake-acp-agent.mjs");
