import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs, { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import Database from "better-sqlite3";
import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  ndJsonStream,
  type Client,
  type McpServer,
  type SessionConfigOption,
  type SessionConfigSelectGroup,
  type SessionConfigSelectOption,
  type SessionConfigSelectOptions,
  type SessionInfo,
} from "@agentclientprotocol/sdk";
import { asLocalAdapter, type AgentIdentity, type AgentAdapter } from "../agent-profile.js";
import { AGENT_ADAPTER_VERSION } from "../agent-profile.js";
import { manifestCatalogScope, manifestCatalogSource, readCliVersion } from "../model-catalog.js";
import { ProbeError, redactProbeText, runBoundedProbe } from "../probe-process.js";
import type { SessionSummary } from "../session-manager.js";
import { probeCopilotModelContexts, type CopilotModelContext } from "./copilot-model-limits.js";
import {
  readCopilotSessionSummaries,
  readCopilotTranscript,
  rewriteCopilotClone,
  type CopilotSessionRow,
  type CopilotTurnRow,
} from "./copilot-session-store.js";
import {
  classifyAndAttach,
  classifyWith,
  classified,
  type AdapterErrorClassification,
  type AdapterErrorKind,
  type ClassifyContext,
} from "../error-classification.js";

export function classifyCopilotError(error: unknown, agentId = "copilot"): AdapterErrorClassification {
  return classifyWith(agentId, error, matchCopilotError);
}

function matchCopilotError(ctx: ClassifyContext): AdapterErrorClassification | AdapterErrorKind | null {
  const { haystack, agentId, message } = ctx;
  if (/\bcopilot acp advertised no model config options\b/.test(haystack)) {
    return classified(agentId, "capability_absent", { details: message });
  }
  if (/\bcopilot acp default model\b/.test(haystack)) {
    return classified(agentId, "invalid_request", { details: message });
  }
  if (/\bcopilot acp (?:initialize|catalog probe) timed out\b/.test(haystack)) {
    return classified(agentId, "timeout", { details: message });
  }
  // The CLI's own error line, never a reply. It carries no status for this one.
  if (ctx.data?.copilotCliError && haystack.includes("rejected the prompt as too long")) {
    return classified(agentId, "context_length", { details: message });
  }
  return null;
}

export function copilotNoModelConfigError(agentId = "copilot"): Error & { data: Record<string, unknown> } {
  const err = new Error("copilot ACP advertised no model config options") as Error & {
    data: Record<string, unknown>;
  };
  classifyAndAttach(err, classified(agentId, "capability_absent", { details: err.message }));
  return err;
}

export interface CopilotCatalogProbeModel {
  modelId: string;
  displayName: string;
  effortChoices: string[];
  effortDefault: string;
  priceCategory: string | null;
  context?: CopilotModelContext;
}

export interface CopilotCatalogProbe {
  defaultModel: string;
  models: CopilotCatalogProbeModel[];
}

type CopilotModelProbeAttempt =
  | { kind: "selected"; row: CopilotCatalogProbeModel }
  | { kind: "not-selected"; returned: string | null };

export interface CopilotCatalogLaunch {
  cliPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

type CopilotAcpChild = ChildProcessWithoutNullStreams;
interface CopilotAcpLaunchSpec {
  executable: string;
  args: string[];
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ["pipe", "pipe", "pipe"];
  };
}

type CopilotAcpSpawn = (
  executable: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ["pipe", "pipe", "pipe"];
  }
) => CopilotAcpChild;

interface CopilotAcpProbeSession {
  connection: ClientSideConnection;
  sessionId: string;
  configOptions: SessionConfigOption[];
}

const COPILOT_MODEL_PROBE_ATTEMPTS = 3;
const COPILOT_ACP_BASE_ARGS = ["--acp"] as const;

function copilotAcpLaunchSpec(
  executable: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): CopilotAcpLaunchSpec {
  return {
    executable,
    args: [...args],
    options: { cwd, env, stdio: ["pipe", "pipe", "pipe"] },
  };
}

function flattenSelectOptions(options: SessionConfigSelectOptions): SessionConfigSelectOption[] {
  return (options as Array<SessionConfigSelectOption | SessionConfigSelectGroup>).flatMap((option) =>
    "options" in option ? option.options : [option]
  );
}

/** Copilot CLI 1.0.89 lists `auto` twice (its built-in entry and the server's).
 *  Both select the same value, so keep one, preferring the entry that carries `_meta`. */
function uniqueModelOptions(options: SessionConfigSelectOption[]): SessionConfigSelectOption[] {
  const byValue = new Map<string, SessionConfigSelectOption>();
  for (const option of options) {
    const kept = byValue.get(option.value);
    const hasMeta = (o: SessionConfigSelectOption) => Boolean((o as { _meta?: unknown })._meta);
    if (!kept || (!hasMeta(kept) && hasMeta(option))) byValue.set(option.value, option);
  }
  return [...byValue.values()];
}

