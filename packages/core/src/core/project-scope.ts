import type { Config } from "../config.js";
import type { SessionRecord } from "./types.js";
import type { ChatAdapter } from "../platforms/chat-adapter.js";

export async function assertProjectChannelAvailable(
  channelId: string,
  deps: {
    allowedChannels?: ReadonlySet<string>;
    isChannelActive: (id: string) => boolean;
    resolveChannel: ChatAdapter["resolveChannel"];
  }
): Promise<void> {
  if (deps.allowedChannels && !deps.allowedChannels.has(channelId) && !deps.isChannelActive(channelId)) {
    throw new Error(`Project channel ${channelId} is not enabled for Seam.`);
  }
  if (!deps.resolveChannel) throw new Error("Project channel resolution is not supported on this platform.");
  const channel = await deps.resolveChannel({ platform: "discord", id: channelId }, { fresh: true });
  if (channel.parentId) throw new Error(`Project scope ${channelId} is a thread, not a project channel.`);
}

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
