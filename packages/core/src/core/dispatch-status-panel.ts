/**
 * The traditional live STATUS PANEL, driven for a **dispatched** turn.
 *
 * Normal user turns get a rich, editable status card in
 * `handleIncomingMessageInner` — thinking output, context-window health, elapsed
 * time, model, tool calls. When dispatched output went plain
 * (`SEAM_DISPATCH_OUTPUT_STYLE=messages`) the dispatched turns (handoffs,
 * forwards, wakes, watches, chain hops, compaction, report-backs) lost that
 * panel. For a real work turn, that live health read is vital, so this class
 * brings it back — reusing the EXACT same {@link TurnStatus} model and
 * {@link renderStatusPanel} renderer, driven from `injectTurn`'s per-event
 * stream. It ships the result as a REAL {@link StructuredPanel} embed card
 * through the caller's IO (which wires `sendPanel`/`editPanel`, falling back to
 * `sendMessage`/`editMessage` only when the adapter lacks the embed methods) —
 * so a dispatched panel is visually identical to a normal turn's and can never
 * hit the plain-content 2000-char limit (DiscordAPIError 50035) on a busy turn.
 *
 * It owns exactly the two defences the user-turn panel relies on, so a burst of
 * agent events can never turn into an editMessage storm or a reordered render:
 *
 *   1. **Throttle** — coalesce refreshes into at most one edit per `debounceMs`.
 *      Idle time does not tick the card. Elapsed advances only when the
 *      snapshot content changes, so a re-render of the same state is not a
 *      second write (#445).
 *   2. **Serialize** — every edit runs through a {@link SerialQueue}, so a slow
 *      edit can't be overtaken by a later one (the ACP read-loop concurrency
 *      landmine).
 *
 * It is deliberately independent of the plain-output stream (`StreamingPanel`):
 * the panel and the answer are two separate messages, each throttled+serialized
 * on its own queue. This class never touches the answer text.
 */
import type { AgentEvent } from "../agents/agent-runtime.js";
import type { Renderer } from "../platforms/renderer.js";
import { SerialQueue } from "./serial-queue.js";
import { TurnStatus, renderStatusPanel, formatContextUsage, formatAgentNotice, terminalCardState, type TurnStatusSnapshot } from "./status-panel.js";
import { StatusSnapshotCard, observationFromTurn } from "./status-snapshot.js";
import type { StructuredPanel, TurnState } from "./types.js";

/** Platform I/O for the panel message. `post` sends the initial panel as a
 *  REAL embed card (the same {@link StructuredPanel} the user-turn path renders)
 *  and returns an opaque ref (or undefined on failure — the panel then goes
 *  inert, since it is purely additive visibility). `edit` replaces the panel
 *  card. The IO owns the `sendPanel`/`editPanel` → `sendMessage`/`editMessage`
 *  fallback, exactly mirroring `handleIncomingMessageInner`, so this controller
 *  never touches plain message content and can't hit the 2000-char limit. */
export interface DispatchStatusPanelIO<TRef> {
  post: (panel: StructuredPanel) => Promise<TRef | undefined>;
  edit: (ref: TRef, panel: StructuredPanel) => Promise<void | boolean>;
}

export interface DispatchStatusPanelOptions {
  /** Minimum spacing between throttled edits. Defaults to 2500ms, matching the
   *  user-turn panel's `STATUS_EDIT_DEBOUNCE_MS`. */
  debounceMs?: number;
  /** How often the elapsed clock ticks while nothing else changes. Default 5000ms. */
  heartbeatMs?: number;
  observe?: (status: TurnStatus) => void;
  /** The captured snapshot accepted by the platform edit. */
  onEdited?: (snapshot: TurnStatusSnapshot) => void;
  onError?: (error: unknown) => void;
}

export class DispatchStatusPanel<TRef = unknown> {
  /** The underlying mutable turn state — same model the user-turn panel drives.
   *  Exposed so callers (and tests) can seed context or assert on it. */
  readonly status: TurnStatus;

  private ref: TRef | undefined;
  private readonly queue = new SerialQueue();
  private readonly card = new StatusSnapshotCard();
  private lastEditAt = 0;
  private pending: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private lastRendered = "";
  private finalized = false;
  private started = false;
  private renders = 0;
  private editSucceeded = false;
  private finishedAt?: number;

