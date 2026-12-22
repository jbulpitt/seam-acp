#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (!args.includes("--version")) {
  const home = process.env.HOME;
  fs.appendFileSync(process.env.SEAM_ADC_INVOCATIONS, JSON.stringify({ pid: process.pid, args,
    mcpConfig: fs.existsSync(path.join(home, ".gemini/config/mcp_config.json"))
      ? JSON.parse(fs.readFileSync(path.join(home, ".gemini/config/mcp_config.json"))) : null,
    home, consumer: fs.existsSync(path.join(home, ".gemini/antigravity-cli/consumer-sentinel")),
    adc: process.env.AGY_ADC_AUTH ?? null, project: process.env.GOOGLE_CLOUD_QUOTA_PROJECT ?? null,
    credentials: process.env.GOOGLE_APPLICATION_CREDENTIALS ?? null,
    location: process.env.GOOGLE_CLOUD_LOCATION ?? null,
  }) + "\n");
  if (process.env.AGY_ADC_AUTH === "true" && JSON.parse(fs.readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)).fixtureDeny) {
    process.stderr.write("Authentication required: ADC credentials rejected. synthetic-adc-denied\n");
    process.exit(41);
  }
  if (args.includes("models")) {
    process.stdout.write("gemini-4-neon-high\tGemini 4 Neon High\ngemini-4-carbon-high\tGemini 4 Carbon High\ngemini-4-hydrogen-high\tGemini 4 Hydrogen High\ngemini-3.8-flash-high\tGemini 3.8 Flash High\ngemini-helium\tGemini Helium\ngemini-future-model\tFuture Gemini\ngemini-pro-orchestrator\tOrchestrator\ngemini-pro-orchestrator-neon\tOrchestrator Neon\nclaude-opus-5-6\tClaude Opus\ngpt-future\tGPT Future\nother-orchestrator\tOther Orchestrator\n");
    process.exit(0);
  }
}
// Reuse the finite LS/stream fixture with a Cloud model id.
const source = fs.readFileSync(path.join(process.env.SEAM_AGY_CAPABILITY_FIXTURE_DIR, "fake-native-agy.mjs"), "utf8")
  .replace(/^#![^\n]*\n/, "").replaceAll("fixture-native-model", "gemini-4-neon-high");
await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
