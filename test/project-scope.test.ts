import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import { projectChannelsFor, canAccessProjectChannel, assertProjectChannelAvailable } from "../packages/core/src/core/project-scope.js";
import type { SessionRecord } from "../packages/core/src/core/types.js";

const caller = { channelRef: "700000000000000001", parentRef: "700000000000000002", platform: "discord" } as SessionRecord;

describe("owner project scope", () => {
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
