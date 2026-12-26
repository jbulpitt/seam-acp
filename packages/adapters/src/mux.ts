/**
 * Resilient multiplexed transport over a shared WebSocket.
 * Extracted into @seam/adapters (PR2); copilot-remote profiles were removed in PR0.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessByStdio } from "node:child_process";
import type {
  Readable as NodeReadable,
  Writable as NodeWritable,
} from "node:stream";
import { WebSocket } from "ws";
import type { EventFrame, HelloFrame, RpcReplyFrame } from "./command-bus.js";
import { PROTOCOL_VERSION } from "./command-bus.js";
import {
  isRemoteRecoveryResult,
  isRemoteRecoverySnapshot,
  type RemoteRecoveryResult,
  type RemoteRecoverySnapshot,
} from "./remote-recovery.js";

/**
 * How long spawn() will wait for a bridge connection before emitting an error
 * (just under AgentRuntime's 45 s START_TIMEOUT_MS so errors are actionable).
 */
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * Bridge liveness (#427).
 *
 * A half-open socket — TCP gone with no FIN or RST, the ordinary outcome
 * through a proxy or tunnel — leaves `readyState === OPEN` on both ends
 * forever. `rpc()`'s offline guard passes, the frame goes into the void, and
 * the caller waits out the generic 30s timeout. Nothing ever closes the socket,
 * so the client's (correct) reconnect-on-close never fires and the thread is
 * dead permanently.
 *
 * Liveness is inferred from traffic the bridge ALREADY sends before any probe
 * is issued. The client pings every 25s, and `ws` answers an inbound ping at
 * protocol level, so on a healthy connection the server hears something at
 * least that often and these timers cost nothing.
 *
 * The active probe exists only for the case inference cannot cover: a client
 * that is quiet and does not ping. Terminating on silence alone would kill such
 * a connection even though it is healthy — the exact failure mode that would be
 * worse than the bug. Asking first turns "no evidence" into "we asked and got
 * nothing", which is a different and much safer claim.
 */
const LIVENESS_SILENCE_MS = 35_000;
/**
 * Grace for the probe to be answered. Sized against the client's 25s ping
 * rather than chosen: 35s tolerates one entirely missed ping plus jitter, and
 * the extra 10s tolerates a slow round trip on a path that is merely
 * congested. Two consecutive missed pings AND an unanswered probe is the bar
 * for calling a socket dead — worst case ~50s, after which the client's
 * existing 5s reconnect makes the thread usable again inside a minute.
 */
const LIVENESS_PROBE_GRACE_MS = 10_000;
/** Sweep granularity. Cheap: one timer per attached bridge socket. */
const LIVENESS_TICK_MS = 5_000;

/**
 * #444: consecutive unparseable frames before the stream is declared corrupt.
 * One is a glitch worth counting; three in a row without a single good frame
 * between them means the framing itself is wrong, and continuing to drop
 * messages silently is the failure this replaces.
 */
const MAX_CONSECUTIVE_PARSE_FAILURES = 3;

/**
 * A bridge RPC that failed because the peer is gone, as distinct from an
 * operation that is merely slow (#427).
 *
 * The two used to be indistinguishable — both surfaced as
 * `rpc 'spawn' timed out after 30s` — which sent every investigation towards
 * "why is spawn slow" when the answer was "the connection died 30 seconds ago".
 * The bridge's spawn handler does pure config work and launches nothing, so a
 * 30s wait there was never measuring slowness.
 */
/** ACP identity reported by the surviving adapter child, not inferred from silence. */
export interface BridgeSessionSnapshot {
  agentId: string;
  acpSessionId: string;
  threadId?: string;
  busy: boolean;
  updatedUtc: string;
}

export interface BridgeSlotHealth {
  slot: number;
  alive: boolean;
  stopping?: true;
  pid: number | null;
  /** Present once sessiond has recorded the process's exit. */
  exitCode?: number | null;
  signal?: string | null;
  /** Null when the bridge has never observed the event, never 0. */
  lastStdoutMsAgo: number | null;
  lastStdinMsAgo: number | null;
  /** Child-owner facts, never inferred from socket state or silence (#467). */
  recovery?: RemoteRecoverySnapshot;
  session?: BridgeSessionSnapshot;
  /** Highest stdout frame acknowledged by the prior controller. */
  outputAckedThrough?: number;
}

/** Facts captured at the instant the server gives up on one bridge socket. */
export interface BridgeLivenessTimeout {
  /** Total time since the server last received any frame, ping, or pong. */
  observedSilenceMs: number;
  /** Time elapsed since the server's active WebSocket ping went unanswered. */
  unansweredProbeMs: number;
}

export class BridgeUnreachableError extends Error {
  readonly bridgeUnreachable = true;
  /**
   * Was the call already on the wire when the transport died?
   *
   * This is the distinction a caller must not get wrong. The bridge's `spawn`
   * handler configures the slot and returns, so a request that reached it may
   * have been fully APPLIED even though the reply could never come back — the
   * bridge answers on the socket it was asked on, and that socket is gone.
   *
   *   false — never sent. The outcome is known: nothing happened.
   *   true  — sent, fate unknown. Safe to retry only if the operation is
   *           idempotent; callers must not infer the slot is unconfigured.
   *
   * No retry policy is imposed here. #421/#424 own how callers degrade, and a
   * third policy buried in the transport would be invisible to both.
   */
  readonly outcomeUnknown: boolean;
  constructor(message: string, outcomeUnknown: boolean) {
    super(message);
    this.name = "BridgeUnreachableError";
    this.outcomeUnknown = outcomeUnknown;
  }
}

// ---------------------------------------------------------------------------
// Multiplexed message protocol
// ---------------------------------------------------------------------------
// Every WS message in both directions is a JSON object:
//   { slot: number, type: "data" | "kill" | "exit" | "killed", data?: string, code?: number }
//
//   "data"  — ACP payload (UTF-8 text)
//   "kill"  — seam-acp → bridge: terminate the agent for this slot
//   "exit"  — bridge → seam-acp: agent exited (with exit code)
//   "killed" — bridge → seam-acp: the agent a "kill" named is gone
//
// This lets a single WS connection serve multiple concurrent sessions.

interface MuxMsg {
  slot?: number;
  /** #444: per-slot output sequence. Absent from an older bridge. */
  seq?: number;
  type:
    | "data"
    | "stderr"
    | "kill"
    | "exit"
    | "killed"
    | "cmd"
    | "cmd_reply"
    | "hello"
    | "hello_ack"
    | "rpc"
    | "rpc_reply"
    | "event"
    | "recovery"
    | "recovery_result"
    | "session"
    | "ping"
    | "pong"
    | "bridge_hello";
  data?: string;
  forceAfterGrace?: true;
  code?: number;
  signal?: string | null;
  hostOom?: RemoteHostOomEvidence;
  cmdId?: string;
  action?: string;
  payload?: any;
  error?: string;
  errorCode?: string;
  v?: number;
  id?: string;
  agentId?: string;
  method?: string;
  params?: unknown;
  result?: unknown;
  ok?: boolean;
  instanceId?: string;
  capabilities?: HelloFrame["capabilities"];
  bridgeId?: string;
  protocolVersion?: number;
  name?: string;
  recovery?: RemoteRecoverySnapshot;
  recoveryResult?: RemoteRecoveryResult;
  session?: BridgeSessionSnapshot;
}

interface SlotEntry {
  stdout: PassThrough;
  fake: FakeProcess;
  /** ACP chunks buffered while the bridge is offline or waiting for rpc spawn. */
  stdinQueue: string[];
  killed: boolean;
  /** When true, queue stdin even if the WS is open (rpc spawn not yet acked). */
  holdStdin: boolean;
  /** Live frames that arrived before this adoption's replay was applied. */
  heldFrames?: MuxMsg[];
}

/** Optional mux.spawn() argument. Local and remote agents share this path. */
export interface MuxSpawnOpts {
  /**
   * Queue stdin (even on an open WS) until `releaseStdin(slot)`. Used so
   * `rpc("spawn", …)` can fill `slotConfigs` before the first ACP `data` frame.
   */
  holdStdinUntilReady?: boolean;
  /** The held configuration caller owns the reconnect wait. */
  reconnectOwned?: boolean;
}

/** Fake child returned by `mux.spawn()`. `slot` is the mux slot id. */
export interface RemoteHostOomEvidence {
  kind: "host_oom";
  killedPid: number;
  observedAt: number;
  scope: "global" | "cgroup" | "unknown";
}

/**
 * How long the controller waits for a bridge to build a model catalog. A
 * copilot catalog probes every model in its own process: 79s on a healthy host
 * (101s when the user's MCP servers also start). The 30s RPC default failed
 * every Copilot refresh on one remote host for several days. Refreshes run in the
 * background (turns read the cached snapshot), so waiting longer blocks nothing.
 */
export const CATALOG_FETCH_TIMEOUT_MS = 240_000;

export interface RemoteExitEvidence {
  /** Configured bridge identity, never a path or credential. */
  bridgeId: string;
  /** Present only after the child-owning host positively matched a kernel OOM record. */
  hostOom?: RemoteHostOomEvidence;
  /** The bridge's stated reason the slot stopped (a refusal, a spawn failure). */
  reason?: string;
  /** The last stderr the child-owning host captured before an abnormal exit. */
  stderrTail?: string;
}

export type MuxChild = ChildProcessByStdio<NodeWritable, NodeReadable, NodeReadable> & {
  readonly slot: number;
  /** Set immediately before the remote exit event is emitted. */
  remoteExit?: RemoteExitEvidence;
  /** Release this controller's binding and leave the agent running on the
   *  bridge. A later controller re-attaches through the slot id. */
  detach(): void;
  /** Hear that the bridge stopped a killed child. Returns a cancel. */
  onKilled(done: (signal: NodeJS.Signals | null) => void): () => void;
};

type FakeProcess = EventEmitter & {
  stdin: NodeWritable;
  stdout: NodeReadable;
  stderr: NodeReadable;
  readonly killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  remoteExit?: RemoteExitEvidence;
  kill(): void;
  detach(): void;
  /** Hear that the bridge stopped a killed child. Returns a cancel. */
  onKilled(done: (signal: NodeJS.Signals | null) => void): () => void;
};

function remoteHostOom(value: unknown): RemoteHostOomEvidence | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<RemoteHostOomEvidence>;
  if (record.kind !== "host_oom"
    || !Number.isSafeInteger(record.killedPid) || (record.killedPid ?? 0) < 2
    || !Number.isFinite(record.observedAt) || (record.observedAt ?? 0) <= 0
    || !["global", "cgroup", "unknown"].includes(record.scope ?? "")) return undefined;
  return {
    kind: "host_oom",
    killedPid: record.killedPid!,
    observedAt: record.observedAt!,
    scope: record.scope!,
  };
}

