import { resolveThreadLocation, type Config } from "../../config.js";
import type { Logger } from "../../lib/logger.js";
import type { BridgeHub } from "../bridge-hub.js";
import type { SessionStore } from "../session-store.js";
import { evaluateWatch } from "./evaluate.js";
import { WatchManager, type WatchManagerOpts } from "./manager.js";

/** The controller's watch sweeper. Older file watches get their thread's host first. */
export function createWatchManager(deps: {
  store: SessionStore;
  config: Pick<Config, "threadPresets" | "WATCH_COMMAND_ENABLED" | "WATCH_COMMAND_ALLOWLIST">;
  logger: Logger;
  bridgeHub: Pick<BridgeHub, "statHostFile"> | undefined;
  onFire: WatchManagerOpts["onFire"];
  onExpire: WatchManagerOpts["onExpire"];
  onStopped: WatchManagerOpts["onStopped"];
}): WatchManager {
  const { store, config, logger, bridgeHub, onFire, onExpire, onStopped } = deps;
  store.pinWatchHosts(channelRef => resolveThreadLocation(config, channelRef));
  return new WatchManager({
    store,
    logger,
    evaluate: (watch) =>
      evaluateWatch(watch, {
        enabled: config.WATCH_COMMAND_ENABLED,
        allowlist: config.WATCH_COMMAND_ALLOWLIST,
      }, async (host, file) => {
        if (!bridgeHub) throw new Error("bridge hub is not available");
        return bridgeHub.statHostFile(host, file);
      }),
    onFire,
    onExpire,
    onStopped,
  });
}
