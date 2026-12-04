import { describe, it, expect, vi } from "vitest";
import fs from "node:fs/promises";
import { pino } from "pino";
import { projectChannelsFor, canAccessProjectChannel, assertProjectChannelAvailable } from "../packages/core/src/core/project-scope.js";
import { DiscordAdapter } from "../packages/core/src/platforms/discord/adapter.js";
import { SeamMcpServer } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";

const caller = { channelRef: "700000000000000001", parentRef: "700000000000000002", platform: "discord" } as SessionRecord;

describe("owner project scope", () => {
  it("reports a deleted project as unavailable even while Discord retains its cached parent", async () => {
    const project = "700000000000000003";
    const cachedParent = { id: project, isThread: () => false };
    const deleted = Object.assign(new Error("Unknown Channel"), { code: 10003, status: 404 });
    let live: "present" | "deleted" | "absent" = "present";
    const fetchChannel = vi.fn(async (_id: string, options?: { force?: boolean }) => {
      if (options?.force && live === "deleted") throw deleted;
      if (options?.force && live === "absent") return null;
      return cachedParent;
    });
    const adapter = Object.assign(Object.create(DiscordAdapter.prototype), {
      platform: "discord", client: { channels: { fetch: fetchChannel } },
    }) as DiscordAdapter;
    const ref = { platform: "discord", id: project };
    const config = { threadPresets: new Map([[caller.channelRef, { projectChannels: [project] }]]) };
    const deps = { allowedChannels: new Set<string>(), isChannelActive: (id: string) => id === project,
      resolveChannel: adapter.resolveChannel.bind(adapter) };
    const listThreads = vi.fn(async () => []);
    const server = new SeamMcpServer({ logger: pino({ level: "silent" }),
      resolveSession: token => token === "synthetic-session-token" ? caller : undefined,
      projectChannels: record => projectChannelsFor(config, record),
      checkProjectChannel: id => assertProjectChannelAvailable(id, deps),
      listThreads, enqueueDispatch: async () => {},
    });
    await server.start();
    const discover = async () => {
      const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
        method: "POST", headers: { "content-type": "application/json", "X-Seam-Session": "synthetic-session-token" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "threads", arguments: { scope: project } } }),
      });
      expect(response.ok).toBe(true);
      return (await response.json() as any).result;
    };
    try {
      const empty = await discover();
      expect(empty.isError).not.toBe(true);
      expect(empty.content[0].text).toContain("No Seam threads found in project channel");
      expect(listThreads).toHaveBeenCalledTimes(1);

      live = "deleted";
      // Existing resolution callers retain their cache-first behavior.
      await expect(adapter.resolveChannel(ref)).resolves.toEqual(ref);
      expect(fetchChannel).toHaveBeenLastCalledWith(project);
      const unavailable = await discover();
      expect(unavailable.isError).toBe(true);
      expect(unavailable.content[0].text).toContain("Unknown Channel");
      expect(unavailable.content[0].text).not.toContain("No Seam threads");
      expect(fetchChannel).toHaveBeenLastCalledWith(project, { force: true });
      expect(listThreads).toHaveBeenCalledTimes(1);
      await expect(assertProjectChannelAvailable(project, deps)).rejects.toBe(deleted);

      live = "absent";
      const missing = await discover();
      expect(missing.isError).toBe(true);
      expect(missing.content[0].text).toContain(`Discord channel ${project} was not found`);
      expect(listThreads).toHaveBeenCalledTimes(1);
    } finally { await server.stop(); }
  });

  it("keeps local defaults and derives added visibility from only the caller's thread", () => {
    const config = { threadPresets: new Map() };
    expect(projectChannelsFor(config, caller)).toEqual([caller.parentRef]);
    config.threadPresets.set(caller.channelRef, { projectChannels: ["700000000000000003", caller.parentRef!, "700000000000000003"] });
    expect(projectChannelsFor(config, caller)).toEqual([caller.parentRef, "700000000000000003"]);
    expect(canAccessProjectChannel(config, caller, "700000000000000003")).toBe(true);
    expect(canAccessProjectChannel(config, { ...caller, channelRef: "other" }, "700000000000000003")).toBe(false);
    expect(projectChannelsFor(config, { ...caller, platform: "google-chat" })).toEqual([caller.parentRef]);
  });

  it("uses existing enabled-project semantics and preserves platform failures", async () => {
    const resolveChannel = async () => { throw Object.assign(new Error("Discord Missing Access"), { code: 50001 }); };
    await expect(assertProjectChannelAvailable("project", { allowedChannels: new Set(), isChannelActive: () => false, resolveChannel }))
      .rejects.toThrow("not enabled for Seam");
    await expect(assertProjectChannelAvailable("project", { allowedChannels: new Set(), isChannelActive: () => true, resolveChannel }))
      .rejects.toMatchObject({ message: "Discord Missing Access", code: 50001 });
    await expect(assertProjectChannelAvailable("project", { isChannelActive: () => false, resolveChannel: async channel => channel })).resolves.toBeUndefined();
    await expect(assertProjectChannelAvailable("thread", { isChannelActive: () => false, resolveChannel: async channel => ({ ...channel, parentId: "parent" }) })).rejects.toThrow("not a project channel");
  });

  it("retains scheduled activity in the production local inventory composition", async () => {
    const source = await fs.readFile(new URL("../packages/core/src/index.ts", import.meta.url), "utf8");
    expect(source).toContain("getScheduledWork: (record) => orchestrator.scheduledWorkForCaller(record)");
  });
});