function catalogConfigOptions(value: unknown): SessionConfigOption[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is SessionConfigOption =>
        Boolean(entry && typeof entry === "object" && "id" in entry))
    : [];
}

function selectOption(options: SessionConfigOption[], id: string): Extract<SessionConfigOption, { type: "select" }> | undefined {
  const option = options.find((entry) => entry.id === id);
  return option?.type === "select" ? option : undefined;
}

function copilotPriceCategory(option: SessionConfigSelectOption): string | null {
  const meta = (option as SessionConfigSelectOption & { _meta?: Record<string, unknown> })._meta;
  return typeof meta?.copilotPriceCategory === "string" ? meta.copilotPriceCategory : null;
}

function abortReason(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(fallback);
}

async function withProbeSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortReason(signal, "copilot ACP probe aborted");
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortReason(signal, "copilot ACP probe aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function waitForProbeRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw abortReason(signal, "copilot ACP catalog probe aborted");
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(abortReason(signal, "copilot ACP catalog probe aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function runCopilotAcpConnection<T>(opts: {
  cliPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  cleanupTimeoutMs: number;
  signal?: AbortSignal;
  label: string;
  spawnProcess?: CopilotAcpSpawn;
  inspect: (
    connection: ClientSideConnection,
    run: <R>(work: Promise<R>, message: string) => Promise<R>,
    closeSessionOnExit: (sessionId: string) => void,
  ) => Promise<T>;
}): Promise<T> {
  const launch = copilotAcpLaunchSpec(opts.cliPath, opts.args, opts.cwd, opts.env);
  return runBoundedProbe({
    executable: launch.executable,
    args: launch.args,
    cwd: launch.options.cwd,
    env: launch.options.env,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    killGraceMs: opts.cleanupTimeoutMs,
    finalizeDeadlineMs: opts.cleanupTimeoutMs,
    label: opts.label,
    ...(opts.spawnProcess
      ? { spawnOverride: () => opts.spawnProcess!(launch.executable, launch.args, launch.options) }
      : {}),
    run: async (handle) => {
      let sessionId: string | undefined;
      const connection = new ClientSideConnection(
        () => ({
          async requestPermission(request) {
            const option = request.options.find((entry) => entry.kind?.startsWith("allow_"));
            return option
              ? { outcome: { outcome: "selected" as const, optionId: option.optionId } }
              : { outcome: { outcome: "cancelled" as const } };
          },
          async sessionUpdate() {},
        } satisfies Client),
        ndJsonStream(
          Writable.toWeb(handle.stdin) as unknown as WritableStream<Uint8Array>,
          Readable.toWeb(handle.stdout) as unknown as ReadableStream<Uint8Array>
        )
      );
      handle.onClose(async (signal) => {
        if (sessionId) {
          await withProbeSignal(connection.closeSession({ sessionId }), signal);
        }
      }, "session");
      handle.onClose(async (signal) => {
        handle.stdin.destroy();
        handle.stdout.destroy();
        await withProbeSignal(connection.closed, signal);
      }, "connection");
      const run = <R>(work: Promise<R>, _message: string): Promise<R> =>
        withProbeSignal(work, handle.signal);
      await run(
        connection.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        }),
        "copilot ACP initialize timed out"
      );
      return await opts.inspect(connection, run, id => { sessionId = id; });
    },
  });
}

async function runCopilotAcpProbeSession<T>(opts: Omit<
  Parameters<typeof runCopilotAcpConnection<T>>[0], "inspect" | "label"
> & {
  inspect: (
    session: CopilotAcpProbeSession,
    run: <R>(work: Promise<R>, message: string) => Promise<R>
  ) => Promise<T>;
}): Promise<T> {
  return runCopilotAcpConnection({
    ...opts,
    label: "copilot ACP catalog probe",
    inspect: async (connection, run, closeSessionOnExit) => {
      const session = await run(
        connection.newSession({ cwd: opts.cwd, mcpServers: [] }),
        "copilot ACP session/new timed out"
      );
      closeSessionOnExit(session.sessionId);
      return opts.inspect({
        connection,
        sessionId: session.sessionId,
        configOptions: catalogConfigOptions(session.configOptions),
      }, run);
    },
  });
}

