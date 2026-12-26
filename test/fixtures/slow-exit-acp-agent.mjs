#!/usr/bin/env node
import { writeFileSync } from "node:fs";

// Simulate an agent flushing its saved session beyond the old three-second wait.
process.once("SIGTERM", () => setTimeout(() => {
  writeFileSync(process.env.FAKE_AGENT_PIDS + ".saved", "session saved");
  process.exit(0);
}, 4_000));
await import("./fake-acp-agent.mjs");
