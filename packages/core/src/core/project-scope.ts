import type { Config } from "../config.js";
import type { SessionRecord } from "./types.js";

/** Local siblings remain visible; owner-declared project reads are thread-specific. */
export function projectChannelsFor(
  config: Pick<Config, "threadPresets">,
  caller: SessionRecord
): string[] {
  return [...new Set([
    ...(caller.parentRef ? [caller.parentRef] : []),
    ...(caller.platform === "discord"
      ? config.threadPresets.get(caller.channelRef)?.projectChannels ?? [] : []),
  ])];
}

export function canAccessProjectChannel(
  config: Pick<Config, "threadPresets">,
  caller: SessionRecord,
  channelId: string
): boolean {
  return projectChannelsFor(config, caller).includes(channelId);
}
