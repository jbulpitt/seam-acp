/**
 * Resume records survive host restarts; completed or explicitly ended turns remove them.
 * They may contain credentials and use mode 0600 in sessiond's private directory.
 */
import fs from "node:fs";
import path from "node:path";
import { adapterChildLine, ADAPTER_CHILD_PROTOCOL_VERSION, type AdapterChildBootstrap, type AdapterChildResume } from "./adapter-child-protocol.js";

export const RESUME_RECORD_VERSION = 1;

export interface ResumeRecord {
  version: typeof RESUME_RECORD_VERSION;
  slot: number;
  launch: { executable: string; args: string[]; cwd: string; env: Record<string, string> };
  initialStdinBase64: string;
}

export function createResumeRecorder(file: string | undefined, bootstrap: AdapterChildBootstrap) {
  let initialize: unknown = bootstrap.resume?.initialize;
  let session: { cwd?: unknown; mcpServers?: unknown; _meta?: unknown } | undefined = bootstrap.resume
    ? { cwd: bootstrap.resume.load.cwd, mcpServers: bootstrap.resume.load.mcpServers, _meta: bootstrap.resume.load._meta }
    : undefined;
  let recorded: string | undefined;
  let modeId = bootstrap.resume?.modeId;
  const modeRequests = new Map<unknown, string | undefined>();
  // Model, effort and other options; `session/load` does not restore them on every agent.
  type Setting = NonNullable<AdapterChildResume["settings"]>[number];
  const settings = new Map((bootstrap.resume?.settings ?? []).map((params) => [params.configId, params]));
  const settingRequests = new Map<unknown, Setting>();

  return {
    observeInput(line: string): void {
      if (!file || (!line.includes("\"initialize\"") && !line.includes("\"session/"))) return;
      try {
        const message = JSON.parse(line) as { id?: unknown; method?: unknown; params?: Record<string, unknown> };
        if (message.method === "initialize") initialize = message.params;
        else if (message.method === "session/new" || message.method === "session/load") {
          session = { cwd: message.params?.cwd, mcpServers: message.params?.mcpServers, _meta: message.params?._meta };
          settings.clear();
          settingRequests.clear();
          if (bootstrap.config.agentId === "codex") modeRequests.set(message.id, undefined);
        } else if (message.method === "session/set_config_option" && message.params?.configId !== "mode") {
          settingRequests.set(message.id, message.params as Setting);
        } else if (bootstrap.config.agentId === "codex") {
          const selected = message.method === "session/set_mode" ? message.params?.modeId
            : message.method === "session/set_config_option" && message.params?.configId === "mode" ? message.params.value : undefined;
          if (typeof selected === "string") modeRequests.set(message.id, selected);
        }
      } catch {
        // Not JSON-RPC; nothing to remember.
      }
    },

    /** Persist mode and option changes only after the agent accepts them. */
    observeOutput(line: string): void {
      if (!file || (!modeRequests.size && !settingRequests.size)) return;
      try {
        const message = JSON.parse(line) as { id?: unknown; method?: unknown; error?: unknown; result?: { modes?: { currentModeId?: string } } };
        if (message.method !== undefined) return;
        const setting = settingRequests.get(message.id);
        if (setting) {
          settingRequests.delete(message.id);
          if (message.error) return;
          // Latest last: setting a model can reset the effort chosen before it.
          settings.delete(setting.configId);
          settings.set(setting.configId, setting);
          recorded = undefined;
          return;
        }
        if (!modeRequests.has(message.id)) return;
        const selected = modeRequests.get(message.id);
        modeRequests.delete(message.id);
        if (message.error) return;
        const applied = selected ?? message.result?.modes?.currentModeId;
        if (modeId !== applied) { modeId = applied; recorded = undefined; }
      } catch { /* Not an ACP response. */ }
    },

    record(recovery: AdapterChildResume["recovery"] | undefined): void {
      if (!file || !recovery || recorded === recovery.submissionId || initialize === undefined || !session) return;
      const resume: AdapterChildResume = {
        initialize,
        load: { sessionId: recovery.acpSessionId, cwd: session.cwd, mcpServers: session.mcpServers ?? [],
          ...(session._meta !== undefined ? { _meta: session._meta } : {}) },
        ...(settings.size ? { settings: [...settings.values()] } : {}),
        ...(modeId ? { modeId } : {}),
        ...(bootstrap.resume?.recovery.submissionId === recovery.submissionId ? { continued: true } : {}),
        recovery,
      };
      const line = adapterChildLine({ ...bootstrap, v: ADAPTER_CHILD_PROTOCOL_VERSION, resume });
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) if (typeof value === "string") env[key] = value;
      const content: ResumeRecord = {
        version: RESUME_RECORD_VERSION,
        slot: bootstrap.slot,
        launch: { executable: process.execPath, args: process.argv.slice(1), cwd: process.cwd(), env },
        initialStdinBase64: Buffer.from(line).toString("base64"),
      };
      try {
        const temporary = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(content), { mode: 0o600 });
        fs.renameSync(temporary, file);
        recorded = recovery.submissionId;
      } catch (error) {
        process.stderr.write(`[adapter-child] resume record not written (${(error as NodeJS.ErrnoException).code ?? "error"}) in ${path.dirname(file)}\n`);
      }
    },

    clear(): void {
      if (!file) return;
      recorded = undefined;
      try { fs.unlinkSync(file); } catch { /* already gone */ }
    },
  };
}
