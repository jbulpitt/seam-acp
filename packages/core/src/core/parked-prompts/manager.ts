/**
 * ParkedPromptManager — event-driven delivery for #88.
 *
 * No timer: D3 has no due time. Subscribe to `BridgeHub.onBridgeReady` and
 * fire every parked row whose thread is now on that host. On start, and when a
 * thread moves, fire any row whose host is already ready.
 *
 * Dispatch admission consumes the row atomically; delivery belongs to the queue.
 */
import type { SessionStore } from "../session-store.js";
import type { ParkedPrompt } from "./types.js";
import type { Logger } from "../../lib/logger.js";

export interface ParkedBridgeHub {
  isBridgeReady(bridgeId: string): boolean;
  onBridgeReady(listener: (bridgeId: string) => void): () => void;
}

export interface ParkedPromptManagerOpts {
  store: SessionStore;
  hub: ParkedBridgeHub;
  onFire: (parked: ParkedPrompt, consume: () => void) => Promise<void>;
  logger: Logger;
  /**
   * #89: skip (do not delete) a row whose thread still has a live turn.
   * `onBridgeReady` must not convert a D9-cancellable parked queue into an
   * in-flight dispatch; turn-end `tryFireParked` fires it when the channel
   * is free. Absent ⇒ fire every ready-host row (boot rehydrate: queues are
   * empty after a restart).
   */
  isChannelBusy?: (channelRef: string, platform: string) => boolean;
  /** The host a row would run on now. Absent ⇒ the host it was parked for. */
  hostOf?: (parked: ParkedPrompt) => string;
}

export class ParkedPromptManager {
  private readonly store: SessionStore;
  private readonly hub: ParkedBridgeHub;
  private readonly onFire: ParkedPromptManagerOpts["onFire"];
  private readonly logger: Logger;
  private readonly isChannelBusy?: ParkedPromptManagerOpts["isChannelBusy"];
  private readonly hostOf: NonNullable<ParkedPromptManagerOpts["hostOf"]>;
  private offReady?: () => void;
  private readonly firing = new Set<string>();
  private readonly refire = new Set<string>();
  private readonly activeFires = new Set<Promise<void>>();
  private stopped = false;

  constructor(opts: ParkedPromptManagerOpts) {
    this.store = opts.store;
    this.hub = opts.hub;
    this.onFire = opts.onFire;
    this.logger = opts.logger;
    this.isChannelBusy = opts.isChannelBusy;
    this.hostOf = opts.hostOf ?? ((parked) => parked.location);
  }

  start(): void {
    if (this.stopped) return;
    this.offReady = this.hub.onBridgeReady((id) => this.onHubReady(id));
    void this.rehydrate();
    this.logger.info("parked-prompt manager started");
  }

  stop(): void {
    this.stopped = true;
    this.offReady?.();
    this.offReady = undefined;
  }

  /** Hub entry: a ready event queued before stop is a no-op once admission is closed. */
  private onHubReady(id: string): void {
    if (this.stopped) return;
    void this.fireLocation(id);
  }

  async drain(): Promise<void> {
    while (this.activeFires.size > 0) {
      await Promise.allSettled([...this.activeFires]);
    }
  }

  /**
   * Boot: any parked row whose host is already ready fires now; the rest wait
   * on `onBridgeReady`. Event-driven — no sweep interval.
   */
  async rehydrate(): Promise<void> {
    if (this.stopped) return;
    try {
      const pending = this.store.listParked();
      const locations = new Set(pending.map((p) => this.hostOf(p)));
      for (const loc of locations) {
        if (this.hub.isBridgeReady(loc)) await this.fireLocation(loc);
      }
    } catch (err) {
      this.logger.warn({ err }, "parked-prompt rehydrate failed");
    }
  }

  /**
   * Fire every parked prompt for `location`. No-op if the host is not ready
   * (ready-flap: hello then immediate disconnect). Serialized per location so
   * a double ready event cannot double-deliver.
   */
  fireLocation(location: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    // The pass in progress listed its rows already, so it runs once more for this request.
    if (this.firing.has(location)) {
      this.refire.add(location);
      return Promise.resolve();
    }
    this.firing.add(location);
    const running = this.firePasses(location);
    const tracked = running.finally(() => {
      this.firing.delete(location);
      this.activeFires.delete(tracked);
    });
    this.activeFires.add(tracked);
    return tracked;
  }

  private async firePasses(location: string): Promise<void> {
    do {
      this.refire.delete(location);
      await this.fireLocationInner(location);
    } while (this.refire.has(location) && !this.stopped);
  }

  private async fireLocationInner(location: string): Promise<void> {
    try {
      if (!this.hub.isBridgeReady(location)) return;
      const rows = this.store.listParked().filter((p) => this.hostOf(p) === location);
      for (const parked of rows) {
        if (this.isChannelBusy?.(parked.channelRef, parked.platform)) {
          this.logger.info(
            { id: parked.id, channel: parked.channelRef, location },
            "parked-prompt: host ready but thread still busy; leaving row for turn-end"
          );
          continue;
        }
        try {
          await this.onFire(parked, () => this.store.deleteParked(parked.id));
        } catch (err) {
          this.logger.error({ id: parked.id, err }, "parked-prompt fire failed");
        }
      }
    } catch (err) {
      this.logger.warn({ err, location }, "parked-prompt fireLocation failed");
    }
  }
}