  constructor(
    private readonly renderer: Renderer,
    status: TurnStatus,
    private readonly io: DispatchStatusPanelIO<TRef>,
    private readonly opts: DispatchStatusPanelOptions = {}
  ) {
    this.status = status;
  }

  /** How many renders (initial post + edits) have been issued. Lets tests
   *  assert the panel actually updated. The initial post counts as 1. */
  get renderCount(): number {
    return this.renders;
  }

  /** True once the initial panel message was posted successfully — i.e. the
   *  panel is live and will receive edits. */
  get isLive(): boolean {
    return this.ref !== undefined;
  }

  /** The posted card reference, used to persist restart recovery ownership. */
  get reference(): TRef | undefined {
    return this.ref;
  }

  /** Whether the latest requested edit reached the platform. */
  get lastEditSucceeded(): boolean {
    return this.editSucceeded;
  }

  /** Post the one panel. Returns true when it is live; false when the post
   *  failed (the panel then no-ops every event). Best-effort — never throws.
   *  A second start does not post again. */
  async start(existingRef?: TRef): Promise<boolean> {
    if (this.started) return this.isLive;
    this.started = true;
    if (existingRef !== undefined) {
      this.ref = existingRef;
      this.armHeartbeat();
      await this.enqueueRender();
      return true;
    }
    const viewed = observationFromTurn(this.status);
    this.card.publish(viewed.observation, viewed.contextWindow, Date.now());
    const panel = this.renderPanel();
    this.lastRendered = JSON.stringify(panel);
    this.renders += 1;
    try {
      this.ref = await this.io.post(panel);
    } catch {
      this.ref = undefined;
    }
    if (this.ref === undefined) return false;
    this.card.bind();
    this.armHeartbeat();
    return true;
  }

  private armHeartbeat(): void {
    this.heartbeat = setInterval(() => this.requestRefresh(), this.opts.heartbeatMs ?? 5000);
    this.heartbeat.unref?.();
  }

  private requestRefresh(): void {
    void this.refresh().catch(error => this.opts.onError?.(error));
  }