/** Enumerate persisted sessions without creating a session or prompting a model. */
export async function listCopilotAcpSessions(options: CopilotCatalogLaunch & {
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
  spawnProcess?: CopilotAcpSpawn;
}): Promise<SessionInfo[]> {
  return runCopilotAcpConnection({
    ...options,
    timeoutMs: options.timeoutMs ?? 45_000,
    cleanupTimeoutMs: options.cleanupTimeoutMs ?? 1_000,
    label: "copilot ACP session list",
    inspect: async (connection, run) => {
      const sessions: SessionInfo[] = [];
      let cursor: string | undefined;
      do {
        const page = await run(
          connection.listSessions({ cwd: options.cwd, ...(cursor ? { cursor } : {}) }),
          "copilot ACP session/list timed out"
        );
        sessions.push(...page.sessions);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return sessions;
    },
  });
}

/** Adapter-owned ACP collector with one fresh process/session per model. */
export async function probeCopilotCatalog(options: {
  cliPath?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  cliVersion?: string;
  timeoutMs?: number;
  overallTimeoutMs?: number;
  cleanupTimeoutMs?: number;
  /** Test seam proving probe scheduling order cannot affect normalized output. */
  probeOrder?: "forward" | "reverse";
  /** Test seam; production always uses node:child_process spawn. */
  spawnProcess?: CopilotAcpSpawn;
} = {}): Promise<CopilotCatalogProbe> {
  const cliPath = options.cliPath ?? "copilot";
  const args = options.args ? [...options.args] : [...COPILOT_ACP_BASE_ARGS];
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 1_000;
  const controller = new AbortController();
  const overallTimeoutMs = options.overallTimeoutMs ?? 180_000;
  const overallTimer = setTimeout(() => {
    controller.abort(new Error(`copilot ACP catalog probe timed out after ${overallTimeoutMs}ms`));
  }, Math.max(1, overallTimeoutMs));
  overallTimer.unref?.();
  const spawnProcess = options.spawnProcess;
  try {
    const discovery = await runCopilotAcpProbeSession({
      cliPath, args, cwd, env, timeoutMs, cleanupTimeoutMs,
      signal: controller.signal,
      spawnProcess,
      inspect: async (session) => {
        const modelSelect = selectOption(session.configOptions, "model");
        const models = modelSelect ? flattenSelectOptions(modelSelect.options) : [];
        return { defaultModel: modelSelect?.currentValue ?? "", models };
      },
    });
    const models = uniqueModelOptions(discovery.models);
    if (!models.length) throw copilotNoModelConfigError();
    if (!models.some((model) => model.value === discovery.defaultModel)) {
      throw new Error(
        `copilot ACP default model ${JSON.stringify(discovery.defaultModel)} is not in its model list`
      );
    }
    const indices = models.map((_model, index) => index);
    if (options.probeOrder === "reverse") indices.reverse();
    const rows: Array<CopilotCatalogProbeModel | undefined> = new Array(models.length);
    // Copilot's configured credential scope contains mutable selection state
    // shared even by separate CLI processes. Keep exactly one model probe in
    // flight while giving every attempt its own fresh process and ACP session.
    // Two bounded fresh retries cover the CLI's occasional failure to
    // acknowledge an advertised model immediately after session creation.
    for (const index of indices) {
      const model = models[index]!;
      let lastError: unknown;
      for (let attempt = 1; attempt <= COPILOT_MODEL_PROBE_ATTEMPTS; attempt += 1) {
        try {
          const result = await runCopilotAcpProbeSession<CopilotModelProbeAttempt>({
            cliPath, args, cwd, env, timeoutMs, cleanupTimeoutMs,
            signal: controller.signal,
            spawnProcess,
            inspect: async (session, run) => {
              let responseOptions = session.configOptions;
              const initialModel = selectOption(responseOptions, "model");
              if (initialModel?.currentValue !== model.value) {
                const response = await run(
                  session.connection.setSessionConfigOption({
                    sessionId: session.sessionId,
                    configId: "model",
                    value: model.value,
                  }),
                  `copilot ACP model probe timed out for ${model.value}`
                );
                responseOptions = catalogConfigOptions(response.configOptions);
              }
              const selectedModel = selectOption(responseOptions, "model");
              if (selectedModel?.currentValue !== model.value) {
                return {
                  kind: "not-selected",
                  returned: selectedModel?.currentValue ?? null,
                };
              }
              const effort = selectOption(responseOptions, "reasoning_effort");
              const effortChoices = effort
                ? flattenSelectOptions(effort.options).map((entry) => entry.value)
                : [];
              if (effort && !effortChoices.length) {
                throw new Error(`copilot ACP advertised an empty effort list for ${model.value}`);
              }
              return {
                kind: "selected",
                row: {
                  modelId: model.value,
                  displayName: model.name,
                  effortChoices,
                  effortDefault: effort?.currentValue && effortChoices.includes(effort.currentValue)
                    ? effort.currentValue
                    : "default",
                  priceCategory: copilotPriceCategory(model),
                },
              };
            },
          });
          if (result.kind === "not-selected") {
            lastError = new Error(
              `copilot ACP model probe did not select ${JSON.stringify(model.value)} ` +
              `(returned ${JSON.stringify(result.returned)})`
            );
            if (attempt < COPILOT_MODEL_PROBE_ATTEMPTS) {
              await waitForProbeRetry(attempt * 1_000, controller.signal);
              continue;
            }
            break;
          }
          rows[index] = result.row;
          break;
        } catch (error) {
          lastError = error;
          break;
        }
      }
      if (!rows[index]) {
        if (lastError instanceof ProbeError && lastError.code === "not_reaped") throw lastError;
        const detail = redactProbeText(
          lastError instanceof Error ? lastError.message : String(lastError),
          env
        );
        const modelLabel = redactProbeText(model.value, env);
        throw new Error(`copilot ACP model probe failed for ${modelLabel}: ${detail}`);
      }
    }
    if (controller.signal.aborted) {
      throw abortReason(controller.signal, "copilot ACP catalog probe aborted");
    }
    if (rows.some((row) => !row)) {
      throw new Error("copilot ACP catalog probe ended with partial model results");
    }
    let contexts = new Map<string, CopilotModelContext>();
    try {
      contexts = await probeCopilotModelContexts({
        cliPath, args, cwd, env, timeoutMs, cleanupTimeoutMs, signal: controller.signal,
        requestedTier: copilotRequestedContextTier(args), spawnProcess,
      });
    } catch (error) {
      if (controller.signal.aborted || (error instanceof ProbeError && error.code === "cancelled") ||
          (error instanceof Error && error.name === "AbortError")) throw error;
      console.warn(JSON.stringify({
        level: 40, host: os.hostname(), cliVersion: options.cliVersion ?? "unknown",
        error: redactProbeText(error instanceof Error ? error.message : String(error), env),
        msg: "Copilot model limits unavailable; keeping ACP catalog",
      }));
    }
    return {
      defaultModel: discovery.defaultModel,
      models: (rows as CopilotCatalogProbeModel[]).map(model => ({
        ...model, ...(contexts.has(model.modelId) ? { context: contexts.get(model.modelId)! } : {}),
      })),
    };
  } catch (error) {
    if (controller.signal.aborted && (!(error instanceof ProbeError) || error.code === "cancelled")) {
      throw abortReason(controller.signal, "copilot ACP catalog probe aborted");
    }
    throw error;
  } finally {
    clearTimeout(overallTimer);
  }
}

/**
 * Catalog probes only list models, so they start no MCP servers. Otherwise
 * every probe process (one per model) launches the profile's MCP servers:
 * 101s instead of 79s for a 30-model catalog, and a user server launched via
 * `xvfb-run` leaked one orphaned X display per process (#622). Live sessions
 * keep their MCP servers; only the probe launch changes.
 */
export function copilotProbeMcpArgs(configDir: string | undefined, env: NodeJS.ProcessEnv): string[] {
  const dir = configDir ?? path.join(env.HOME?.trim() || os.homedir(), ".copilot");
  let names: string[] = [];
  try {
    const config = JSON.parse(fs.readFileSync(path.join(dir, "mcp-config.json"), "utf8")) as { mcpServers?: Record<string, unknown> };
    names = Object.keys(config.mcpServers ?? {});
  } catch {
    // No readable user MCP config: nothing of the user's to disable.
  }
  return ["--disable-builtin-mcps", ...names.flatMap((name) => ["--disable-mcp-server", name])];
}

/** Read the actual launch selection without claiming ACP acknowledged it (#4275). */
export function copilotRequestedContextTier(args: readonly string[]): string | undefined {
  let tier: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const value = args[i] === "--context" ? args[++i]
      : args[i]?.startsWith("--context=") ? args[i]!.slice(10) : undefined;
    // Only the CLI's public enum is attributable; malformed flags must not become observed tiers.
    if (value === "default" || value === "long_context") tier = value;
  }
  return tier;
}

