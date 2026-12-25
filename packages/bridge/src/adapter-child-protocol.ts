import type {
  RemoteRecoveryResult,
  RemoteRecoverySnapshot,
  BridgeSessionSnapshot,
} from "@seam/adapters";
import type { SlotSpawnConfig } from "./rpc.js";
import type { PendingRequestIdentity, PendingResponse } from "./pending-permissions.js";

/** Private, local protocol between the bridge and its supervised adapter host. */
export const ADAPTER_CHILD_PROTOCOL_VERSION = 1;

export interface AdapterChildBootstrap {
  v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
  type: "bootstrap";
  copilotCmd: string;
  localCwd: string;
  slot: number;
  config: SlotSpawnConfig;
  /** Present when sessiond relaunches this slot after a host restart. */
  resume?: AdapterChildResume;
}

export interface AdapterChildResume {
  initialize: unknown;
  load: { sessionId: string; cwd: unknown; mcpServers: unknown; _meta?: unknown };
  /** Acknowledged `session/set_config_option` params, reapplied in order after load. */
  settings?: Array<{ configId: string; [key: string]: unknown }>;
  /** The acknowledged Codex mode, reapplied after load. */
  modeId?: string;
  recovery: {
    submissionId: string;
    acpSessionId: string;
    continuation: string;
    originalRequestId: string | number;
    /** Finds the turn's own prompt in the `session/load` replay; records before it lack it. */
    promptHash?: string;
  };
}

export type AdapterChildInput =
  | AdapterChildBootstrap
  | {
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "permission_status" | "answer_permission";
      requestId: string;
      permission: PendingRequestIdentity;
      response?: PendingResponse;
    }
  | {
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "input";
      dataBase64: string;
    }
  | {
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "arm_recovery";
      requestId: string;
      submissionId: unknown;
      acpSessionId: unknown;
      continuation: unknown;
    }
  | {
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "disarm_recovery";
      requestId: string;
      submissionId: unknown;
    }
  | {
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "reconcile_recovery";
      requestId: string;
      submissionId: unknown;
      acpSessionId: unknown;
    }
  | {
      /** Re-publish the current recovery state; a restarted bridge asks. */
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "report_recovery";
      replayPermissions?: boolean;
    };

export type AdapterChildOutput =
  | {
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "session";
      session: BridgeSessionSnapshot;
    }
  | {
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "data";
      data: string;
    }
  | {
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "recovery";
      recovery: RemoteRecoverySnapshot;
    }
  | {
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "recovery_result";
      recoveryResult: RemoteRecoveryResult;
    }
  | {
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "spawn_refusal";
      spawnError: string;
    }
  | {
      /** The slot is stopping after it started; `reason` reaches the controller. */
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "refusal";
      reason: string;
    }
  | {
      v: typeof ADAPTER_CHILD_PROTOCOL_VERSION;
      type: "control_result";
      requestId: string;
      ok: boolean;
      result?: unknown;
      error?: string;
    };

export function adapterChildLine(message: AdapterChildInput | AdapterChildOutput): string {
  return `${JSON.stringify(message)}\n`;
}

export function parseAdapterChildOutput(line: string): AdapterChildOutput | undefined {
  try {
    const value = JSON.parse(line) as Partial<AdapterChildOutput>;
    if (value.v !== ADAPTER_CHILD_PROTOCOL_VERSION) return undefined;
    if (value.type === "data" && typeof value.data === "string") return value as AdapterChildOutput;
    if (value.type === "session" && value.session && typeof value.session.acpSessionId === "string") {
      return value as AdapterChildOutput;
    }
    if (value.type === "recovery" && value.recovery && typeof value.recovery === "object") {
      return value as AdapterChildOutput;
    }
    if (value.type === "recovery_result" && value.recoveryResult && typeof value.recoveryResult === "object") {
      return value as AdapterChildOutput;
    }
    if (value.type === "spawn_refusal" && typeof value.spawnError === "string") {
      return value as AdapterChildOutput;
    }
    if (value.type === "refusal" && typeof value.reason === "string") {
      return value as AdapterChildOutput;
    }
    if (value.type === "control_result" && typeof value.requestId === "string" && typeof value.ok === "boolean") {
      return value as AdapterChildOutput;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
