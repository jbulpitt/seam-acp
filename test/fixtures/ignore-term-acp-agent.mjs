#!/usr/bin/env node
import { appendFileSync } from "node:fs";

process.on("SIGTERM", () => appendFileSync(process.env.FAKE_AGENT_PIDS + ".term", `${process.pid}\n`));
await import("./fake-acp-agent.mjs");