/**
 * GitHub Copilot CLI as an ACP server (`copilot --acp`).
 *
 * Start the ACP server with `--allow-all` so the bot can run end-to-end
 * without needing a permission UI. (The agent will still call
 * `session/request_permission`; we auto-approve those — see AgentRuntime.)
 *
 * Copilot ignores the `mcpServers` field on ACP `session/new` and only
 * loads MCP servers from `~/.copilot/mcp-config.json` plus anything
 * passed via `--additional-mcp-config`. So we translate our global
 * McpServer[] into Copilot's expected JSON shape and inject it at spawn.
 *
 * Multi-account: pass a custom `configDir` (and a unique `id` /
 * `displayName`) to register a second Copilot profile pointed at a
 * different `--config-dir`. Each config dir holds its own auth state,
 * MCP config, and session history, so the two profiles act as fully
 * isolated CLIs sharing one binary.
 */
export function makeCopilotProfile(opts: {
  /** Profile id. Defaults to "copilot". Must be unique across registered profiles. */
  id?: string;
  /** Display name shown in pickers / status. Defaults to "GitHub Copilot". */
  displayName?: string;
  cliPath?: string;
  /** Exact ACP argv prefix used by this configured Copilot runtime. */
  acpArgs?: string[];
  /** Spawn cwd shared by runtime sessions and catalog probes. */
  cwd?: string;
  /** Base environment shared by runtime sessions and catalog probes. */
  environment?: NodeJS.ProcessEnv;
  /** Secret-safe identity for the authenticated catalog scope. */
  credentialProfile?: string;
  defaultModel: string;
  mcpServers?: McpServer[];
  /**
   * Override Copilot's config directory (auth, MCP config, session state).
   * When set, spawn args include `--config-dir <dir>` and `whoami()` reads
   * `<dir>/config.json`. When omitted, the CLI uses its default (~/.copilot).
   */
  configDir?: string;
  /** Test/embedding seam; production probes the profile's ACP process. */
  catalogProbe?: (launch: CopilotCatalogLaunch) => Promise<CopilotCatalogProbe>;
  /** Test/embedding seam; production lists through the profile's ACP process. */
  sessionList?: (launch: CopilotCatalogLaunch) => Promise<SessionInfo[]>;
}): AgentAdapter {
  const cli = opts.cliPath?.trim() || "copilot";
  const acpArgs = opts.acpArgs ? [...opts.acpArgs] : [...COPILOT_ACP_BASE_ARGS];
  const globalMcpServers = opts.mcpServers ?? [];
  const configDir = opts.configDir?.trim() || undefined;
  const runtimeCwd = opts.cwd ?? process.cwd();
  const credentialProfile = opts.credentialProfile?.trim() || configDir || "default";

  const catalogIdentity = { provider: "github-copilot", credentialProfile };
  let identityCache: AgentIdentity | null = null;

  const probeEnvironment = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...(opts.environment ?? process.env) };
    if (configDir) {
      const token = readCopilotTokenSync(configDir);
      if (token) env.COPILOT_GITHUB_TOKEN = token;
    }
    return env;
  };

  const profileId = opts.id ?? "copilot";
  return asLocalAdapter({
    id: profileId,
    harness: "copilot", provider: catalogIdentity.provider,
    account: { provenance: "configured-context" },
    displayName: opts.displayName ?? "GitHub Copilot",
    defaultModel: opts.defaultModel,
    requestedContextTier: copilotRequestedContextTier(acpArgs),
    catalog: {
      scope: () => manifestCatalogScope(catalogIdentity),
      async fetch() {
        const env = probeEnvironment();
        const catalogLaunch: CopilotCatalogLaunch = {
          cliPath: cli,
          args: [...acpArgs, ...copilotProbeMcpArgs(configDir, env)],
          cwd: runtimeCwd,
          env,
        };
        const cliVersion = await readCliVersion(cli, ["--version"], { cwd: runtimeCwd, env });
        const probe = opts.catalogProbe
          ? await opts.catalogProbe(catalogLaunch)
          : await probeCopilotCatalog({ ...catalogLaunch, cliVersion });
        const candidate = await manifestCatalogSource({
          ...catalogIdentity,
          defaultModel: probe.defaultModel || opts.defaultModel,
          models: () => probe.models.map((model) => ({
            modelId: model.modelId,
            name: model.displayName,
            pricingCategory: model.priceCategory,
            ...(model.context ? {
              context: model.context,
              evidence: [{
                kind: "live-observation" as const,
                source: "copilot-sdk-models-list",
                resolvedModel: model.modelId,
                context: { ...model.context, method: `provider-reported-${copilotRequestedContextTier(acpArgs) ?? "default"}` },
              }],
            } : {}),
            effort: {
              mechanism: model.effortChoices.length ? "configOption" : "none",
              ...(model.effortChoices.length ? { configId: "reasoning_effort" } : {}),
              // Default leaves Copilot's effort unchanged, rather than pinning
              // the current ACP value through a potentially unsupported setter.
              choices: ["default", ...model.effortChoices.filter(choice => choice !== "default")],
              selectionDefault: "default",
            },
          })),
          adapterVersion: AGENT_ADAPTER_VERSION,
          applicationMode: "live",
          source: "copilot-acp-config-options",
        }).fetch();
        candidate.cliVersion = cliVersion;
        candidate.sourceVersion = `acp/${PROTOCOL_VERSION}`;
        return candidate;
      },
    },
    configDir,
    mcpServersAtSpawn: true,
    // Copilot exposes reasoning effort as an ACP config option (verified via
    // `copilot --acp` v1.0.80: configOptions[id=reasoning_effort],
    // low|medium|high|xhigh|max, default medium).
    // Applied post-session-create via setSessionConfigOption (AgentRuntime).
    effort: {
      mechanism: "configOption",
      configId: "reasoning_effort",
      levels: ["low", "medium", "high", "xhigh", "max"],
    },
    sessionMetaCodec: "unknown",
    errorClassifier: "copilot",
    classifyError(error: unknown) {
      return classifyAndAttach(error, classifyCopilotError(error, profileId));
    },
    spawn(
      _modelOverride?: string,
      _effortOverride?: string,
      sessionMcpServers?: McpServer[],
      slot?: { cwd?: string; env?: NodeJS.ProcessEnv },
    ) {
      // Model and effort are ACP config options after session create, not CLI
      // flags. The slot's cwd and env are process-start facts: Copilot resolves
      // the repo from the process cwd, and a slot may carry its own GH_TOKEN.
      const cwd = slot?.cwd || runtimeCwd;
      const env = probeEnvironment();
      if (slot?.env) Object.assign(env, slot.env);
      const launch = copilotAcpLaunchSpec(cli, acpArgs, cwd, env);
      const args = launch.args;
      // Copilot ignores ACP session/new + session/load `mcpServers`. Supply the
      // runtime-specific seam-MCP URL/token when the ACP *process* starts so a
      // resumed session after redeploy retains its coordination tools.
      const additionalMcpJson = buildCopilotMcpConfigJson(
        mergeCopilotMcpServers(globalMcpServers, sessionMcpServers ?? [])
      );
      if (additionalMcpJson) {
        args.push("--additional-mcp-config", additionalMcpJson);
      }
      // --config-dir is not a supported CLI flag. The same credential-scoped
      // environment is used by runtime spawn and catalog collection.
      return spawn(launch.executable, args, {
        ...launch.options,
        detached: true,
      });
    },
    async whoami() {
      // Only a found account is kept: someone can sign in at any time.
      identityCache ??= await readCopilotIdentity(configDir);
      return identityCache;
    },
    sessionManager: {
      async listSessions(cwd: string): Promise<SessionSummary[]> {
        const env = probeEnvironment();
        const launch = { cliPath: cli, args: [...acpArgs, ...copilotProbeMcpArgs(configDir, env)], cwd, env };
        const sessions = await (opts.sessionList ?? listCopilotAcpSessions)(launch);
        const dir = configDir ?? path.join(env.HOME || os.homedir(), ".copilot");
        return readCopilotSessionSummaries(dir, cwd, sessions, path.resolve(env.DATA_DIR ?? "./data", "seam.db"));
      },

      async cloneSession(cwd: string, oldSessionId: string, newSessionId: string): Promise<void> {
        const dir = configDir ?? path.join(process.env.HOME ?? "", ".copilot");
        const dbPath = path.join(dir, "session-store.db");
        const sessionStateDir = path.join(dir, "session-state");
        const newSubDir = path.join(sessionStateDir, newSessionId);
        let insertedSession = false;
        let insertedTurns = false;
        let copyingNative = false;

        const db = new Database(dbPath);
        try {
          const sessionRow = db.prepare("SELECT * FROM sessions WHERE id = ?").get(oldSessionId) as CopilotSessionRow | undefined;
          if (sessionRow) {
            const nowIso = new Date().toISOString();
            db.prepare(`
              INSERT INTO sessions (id, cwd, repository, host_type, branch, summary, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              newSessionId,
              cwd,
              sessionRow.repository,
              sessionRow.host_type,
              sessionRow.branch,
              sessionRow.summary,
              nowIso,
              nowIso
            );
            insertedSession = true;
          }

          const turns = db.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY turn_index ASC").all(oldSessionId) as CopilotTurnRow[];
          const insertTurn = db.prepare(`
            INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp)
            VALUES (?, ?, ?, ?, ?)
          `);
          for (const turn of turns) {
            insertTurn.run(
              newSessionId,
              turn.turn_index,
              turn.user_message,
              turn.assistant_response,
              turn.timestamp
            );
            insertedTurns = true;
          }

          const oldSubDir = path.join(sessionStateDir, oldSessionId);
          let stat: fs.Stats;
          try {
            stat = await fsp.stat(oldSubDir);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw error;
          }
          if (stat.isDirectory()) {
            copyingNative = true;
            await fsp.mkdir(newSubDir, { recursive: true });
            await fsp.cp(oldSubDir, newSubDir, { recursive: true });
            await rewriteCopilotClone(oldSubDir, newSubDir, newSessionId, cwd);
          }
        } catch (error) {
          const cleanupErrors: unknown[] = [];
          if (copyingNative) {
            try { await fsp.rm(newSubDir, { recursive: true, force: true }); }
            catch (cleanupError) { cleanupErrors.push(cleanupError); }
          }
          if (insertedSession || insertedTurns) {
            try {
              db.transaction(() => {
                if (insertedTurns) db.prepare("DELETE FROM turns WHERE session_id = ?").run(newSessionId);
                if (insertedSession) db.prepare("DELETE FROM sessions WHERE id = ?").run(newSessionId);
              })();
            } catch (cleanupError) { cleanupErrors.push(cleanupError); }
          }
          if (cleanupErrors.length) {
            throw new AggregateError([error, ...cleanupErrors], error instanceof Error ? error.message : String(error), { cause: error });
          }
          throw error;
        } finally {
          db.close();
        }
      },

      async deleteSession(cwd: string, sessionId: string): Promise<void> {
        const dir = configDir ?? path.join(process.env.HOME ?? "", ".copilot");
        const dbPath = path.join(dir, "session-store.db");
        const sessionStateDir = path.join(dir, "session-state");

        const db = new Database(dbPath);
        try {
          db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
          db.prepare("DELETE FROM turns WHERE session_id = ?").run(sessionId);
          try {
            db.prepare("DELETE FROM search_index_content WHERE c1 = ?").run(sessionId);
          } catch {
            // ignore
          }
        } finally {
          db.close();
        }

        const subDir = path.join(sessionStateDir, sessionId);
        try {
          await fsp.rm(subDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      },

      async getTranscript(cwd: string, sessionId: string): Promise<string> {
        const env = probeEnvironment();
        const dir = configDir ?? path.join(env.HOME || os.homedir(), ".copilot");
        return readCopilotTranscript(dir, sessionId);
      }
    },
  });
}

/**
 * Synchronously read the OAuth token for the last logged-in user from a
 * Copilot config.json. Used at spawn time to inject COPILOT_GITHUB_TOKEN.
 * Returns undefined on any failure.
 */
function readCopilotTokenSync(configDir: string): string | undefined {
  const file = path.join(configDir, "config.json");
  try {
    const parsed = parseCopilotConfig(fs.readFileSync(file, "utf8")) as {
      lastLoggedInUser?: { host?: string; login?: string };
      copilotTokens?: Record<string, string>;
    };
    const u = parsed.lastLoggedInUser;
    if (!u?.host || !u?.login) return undefined;
    const key = `${u.host}:${u.login}`;
    return parsed.copilotTokens?.[key];
  } catch {
    return undefined;
  }
}

/** Copilot's `config.json` opens with `//` lines. Only whole lines: values hold URLs. */
function parseCopilotConfig(raw: string): unknown {
  return JSON.parse(raw.replace(/^[ \t]*\/\/.*$/gm, ""));
}

/**
 * Read GitHub login from Copilot's `config.json`. Null means no file or no
 * logged-in user; a file that can't be read throws.
 */
async function readCopilotIdentity(
  configDir: string | undefined
): Promise<AgentIdentity | null> {
  const dir = configDir ?? path.join(process.env.HOME ?? "", ".copilot");
  const unreadable = (why: string) => new Error(`Couldn't read the Copilot account: config.json ${why}.`);
  let raw: string;
  try {
    raw = await fsp.readFile(path.join(dir, "config.json"), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw unreadable(`could not be opened (${code})`);
  }
  let parsed: {
    lastLoggedInUser?: { login?: string; host?: string };
    loggedInUsers?: Array<{ login?: string; host?: string }>;
  } | null;
  try {
    parsed = parseCopilotConfig(raw) as typeof parsed;
  } catch {
    // The parser's own message quotes the file, which holds tokens.
    throw unreadable("is not valid JSON");
  }
  const u = parsed?.lastLoggedInUser ?? parsed?.loggedInUsers?.[0];
  if (!u?.login) return null;
  return u.host ? { login: u.login, host: u.host } : { login: u.login };
}

export interface CopilotQuotaSnapshot {
  unlimited: boolean;
  entitlement: number;
  remaining: number;
  percentRemaining: number;
  overagePermitted: boolean;
  overageCount: number;
}

export interface CopilotUsageData {
  login: string | null;
  plan: string | null;
  org: string | null;
  quotaResetAt: string | null;
  chat: CopilotQuotaSnapshot | null;
  completions: CopilotQuotaSnapshot | null;
  premiumInteractions: CopilotQuotaSnapshot | null;
}

/**
 * Fetches Copilot plan and quota data from GitHub's internal user endpoint.
 * Uses the OAuth token stored in config.json. Returns what it can on failure.
 */
export async function fetchCopilotUsage(
  configDir?: string,
  signal?: AbortSignal
): Promise<CopilotUsageData> {
  const dir = configDir?.trim() || path.join(process.env.HOME ?? "", ".copilot");
  const result: CopilotUsageData = {
    login: null,
    plan: null,
    org: null,
    quotaResetAt: null,
    chat: null,
    completions: null,
    premiumInteractions: null,
  };
  // Usage still has the token and the API's own login when the file can't be read.
  const identity = await readCopilotIdentity(configDir).catch(() => null);
  if (identity?.login) result.login = identity.login;
  const token = readCopilotTokenSync(dir);
  if (!token) return result;
  try {
    const res = await fetch("https://api.github.com/copilot_internal/user", {
      headers: { Authorization: `token ${token}`, Accept: "application/json" },
      ...(signal ? { signal } : {}),
    });
    if (res.ok) {
      const body = (await res.json()) as Record<string, unknown>;
      result.login = (body.login as string | undefined) ?? result.login;
      result.plan = (body.copilot_plan as string | undefined) ?? null;
      result.quotaResetAt = (body.quota_reset_date_utc as string | undefined) ?? null;
      const orgs = body.organization_list as Array<{ name?: string; login?: string }> | undefined;
      if (orgs && orgs.length > 0) result.org = orgs[0]?.name ?? orgs[0]?.login ?? null;
      const snaps = body.quota_snapshots as Record<string, unknown> | undefined;
      if (snaps) {
        result.chat = parseQuota(snaps.chat);
        result.completions = parseQuota(snaps.completions);
        result.premiumInteractions = parseQuota(snaps.premium_interactions);
      }
    }
  } catch (err) {
    // #307: this check releases the timed-out fetch owner; deleting it makes a
    // later refresh rejoin or overlap a body read that ignored its deadline.
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : err;
    /* return what we have */
  }
  return result;
}

function parseQuota(raw: unknown): CopilotQuotaSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  return {
    unlimited: r.unlimited === true,
    entitlement: typeof r.entitlement === "number" ? r.entitlement : 0,
    remaining: typeof r.remaining === "number" ? r.remaining : 0,
    percentRemaining: typeof r.percent_remaining === "number" ? r.percent_remaining : 0,
    overagePermitted: r.overage_permitted === true,
    overageCount: typeof r.overage_count === "number" ? r.overage_count : 0,
  };
}

/**
 * Translate our generic ACP McpServer[] into Copilot's expected
 * `{mcpServers: {name: {...}}}` JSON. Returns undefined when the list
 * is empty so we don't pass an empty `--additional-mcp-config` flag.
 */
export function mergeCopilotMcpServers(
  globalServers: readonly McpServer[],
  sessionServers: readonly McpServer[]
): McpServer[] {
  const byName = new Map<string, McpServer>();
  for (const server of globalServers) byName.set(server.name, server);
  for (const server of sessionServers) byName.set(server.name, server);
  return [...byName.values()];
}

export function buildCopilotMcpConfigJson(servers: McpServer[]): string | undefined {
  if (servers.length === 0) return undefined;

  const map: Record<string, unknown> = {};
  for (const s of servers) {
    // The ACP McpServer union is discriminated by `type` (http/sse) or
    // is the bare stdio variant (no type). We pass through the same
    // shape Copilot's mcp-config.json uses.
    if ("type" in s && (s.type === "http" || s.type === "sse")) {
      const remote = s as McpServer & {
        name: string;
        headers?: Array<{ name: string; value: string }>;
      };
      const { name, headers, ...rest } = remote;
      const headerMap: Record<string, string> = {};
      for (const header of headers ?? []) headerMap[header.name] = header.value;
      map[name] = {
        ...rest,
        // Copilot CLI 1.0.80/1.0.81 can drop the namespace when replaying a
        // deferred MCP function_call, permanently wedging the resumed session
        // with a 400. Keep Seam's coordination tools eager; other MCP servers
        // retain Copilot's normal tool-search behavior.
        ...(name === "seam-mcp" ? { deferTools: "never" } : {}),
        ...(Object.keys(headerMap).length > 0 ? { headers: headerMap } : {}),
      };
    } else {
      // Stdio
      const stdio = s as McpServer & {
        name: string;
        command: string;
        args: string[];
        env?: Array<{ name: string; value: string }>;
      };
      const env: Record<string, string> = {};
      for (const v of stdio.env ?? []) env[v.name] = v.value;
      map[stdio.name] = {
        type: "stdio",
        command: stdio.command,
        args: stdio.args,
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    }
  }
  return JSON.stringify({ mcpServers: map });
}
