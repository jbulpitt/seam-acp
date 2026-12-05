import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pino } from "pino";
import { expect, it, vi } from "vitest";
import { PluginHost } from "../packages/core/src/plugins/host.js";
import { createNtfyPlugin } from "../packages/core/src/plugins/ntfy/index.js";

it("creates project feeds on demand and mirrors only when requested", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "seam-ntfy-"));
  const host = new PluginHost(pino({ level: "silent" }));
  try {
    const log = path.join(directory, "publishes");
    await fs.writeFile(path.join(directory, "notify"), `#!${process.execPath}
const fs = require("node:fs");
const [topicFlag, topic, ...options] = process.argv.slice(2);
const message = fs.readFileSync(0, "utf8");
fs.appendFileSync(process.env.NOTIFY_TEST_LOG, JSON.stringify({ topicFlag, topic, options, message }) + "\\n");
if (topic === "seam-alerts" && message === "mirror fails") {
  console.error("notify: publish failed (HTTP 403)");
  process.exit(1);
}
console.log("id-" + topic);
`, { mode: 0o755 });
    vi.stubEnv("PATH", `${directory}${path.delimiter}${process.env.PATH ?? ""}`);
    vi.stubEnv("NOTIFY_TEST_LOG", log);
    await host.loadBuiltins([{ id: "ntfy", load: async () => createNtfyPlugin("seam") }]);
    const call = (args: Record<string, unknown>) => host.mcp.dispatch("notify_phone", { threadId: "thread", args });

    expect(host.mcp.list({ threadId: "thread" }).map(tool => tool.descriptor.name)).toEqual(["notify_phone"]);
    expect(await call({ message: "phone only" })).toMatchObject({
      isError: false,
      structuredContent: { deliveries: [{ topic: "seam-alerts", messageId: "id-seam-alerts" }] },
    });
    expect(await call({
      project: "grocery-store", message: "line one\nline two", title: "-Inventory", priority: 4, dedupeKey: "stock-low",
    })).toMatchObject({
      isError: false,
      structuredContent: { deliveries: [{ topic: "seam-project-grocery-store", messageId: "id-seam-project-grocery-store" }] },
    });
    expect(await call({ project: "alerts", message: "mirror fails", mirrorToPhone: true })).toMatchObject({
      isError: true,
      structuredContent: { deliveries: [
        { topic: "seam-project-alerts", messageId: "id-seam-project-alerts" },
        { topic: "seam-alerts", error: "notify: publish failed (HTTP 403)" },
      ] },
    });
    const publishes = (await fs.readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(publishes.map(publish => publish.topic)).toEqual([
      "seam-alerts", "seam-project-grocery-store", "seam-project-alerts", "seam-alerts",
    ]);
    expect(publishes[1]).toMatchObject({
      topicFlag: "--topic",
      options: ["--title=-Inventory", "--priority=4", "--dedupe-key=stock-low"],
      message: "line one\nline two",
    });
  } finally {
    vi.unstubAllEnvs();
    await host.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