function exitSignal(value: unknown): NodeJS.Signals | null {
  return typeof value === "string" && /^SIG[A-Z0-9]+$/.test(value)
    ? value as NodeJS.Signals
    : null;
}

// ---------------------------------------------------------------------------
// Shared mux logic
// ---------------------------------------------------------------------------

/**
 * Creates a multiplexed session manager over a shared WebSocket.
 *
 * - `attach(ws)` — called whenever a new bridge WS arrives; replaces the old one.
 * - `spawn(opts?)` — allocates a slot and returns a fake ChildProcess with
 *   `.slot`; stdin/stdout are routed through the shared WS. Pass
 *   `{ holdStdinUntilReady: true }` to queue stdin until `releaseStdin(slot)`
 *   so `rpc("spawn")` can configure the slot before the first `data` frame.
 *
 * When the bridge is offline, stdin data is queued and flushed on reconnect.
 * Fake processes survive bridge reconnects transparently.
 */
export function makeMux(opts: {
  id: string;
  /** Controller turn policy travels with every slot spawn, including isolated jobs. */
  turnTimeoutSeconds?: number;
  onBridgeConnect?: () => void;
  onHello?: (hello: HelloFrame) => void;
  onEvent?: (event: EventFrame) => void;
  onDisconnect?: () => void;
  /** #444: observed when a frame cannot be parsed. Diagnostics only. */
  onParseFailure?: (consecutive: number) => void;
  /**
   * #444: observed when replay reports output that was lost to retention.
   * Surfaced rather than hidden — a consumer that cannot tell "here is the
   * rest" from "some of it is gone" splices unrelated stream points together.
   */
  onOutputGap?: (
    slot: number,
    gap: { afterSeq: number; firstAvailableSeq: number; droppedFrames: number }
  ) => void;
  /**
   * #442: per-slot health as the BRIDGE observed it, delivered on every
   * same-instance reconnect probe. Facts only — liveness and silence — with
   * no verdict attached, because whether silence means a stuck turn depends
   * on whether a prompt is outstanding, and that fact lives in seam-acp.
   */
  onSlotHealth?: (health: readonly BridgeSlotHealth[]) => void;
  /** #467: closed bridge-owned recovery facts carried on the existing slot
   * stream. Consumers may display them but must not re-derive liveness. */
  onRemoteRecovery?: (slot: number, recovery: RemoteRecoverySnapshot) => void;
  /** #436: fired when liveness terminates a socket, before `close`. */
  onLivenessTimeout?: (event: BridgeLivenessTimeout) => void;
  /**
   * #427: liveness timings, overridable so a test can drive the REAL monitor
   * on real timers in milliseconds instead of waiting out the production
   * window. Production never sets this.
   */
  liveness?: { silenceMs?: number; graceMs?: number; tickMs?: number };
}) {
  let bridgeWs: WebSocket | null = null;
  let lastBridgeInstanceId: string | undefined;
  // Slot ids must never repeat across controller restarts: the bridge keeps
  // running slots from the previous controller, and a reused id would bind a
  // new session to an old agent process. Seeding from the clock makes each
  // boot's range disjoint without persisting a counter.
  let nextSlot = Date.now();
  const slots = new Map<number, SlotEntry>();
  /** Timeout handles for spawn() calls waiting for the bridge to come online. */
  const bridgeWaiters: Array<{ slot: number; timeout: ReturnType<typeof setTimeout> }> = [];
  const pendingCmds = new Map<string, { resolve: (val: any) => void; reject: (err: Error) => void }>();
  const pendingRpcs = new Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();

  function applyRemoteExit(
    slot: number,
    entry: SlotEntry,
    frame: { seq?: number; code?: number; signal?: unknown; hostOom?: unknown; spawnError?: unknown; stderrTail?: unknown },
  ): void {
    const hostOom = remoteHostOom(frame.hostOom);
    const reason = typeof frame.spawnError === "string" && frame.spawnError.trim()
      ? frame.spawnError.trim().slice(0, 2_000)
      : undefined;
    const stderrTail = typeof frame.stderrTail === "string" && frame.stderrTail.trim()
      ? frame.stderrTail.slice(-4_000)
      : undefined;
    // This marker is set only for an exit frame observed by the child-owning
    // bridge. Transport eviction remains a different failure. It lets the
    // runtime say "the remote supervisor exited" when code=1/signal=null,
    // rather than falsely claiming the process the controller represents was
    // itself the kernel victim (#516).
    entry.fake.remoteExit = {
      bridgeId: opts.id,
      ...(hostOom ? { hostOom } : {}),
      ...(reason ? { reason } : {}),
      ...(stderrTail ? { stderrTail } : {}),
    };
    entry.killed = true;
    slots.delete(slot);
    // `push(null)` alone leaves the web stream open, and a later request waits forever.
    entry.stdout.end();
    entry.fake.exitCode = frame.code ?? 1;
    entry.fake.signalCode = exitSignal(frame.signal);
    entry.fake.emit("exit", entry.fake.exitCode, entry.fake.signalCode);
    if (typeof frame.seq === "number") {
      outputCursor.set(slot, frame.seq);
      scheduleAck(slot);
    }
  }

  /** Slots this controller has stopped reading; the next one replays them. */
  const heldSlots = new Set<number>();
  function holdOutput(slot: number): number | undefined {
    heldSlots.add(slot);
    // Ack now, so the replay starts right after what was read.
    const through = outputCursor.get(slot);
    if (through) void sendCmd("ackOutput", { slot, throughSeq: through }).catch(() => {});
    return through;
  }

  /** Who is waiting to hear that a killed slot's child is gone. */
  const killWaiters = new Map<number, (signal: NodeJS.Signals | null) => void>();

  function applySlotFrame(msg: MuxMsg): void {
    if (msg.slot === undefined) return;
    // The slot is no longer bound, and no "exit" is raised: this controller asked for it.
    if (msg.type === "killed") {
      killWaiters.get(msg.slot)?.(exitSignal(msg.signal));
      return;
    }
    if (typeof msg.seq === "number" && heldSlots.has(msg.slot)) return;
    const entry = slots.get(msg.slot);
    if (!entry || entry.killed) return;
    if (entry.heldFrames) {
      entry.heldFrames.push(msg);
      return;
    }
    if (typeof msg.seq === "number") scheduleAck(msg.slot);

    if (msg.type === "data" && msg.data !== undefined) {
      // #444: advance only on frames that carry one. An old bridge sends no
      // `seq`, which leaves the cursor at 0 and simply means "never ask for
      // replay" — today's behaviour exactly.
      if (typeof msg.seq === "number") outputCursor.set(msg.slot, msg.seq);
      entry.stdout.push(msg.data);
    } else if (msg.type === "stderr" && msg.data !== undefined) {
      if (typeof msg.seq === "number") outputCursor.set(msg.slot, msg.seq);
      entry.fake.stderr.push(msg.data);
    } else if (msg.type === "recovery" && isRemoteRecoverySnapshot(msg.recovery)) {
      if (typeof msg.seq === "number") outputCursor.set(msg.slot, msg.seq);
      opts.onRemoteRecovery?.(msg.slot, msg.recovery);
      entry.fake.emit("remoteRecovery", msg.recovery);
    } else if (msg.type === "recovery_result" && isRemoteRecoveryResult(msg.recoveryResult)) {
      if (typeof msg.seq === "number") outputCursor.set(msg.slot, msg.seq);
      entry.fake.emit("remoteRecoveryResult", msg.recoveryResult);
    } else if (msg.type === "session" && msg.session) {
      if (typeof msg.seq === "number") outputCursor.set(msg.slot, msg.seq);
      entry.fake.emit("remoteSession", msg.session);
    } else if (msg.type === "exit") {
      applyRemoteExit(msg.slot, entry, msg);
    }
  }

  /** Apply what arrived during the replay, minus the frames the replay already delivered. */
  function releaseHeldFrames(slot: number, entry: SlotEntry): void {
    const held = entry.heldFrames ?? [];
    entry.heldFrames = undefined;
    for (const frame of held) {
      if (typeof frame.seq === "number" && frame.seq <= (outputCursor.get(slot) ?? 0)) continue;
      applySlotFrame(frame);
    }
  }

  /** Slots a person stopped: their kill waits for an absent bridge. Numbers are never reused. */
  const stoppedSlots = new Set<number>();
  const unsentKills = new Set<number>();

  function send(msg: MuxMsg) {
    if (bridgeWs?.readyState === WebSocket.OPEN) {
      bridgeWs.send(JSON.stringify(msg.type === "kill" && msg.slot !== undefined && stoppedSlots.has(msg.slot)
        ? { ...msg, forceAfterGrace: true } : msg));
    } else if (msg.type === "kill" && msg.slot !== undefined && stoppedSlots.has(msg.slot)) {
      unsentKills.add(msg.slot);
    }
  }

  /** Call before the kill: any other kill is dropped while the bridge is away. */
  function holdKill(slot: number): void {
    stoppedSlots.add(slot);
  }

  function killHeld(slot: number): boolean {
    return stoppedSlots.has(slot);
  }

  function flushQueues() {
    for (const [slot, entry] of slots) {
      if (!entry.killed && !entry.holdStdin && entry.stdinQueue.length > 0) {
        for (const text of entry.stdinQueue.splice(0)) {
          send({ slot, type: "data", data: text });
        }
      }
    }
  }

  function releaseStdin(slot: number): void {
    const entry = slots.get(slot);
    if (!entry) return;
    entry.holdStdin = false;
    if (entry.killed) return;
    if (bridgeWs?.readyState === WebSocket.OPEN && entry.stdinQueue.length > 0) {
      for (const text of entry.stdinQueue.splice(0)) {
        send({ slot, type: "data", data: text });
      }
    }
  }

  /**
   * Settle everything waiting on a socket that can no longer answer (#427).
   *
   * `pendingRpcs` and `pendingCmds` were each settled in exactly two places:
   * a matching reply frame, or their own 30s timer. Neither `close` nor
   * `error` nor `attach()`'s replacement of the incumbent touched them — so
   * every call in flight across an ORDINARY reconnect was orphaned and burned
   * the full 30s before failing with `rpc '<m>' timed out after 30s`. With a
   * 5s reconnect delay and Mac sleep, wifi blips and cloudflared restarts,
   * that is routine rather than exotic: the transport is known dead at close
   * time and we waited half a minute anyway.
   *
   * Everything settled here is `outcomeUnknown: true` — it was on the wire.
   */
  function settleInFlight(why: string): void {
    for (const [id, { reject }] of [...pendingRpcs]) {
      pendingRpcs.delete(id);
      reject(new BridgeUnreachableError(why, true));
    }
    for (const [id, { reject }] of [...pendingCmds]) {
      pendingCmds.delete(id);
      reject(new BridgeUnreachableError(why, true));
    }
    // Input written to that socket may not have arrived; a slot's owner can check.
    for (const { fake } of slots.values()) fake.emit("bridgeLost");
  }

  /**
   * #444: how far this consumer has consumed each slot's output stream.
   *
   * This is the entire disconnection story. The cursor is durable across
   * sockets, so a drop does not need handling — it just stops advancing — and
   * catch-up is "ask for everything after where I was".
   */
  const outputCursor = new Map<number, number>();
  /**
   * #444: `catch { return; }` silently dropped an unparseable frame, so a
   * corrupt stream degraded into missing messages nobody could see. Counted
   * instead: isolated corruption is tolerated, repetition means the stream is
   * no longer trustworthy and limping on is worse than restarting.
   */
  let parseFailures = 0;

  function attach(newWs: WebSocket) {
    // Replace the old bridge connection.
    if (bridgeWs && bridgeWs !== newWs) {
      // #427: the incumbent's replies can never arrive once it is replaced —
      // the bridge answers on the socket it was asked on. Settled HERE rather
      // than in the old socket's `close` handler, because by the time that
      // fires `bridgeWs` already points at the new socket and the handler's
      // `bridgeWs === newWs` identity guard (correctly) skips it.
      settleInFlight("Remote bridge reconnected before the reply arrived.");
      if (bridgeWs.readyState === WebSocket.OPEN) {
        bridgeWs.close(1001, "replaced by new bridge connection");
      }
    }
    bridgeWs = newWs;

    // Ahead of everything else: a stopped turn must not outlive the outage.
    for (const slot of [...unsentKills]) {
      unsentKills.delete(slot);
      send({ slot, type: "kill" });
    }

    // Notify listener that a fresh bridge connection arrived.
    opts.onBridgeConnect?.();

    // All pending spawn() calls can now proceed.
    for (const { timeout } of bridgeWaiters.splice(0)) {
      clearTimeout(timeout);
    }

    // Send any stdin that arrived while the bridge was offline.
    flushQueues();

    // #427: per-SOCKET liveness. Scoped to this connection on purpose — there
    // is one mux per bridge id, so what this refuses is exactly one bridge's
    // websocket. The hub, every other bridge, and all local agents keep
    // working; the only consequence is that THIS bridge is forced to notice it
    // is gone and reconnect, which is what it would already do if the socket
    // had closed honestly.
    const silenceMs = opts.liveness?.silenceMs ?? LIVENESS_SILENCE_MS;
    const graceMs = opts.liveness?.graceMs ?? LIVENESS_PROBE_GRACE_MS;
    const tickMs = opts.liveness?.tickMs ?? LIVENESS_TICK_MS;
    let lastSeenAt = Date.now();
    let probeSentAt: number | null = null;
    const sawTraffic = (): void => {
      lastSeenAt = Date.now();
      probeSentAt = null;
    };
    // Any inbound frame is liveness evidence, and `ws` emits `ping`/`pong`
    // separately from `message` — the client's existing 25s ping arrives here
    // and is answered by the library, so a healthy connection never reaches the
    // probe below.
    newWs.on("ping", sawTraffic);
    newWs.on("pong", sawTraffic);

    // Liveness needs a socket that can be PROBED. `attach()` also accepts
    // minimal stand-ins (tests, and any future non-ws transport), and a monitor
    // that assumed the full API turned one missing method into a throw inside
    // attach — taking down the connection it was meant to protect. What is
    // refused when these are absent is liveness detection for that one socket;
    // message routing, RPC, spawn and the close/error settlement all continue.
    const canProbe = typeof (newWs as { ping?: unknown }).ping === "function"
      && typeof (newWs as { terminate?: unknown }).terminate === "function";
    const liveness = canProbe ? setInterval(() => {
      try {
        if (newWs.readyState !== WebSocket.OPEN) return;
        const now = Date.now();
        if (probeSentAt !== null) {
          if (now - probeSentAt >= graceMs) {
            try {
              opts.onLivenessTimeout?.({
                observedSilenceMs: now - lastSeenAt,
                unansweredProbeMs: now - probeSentAt,
              });
            } finally {
              // terminate(), not close(): close() writes a frame and waits for a
              // reply that a half-open peer will never send, which is the same
              // hang one level down. terminate() destroys the socket locally and
              // fires `close`, which is the event the client's reconnect needs.
              newWs.terminate();
            }
          }
          return;
        }
        if (now - lastSeenAt >= silenceMs) {
          probeSentAt = now;
          newWs.ping();
        }
      } catch {
        // A throwing timer would take down the process for one bad socket.
      }
    }, tickMs) : null;
    if (liveness && typeof liveness.unref === "function") liveness.unref();
    const stopLiveness = (): void => { if (liveness) clearInterval(liveness); };
    // `on`, not `once`: the stand-ins above implement only `on`, and
    // clearInterval is idempotent so a repeat call costs nothing.
    newWs.on("close", stopLiveness);
    newWs.on("error", stopLiveness);

    newWs.on("message", (raw) => {
      sawTraffic();
      let msg: MuxMsg;
      try {
        msg = JSON.parse(raw.toString()) as MuxMsg;
        // A good frame means the stream recovered; corruption must be
        // consecutive to count as corruption.
        parseFailures = 0;
      } catch {
        parseFailures += 1;
        opts.onParseFailure?.(parseFailures);
        if (parseFailures >= MAX_CONSECUTIVE_PARSE_FAILURES) {
          // Not a frame we lost — a stream we can no longer read. Every slot
          // on it is evicted so their runtimes restart, rather than each
          // waiting out a timeout on messages that will never parse.
          parseFailures = 0;
          for (const [slot, entry] of [...slots]) {
            if (entry.killed) continue;
            entry.killed = true;
            entry.stdout.push(null);
            entry.fake.emit("exit", 1, null);
            slots.delete(slot);
          }
          newWs.terminate();
        }
        return;
      }

      // Bridge announces its instance ID on every connect (`hello` is the
      // typed bus frame; `bridge_hello` remains accepted for the slot-mux
      // eviction path). A legacy bridge owns its children, so a changed id
      // still proves they are gone. A bridge advertising durableSlots has a
      // separate descriptor owner: for that one bridge only, reconcile the
      // supervisor's facts instead of destroying work merely because its
      // control plane restarted (#574). Every bridge without the capability
      // keeps the exact pre-#574 eviction contract.
      if (msg.type === "hello" || msg.type === "bridge_hello") {
        const newId = msg.instanceId;
        const isNewInstance = !!(newId && lastBridgeInstanceId && newId !== lastBridgeInstanceId);
        const canReattach = msg.type === "hello" && msg.capabilities?.durableSlots === true;

        if (isNewInstance && !canReattach) {
          for (const [slot, entry] of slots) {
            if (!entry.killed && !entry.holdStdin) {
              // Legacy bridge: preserve the controller-side eviction exactly.
              // The old kill frame was provably dead — a fresh bridge owned an
              // empty slots map — so #574 deletes it rather than carrying a
              // second, fictional child owner into the supervised design.
              entry.killed = true;
              entry.stdout.push(null);
              entry.fake.emit("exit", 1, null);
              slots.delete(slot);
            }
          }
        }
        lastBridgeInstanceId = newId;

        // Same-instance reconnects and supervisor-backed new instances both
        // reconcile by slot. Any slot the child owner no longer knows about
        // completed (or was lost) while disconnected and is evicted promptly.
        const reconciliation = [...slots].filter(([, entry]) => !entry.killed && !entry.holdStdin);
        if ((!isNewInstance || canReattach) && reconciliation.length > 0) {
          void sendCmd("listSlots", {}).then((reply: {
            slots: number[];
            health?: BridgeSlotHealth[];
          }) => {
            if (bridgeWs !== newWs) return;
            // #442: an older bridge sends no `health`, which means "no
            // opinion" — never "unhealthy". Eviction still keys on the slot
            // list exactly as before, so a mixed-version fleet behaves today's
            // way rather than a new way nobody has tested.
            const health = Array.isArray(reply.health) ? reply.health : [];
            // A slot the bridge lists but reports dead is evicted too: the
            // list says "I have an entry", `alive` says "the process is
            // gone", and the second is the stronger statement.
            const deadOnBridge = new Set<number>(
              health.filter((h) => h && h.alive === false).map((h) => h.slot)
            );
            const liveOnBridge = new Set<number>(
              reply.slots.filter((slot) => !deadOnBridge.has(slot))
            );
            // #444: catch up on output produced while the socket was down.
            // Runs after eviction so a slot the bridge no longer has is not
            // asked to replay. Fire-and-forget per slot: an OLD bridge rejects
            // `replayOutput` as an unknown action, and that rejection means
            // "no replay available" — the same behaviour as today, which is
            // what keeps a mixed-version fleet safe.
            for (const [slot, entry] of reconciliation) {
              if (slots.get(slot) !== entry || entry.killed || entry.holdStdin || !liveOnBridge.has(slot)) continue;
              const afterSeq = outputCursor.get(slot) ?? 0;
              void sendCmd("replayOutput", { slot, afterSeq }).then((reply: {
                slot?: number;
                frames?: Array<{
                  seq?: number;
                  type?: string;
                  data?: string;
                  code?: number;
                  signal?: string | null;
                  hostOom?: RemoteHostOomEvidence;
                  recovery?: RemoteRecoverySnapshot;
                  recoveryResult?: RemoteRecoveryResult;
                  session?: BridgeSessionSnapshot;
                }>;
                gap?: { afterSeq: number; firstAvailableSeq: number; droppedFrames: number };
              }) => {
                const live = slots.get(slot);
                if (live !== entry || live.killed || heldSlots.has(slot)) return;
                // The gap is reported BEFORE the frames it precedes, so a
                // consumer sees the discontinuity in the right order rather
                // than discovering it after acting on what followed.
                if (reply?.gap) opts.onOutputGap?.(slot, reply.gap);
                // Session snapshots are current state, not historical completions.
                const sessionFrame = reply?.frames?.findLast(frame => frame.type === "session" && frame.session);
                for (const frame of reply?.frames ?? []) {
                  if (frame.type === "data" && typeof frame.data === "string") {
                    if (typeof frame.seq === "number") outputCursor.set(slot, frame.seq);
                    live.stdout.push(frame.data);
                  } else if (frame.type === "stderr" && frame.data !== undefined) {
                    if (typeof frame.seq === "number") outputCursor.set(slot, frame.seq);
                    live.fake.stderr.push(frame.data);
                  } else if (frame.type === "recovery" && isRemoteRecoverySnapshot(frame.recovery)) {
                    if (typeof frame.seq === "number") outputCursor.set(slot, frame.seq);
                    opts.onRemoteRecovery?.(slot, frame.recovery);
                    live.fake.emit("remoteRecovery", frame.recovery);
                  } else if (frame.type === "recovery_result" && isRemoteRecoveryResult(frame.recoveryResult)) {
                    if (typeof frame.seq === "number") outputCursor.set(slot, frame.seq);
                    live.fake.emit("remoteRecoveryResult", frame.recoveryResult);
                  } else if (frame.type === "session" && frame.session) {
                    if (typeof frame.seq === "number") outputCursor.set(slot, frame.seq);
                    if (frame === sessionFrame) live.fake.emit("remoteSession", frame.session);
                  } else if (frame.type === "exit") {
                    applyRemoteExit(slot, live, frame);
                  }
                }
                const through = outputCursor.get(slot);
                // Acks only accelerate the bridge's trimming; its age and byte
                // bounds are what actually reclaim memory.
                if (through) void sendCmd("ackOutput", { slot, throughSeq: through }).catch(() => {});
              }).catch(() => { /* old bridge: no replay, behave as today */ });
            }
            for (const [slot, entry] of reconciliation) {
              if (slots.get(slot) === entry && !entry.killed && !entry.holdStdin && !liveOnBridge.has(slot)) {
                // Recovery still has to read that this child never got its prompt, so keep the slot.
                if (!health.some(row => row.slot === slot && row.recovery?.promptNotReceived)) send({ slot, type: "kill" });
                entry.killed = true;
                entry.stdout.push(null);
                entry.fake.emit("exit", 1, null);
                slots.delete(slot);
              }
            }
          }).catch(() => { /* bridge may not support listSlots — ignore */ });
        }

        if (msg.type === "hello") {
          opts.onHello?.(msg as unknown as HelloFrame);
        }
        return;
      }

      if (msg.type === "rpc_reply" && msg.id) {
        const handler = pendingRpcs.get(msg.id);
        if (handler) {
          pendingRpcs.delete(msg.id);
          const reply = msg as unknown as RpcReplyFrame;
          if (!reply.ok || reply.error) {
            handler.reject(new Error(reply.error ?? "rpc failed"));
          } else {
            handler.resolve(reply.result);
          }
        }
        return;
      }

      if (msg.type === "event") {
        opts.onEvent?.(msg as unknown as EventFrame);
        return;
      }

      if (msg.type === "pong" || msg.type === "ping") {
        if (msg.type === "ping") {
          send({ type: "pong", v: PROTOCOL_VERSION } as MuxMsg);
        }
        return;
      }

      if (msg.type === "cmd_reply" && msg.cmdId) {
        const handler = pendingCmds.get(msg.cmdId);
        if (handler) {
          pendingCmds.delete(msg.cmdId);
          if (msg.error) {
            handler.reject(Object.assign(new Error(msg.error),
              typeof msg.errorCode === "string" ? { code: msg.errorCode } : {}));
          } else {
            handler.resolve(msg.payload);
          }
        }
        return;
      }

      applySlotFrame(msg);
    });

    // #427: a dead socket must fail its in-flight RPCs NOW, with a reason that
    // says the peer is gone. Leaving them to expire at the generic 30s default
    // is what made a dead connection look like a slow operation.
    newWs.on("close", () => {
      stopLiveness();
      if (bridgeWs === newWs) {
        bridgeWs = null;
        settleInFlight("Remote bridge connection closed before the reply arrived.");
        opts.onDisconnect?.();
      }
    });

    newWs.on("error", () => {
      stopLiveness();
      if (bridgeWs === newWs) {
        bridgeWs = null;
        settleInFlight("Remote bridge connection failed before the reply arrived.");
        opts.onDisconnect?.();
      }
    });
  }

  function bindSlot(
    slot: number,
    spawnOpts: MuxSpawnOpts | undefined,
    waitForBridge: boolean,
    allowInput: boolean,
  ): MuxChild {
    const stdinPT = new PassThrough();
    const stdoutPT = new PassThrough();
    const stderrPT = new PassThrough();
    const emitter = new EventEmitter();
    const stdinQueue: string[] = [];
    let killed = false;

    const fake = Object.assign(emitter, {
      slot,
      stdin: stdinPT as NodeWritable,
      stdout: stdoutPT as NodeReadable,
      stderr: stderrPT as NodeReadable,
      // ChildProcess contract: null while running; applyRemoteExit sets them.
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill(signal?: NodeJS.Signals) {
        if (killed) return;
        if (signal === "SIGTERM") holdKill(slot);
        killed = true;
        const entry = slots.get(slot);
        if (entry?.fake === fake) {
          entry.killed = true;
          slots.delete(slot);
          send({ slot, type: "kill" });
        }
        stdinPT.destroy();
        stdoutPT.push(null);
      },
      onKilled(done: (signal: NodeJS.Signals | null) => void) {
        killWaiters.set(slot, done);
        return () => { if (killWaiters.get(slot) === done) killWaiters.delete(slot); };
      },
      detach(opts?: { holdAck?: boolean }) {
        if (killed) return;
        killed = true;
        const entry = slots.get(slot);
        if (entry?.fake === fake) {
          entry.killed = true;
          slots.delete(slot);
        }
        stdinPT.destroy();
        stdoutPT.push(null);
        if (!opts?.holdAck) return;
        // The caller says when what was read may be acked, so the timer must not.
        clearTimeout(ackTimers.get(slot));
        ackTimers.delete(slot);
        const through = outputCursor.get(slot);
        return () => { if (through) void sendCmd("ackOutput", { slot, throughSeq: through }).catch(() => {}); };
      },
    }) as FakeProcess & { slot: number };
    // A getter inside Object.assign is copied as its value at this moment,
    // which froze `killed` at false (same defect as #609).
    Object.defineProperty(fake, "killed", { enumerable: true, get: () => killed });
    Object.assign(fake, { holdKill: () => holdKill(slot) });

    slots.set(slot, {
      stdout: stdoutPT,
      fake,
      stdinQueue,
      killed: false,
      holdStdin: spawnOpts?.holdStdinUntilReady === true,
    });

    stdinPT.on("data", (chunk: Buffer) => {
      const entry = slots.get(slot);
      if (!entry || entry.killed) return;
      // An adopted binding exists only to consume the exact retained result.
      // Silently consuming accidental writes here is safer than letting a
      // fresh controller submit anything to the pre-restart child.
      if (!allowInput) return;
      const text = chunk.toString("utf8");
      if (bridgeWs?.readyState === WebSocket.OPEN && !entry.holdStdin) {
        // Flush any previously buffered data first.
        for (const queued of entry.stdinQueue.splice(0)) {
          send({ slot, type: "data", data: queued });
        }
        send({ slot, type: "data", data: text });
      } else {
        entry.stdinQueue.push(text);
      }
    });

    // If bridge isn't online yet, start a connect timeout.
    if (waitForBridge && !spawnOpts?.reconnectOwned && (!bridgeWs || bridgeWs.readyState !== WebSocket.OPEN)) {
      const timeout = setTimeout(() => {
        const idx = bridgeWaiters.findIndex((w) => w.slot === slot);
        if (idx >= 0) bridgeWaiters.splice(idx, 1);
        if (!killed) {
          fake.emit(
            "error",
            new Error(
              `Remote agent '${opts.id}' did not connect within ${CONNECT_TIMEOUT_MS / 1000}s. ` +
                `Ensure the bridge script is running and pointed at this server.`
            )
          );
        }
      }, CONNECT_TIMEOUT_MS);
      if (typeof timeout.unref === "function") timeout.unref();
      bridgeWaiters.push({ slot, timeout });
    }

    return fake as unknown as MuxChild;
  }

  function spawn(spawnOpts?: MuxSpawnOpts): MuxChild {
    return bindSlot(nextSlot++, spawnOpts, true, true);
  }

  /**
   * Re-bind a fresh controller to a slot proven by its durable attempt ledger
   * and the bridge snapshot (#467). No spawn frame is sent. Recovered live
   * turns can reattach their application-side ACP transport.
   * Existing local ownership is never replaced.
   */
  function adopt(slot: number, options: { allowAppTraffic?: boolean; afterSeq?: number } = {}): MuxChild {
    if (!Number.isSafeInteger(slot) || slot < 0) throw new Error("adopt requires a non-negative slot");
    if (slots.has(slot)) throw new Error(`slot ${slot} is already bound in this controller`);
    nextSlot = Math.max(nextSlot, slot + 1);
    const child = bindSlot(slot, undefined, false, options.allowAppTraffic === true);
    const entry = slots.get(slot)!;
    const afterSeq = Number.isSafeInteger(options.afterSeq) && options.afterSeq! >= 0
      ? options.afterSeq!
      : 0;
    if (afterSeq > 0) outputCursor.set(slot, afterSeq);
    // A live frame can overtake the replay, which would repeat or reorder output.
    entry.heldFrames = [];
    // Replay begins after this function returns, so the caller can attach its
    // result listener first. A missing/old bridge refuses this adoption only.
    queueMicrotask(() => {
      if (slots.get(slot) !== entry || entry.killed) return;
      void sendCmd("replayOutput", { slot, afterSeq }).then((reply: {
        frames?: Array<{
          seq?: number;
          type?: string;
          data?: string;
          code?: number;
          signal?: string | null;
          hostOom?: RemoteHostOomEvidence;
          recovery?: RemoteRecoverySnapshot;
          recoveryResult?: RemoteRecoveryResult;
          session?: BridgeSessionSnapshot;
        }>;
        gap?: { afterSeq: number; firstAvailableSeq: number; droppedFrames: number };
      }) => {
        const live = slots.get(slot);
        // A detached replay cannot affect a later binding of this slot.
        if (live !== entry || live.killed || heldSlots.has(slot)) return;
        if (reply?.gap) opts.onOutputGap?.(slot, reply.gap);
        const sessionFrame = reply?.frames?.findLast(frame => frame.type === "session" && frame.session);
        for (const frame of reply?.frames ?? []) {
          if (frame.type === "data" && typeof frame.data === "string") {
            if (typeof frame.seq === "number") outputCursor.set(slot, frame.seq);
            live.stdout.push(frame.data);
          } else if (frame.type === "recovery" && isRemoteRecoverySnapshot(frame.recovery)) {
            if (typeof frame.seq === "number") outputCursor.set(slot, frame.seq);
            opts.onRemoteRecovery?.(slot, frame.recovery);
            live.fake.emit("remoteRecovery", frame.recovery);
          } else if (frame.type === "recovery_result" && isRemoteRecoveryResult(frame.recoveryResult)) {
            if (typeof frame.seq === "number") outputCursor.set(slot, frame.seq);
            live.fake.emit("remoteRecoveryResult", frame.recoveryResult);
          } else if (frame.type === "session" && frame.session) {
            if (typeof frame.seq === "number") outputCursor.set(slot, frame.seq);
            if (frame === sessionFrame) live.fake.emit("remoteSession", frame.session);
          } else if (frame.type === "exit") {
            applyRemoteExit(slot, live, frame);
          }
        }
        releaseHeldFrames(slot, entry);
        const through = outputCursor.get(slot);
        if (through) void sendCmd("ackOutput", { slot, throughSeq: through }).catch(() => {});
      }).catch((error) => {
        if (slots.get(slot) !== entry || entry.killed) return;
        // A finished turn needs no replay; the error would make it continue.
        const finished = entry.heldFrames?.some(frame => frame.type === "recovery_result"
          && isRemoteRecoveryResult(frame.recoveryResult));
        releaseHeldFrames(slot, entry);
        if (!finished && child.listenerCount("error") > 0) child.emit("error", error);
        else console.error(`[mux:${opts.id}] replayOutput failed for slot ${slot}:`, error);
      });
    });
    return child;
  }

  async function sendCmd(action: string, payload: any): Promise<any> {
    if (!bridgeWs || bridgeWs.readyState !== WebSocket.OPEN) {
      // Same type as a mid-flight death, so callers classify one thing.
      throw new BridgeUnreachableError(
        "Remote bridge is offline. Make sure the bridge is running.",
        // Nothing left this process, so the outcome is not in doubt.
        false
      );
    }
    const cmdId = Math.random().toString(36).substring(2, 15);
    return new Promise<any>((resolve, reject) => {
      pendingCmds.set(cmdId, { resolve, reject });
      const timeout = setTimeout(() => {
        if (pendingCmds.has(cmdId)) {
          pendingCmds.delete(cmdId);
          reject(new Error(`Command '${action}' timed out after 15s`));
        }
      }, 15000);
      if (typeof timeout.unref === "function") timeout.unref();

      send({ type: "cmd", cmdId, action, payload });
    }).then((reply) => {
      if (action === "listSlots" && Array.isArray(reply?.health)) opts.onSlotHealth?.(reply.health);
      return reply;
    });
  }

  // The bridge keeps unread output until it is acknowledged (#631), so ack
  // what this controller has read, at most every two seconds per slot.
  const ackTimers = new Map<number, ReturnType<typeof setTimeout>>();
  function scheduleAck(slot: number): void {
    if (ackTimers.has(slot)) return;
    const timer = setTimeout(() => {
      ackTimers.delete(slot);
      const through = outputCursor.get(slot);
      if (through && bridgeWs?.readyState === WebSocket.OPEN) {
        void sendCmd("ackOutput", { slot, throughSeq: through }).catch(() => {});
      }
    }, 2_000);
    if (typeof timer.unref === "function") timer.unref();
    ackTimers.set(slot, timer);
  }

  function sendFrame(msg: Record<string, unknown>): void {
    send(msg as unknown as MuxMsg);
  }

  async function rpc(
    method: string,
    params: unknown,
    optsRpc: { agentId?: string; timeoutMs?: number } = {}
  ): Promise<unknown> {
    if (!bridgeWs || bridgeWs.readyState !== WebSocket.OPEN) {
      // Same type as a mid-flight death, so callers classify one thing.
      // Nothing left this process, so the outcome is not in doubt.
      throw new BridgeUnreachableError(
        "Remote bridge is offline. Make sure the bridge is running.",
        false
      );
    }
    const id = Math.random().toString(36).substring(2, 15);
    const timeoutMs = optsRpc.timeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      pendingRpcs.set(id, { resolve, reject });
      const timeout = setTimeout(() => {
        if (pendingRpcs.has(id)) {
          pendingRpcs.delete(id);
          reject(new Error(`rpc '${method}' timed out after ${timeoutMs / 1000}s`));
        }
      }, timeoutMs);
      if (typeof timeout.unref === "function") timeout.unref();
      send({
        v: PROTOCOL_VERSION,
        type: "rpc",
        id,
        method,
        params: method === "spawn" && opts.turnTimeoutSeconds !== undefined
          ? { ...(params as Record<string, unknown>), turnTimeoutSeconds: opts.turnTimeoutSeconds }
          : params,
        ...(optsRpc.agentId ? { agentId: optsRpc.agentId } : {}),
      } as MuxMsg);
    });
  }

  function helloAck(accepted: boolean, error?: string): void {
    send({
      v: PROTOCOL_VERSION,
      type: "hello_ack",
      protocolVersion: PROTOCOL_VERSION,
      accepted,
      ...(error ? { error } : {}),
    } as MuxMsg);
  }

  function connected(): boolean {
    return !!bridgeWs && bridgeWs.readyState === WebSocket.OPEN;
  }

  /** Whether this controller has the slot bound (spawned or adopted). */
  function isBound(slot: number): boolean {
    return slots.has(slot);
  }

  function isPendingSpawn(slot: number, child: MuxChild): boolean {
    const entry = slots.get(slot);
    return entry?.fake === child && !entry.killed && entry.holdStdin;
  }

  return { attach, spawn, adopt, sendCmd, rpc, sendFrame, helloAck, connected, releaseStdin, isBound, isPendingSpawn, holdOutput, holdKill, killHeld };
}