  stop(): void {
    this.finalized = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.pending) clearTimeout(this.pending);
    this.pending = undefined;
  }

  /**
   * Map one agent event onto the turn state, then throttle a refresh. This is
   * the SAME mapping the user-turn path uses in `handleIncomingMessageInner`:
   *   - tool-start / tool-update → action + activity
   *   - model-changed            → model
   *   - agent-thought            → thinking window
   *   - agent-state              → action
   *   - usage-update             → context-window health (raw served limit)
   * agent-text / agent-file / mode-changed / config-options / error do not
   * alter the panel (agent-text drives the *separate* plain-output stream).
   */
  handleEvent(event: AgentEvent): void {
    if (this.finalized || !this.isLive) return;
    const s = this.status;
    // Output means a retry is over. A CLI's own line is not output: Copilot writes them while retrying.
    const retried = ((event.kind === "agent-text" && !event.fromCli) || event.kind === "agent-thought"
      || event.kind === "tool-start") && s.clearRetryNotice();
    switch (event.kind) {
      case "notice":
        if (event.severity !== "warning") return;
        s.setNotice(formatAgentNotice(event), event.retry);
        break;
      case "cwd-fallback":
        s.setRepo(`${event.used} · fallback from ${event.requested}`);
        break;
      case "tool-start": {
        const label = event.title ?? event.kindLabel ?? "…";
        s.setAction(`Tool: ${label}`);
        s.pushActivity(label);
        break;
      }
      case "tool-update":
        if (event.status === "completed" || event.status === "failed") {
          s.setAction("Working…");
        } else if (event.title) {
          s.setAction(`Tool: ${event.title}`);
          s.pushActivity(event.title);
        } else {
          return;
        }
        break;
      case "model-changed":
        s.setModel(event.modelId);
        break;
      case "effort-changed":
        s.setEffort(event.effort);
        break;
      case "agent-thought":
        s.pushThinkingChunk(event.text);
        break;
      case "agent-state":
        s.setAction(event.state);
        break;
      case "usage-update": {
        // Reject invalid telemetry, but zero used can be a valid fresh/compacted session.
        if (!Number.isFinite(event.size) || event.size <= 0 ||
            !Number.isFinite(event.used) || event.used < 0) return;
        const used = Math.max(event.used, s.contextUsedHighWater);
        s.contextUsedHighWater = used;
        // A smaller served budget is authoritative; catalog/high-water floors over-admit input.
        const size = event.size;
        s.contextWindowSize = size;
        s.context = formatContextUsage(used, size);
        break;
      }
      default:
        // agent-text / agent-file / mode-changed / config-options / error
        if (!retried) return;
    }
    this.requestRefresh();
  }

  /**
   * Finalize the panel: set the terminal state/action and issue one last
   * serialized render when that state is actually new. Idempotent — a second
   * call just awaits the queue. Best-effort — never throws.
   */
  async finalize(state: TurnState, action?: string, finishedAt = Date.now()): Promise<void> {
    if (this.finalized) {
      await this.queue.idle();
      return;
    }
    this.stop();
    this.opts.observe?.(this.status);
    this.finishedAt = finishedAt;
    this.status.setState(state);
    if (action !== undefined) this.status.setAction(action);
    if (this.isLive) await this.enqueueRender();
    await this.queue.idle();
  }

  /** Render the current turn state to the SAME {@link StructuredPanel} embed
   *  card the user-turn path builds (`renderStatusPanel`). The IO decides how to
   *  ship it (real `sendPanel`/`editPanel` card, with a plain-text fallback). */
  private renderPanel(): StructuredPanel {
    // Elapsed comes from the snapshot stamp, not from a fresh clock read, so
    // rendering the same record twice cannot produce a different panel.
    const elapsed = this.card.current()?.elapsedSeconds ?? 0;
    return renderStatusPanel(
      this.renderer,
      this.status.toInput(),
      this.status.startedUtc + elapsed * 1000,
    );
  }

  /** Throttled refresh: edit now if the debounce window has elapsed, else
   *  schedule a single trailing edit. Mirrors the user-turn panel's `refresh`. */
  private async refresh(): Promise<void> {
    if (this.finalized || !this.isLive) return;
    const now = Date.now();
    const debounce = this.opts.debounceMs ?? 2500;
    if (now - this.lastEditAt < debounce) {
      if (!this.pending) {
        const remaining = debounce - (now - this.lastEditAt);
        this.pending = setTimeout(() => {
          this.pending = undefined;
          this.requestRefresh();
        }, remaining);
        if (typeof this.pending.unref === "function") this.pending.unref();
      }
      return;
    }
    if (this.pending) {
      clearTimeout(this.pending);
      this.pending = undefined;
    }
    await this.enqueueRender();
  }

  /** Queue an edit of the latest snapshot; unchanged content does no I/O. */
  private enqueueRender(): Promise<void> {
    this.lastEditAt = Date.now();
    const ref = this.ref;
    if (ref === undefined) return Promise.resolve();
    return this.queue.run(async () => {
      // Read the latest state when the write runs, including terminal state.
      this.opts.observe?.(this.status);
      // A finished card's clock stops, so a render with nothing new edits nothing.
      if (terminalCardState(this.status.state)) this.finishedAt ??= Date.now();
      const viewed = observationFromTurn(this.status);
      this.card.publish(viewed.observation, viewed.contextWindow, this.finishedAt ?? Date.now());
      if (!this.lastRendered) this.card.bind();
      if (this.lastRendered && this.card.plan().action === "skip") return;
      const panel = this.renderPanel();
      const fingerprint = JSON.stringify(panel);
      if (fingerprint === this.lastRendered) {
        this.card.acknowledge();
        return;
      }
      this.renders += 1;
      const snapshot = this.status.snapshot();
      try {
        const edited = await this.io.edit(ref, panel);
        this.editSucceeded = edited !== false;
        if (this.editSucceeded) {
          this.lastRendered = fingerprint;
          this.card.acknowledge();
        }
      } catch (error) {
        this.editSucceeded = false;
        throw error;
      }
      if (this.editSucceeded) this.opts.onEdited?.(snapshot);
    });
  }
}
