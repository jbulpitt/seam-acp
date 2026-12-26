import { spawn } from "node:child_process";
import fs, { promises as fsp } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { McpServer } from "@agentclientprotocol/sdk";
import {
  asLocalAdapter,
  AGENT_ADAPTER_VERSION,
  type AdapterModel,
  type AgentIdentity,
  type AgentAdapter,
} from "../agent-profile.js";
import { manifestCatalogScope, manifestCatalogSource, readCliVersion } from "../model-catalog.js";
import {
  CLAUDE_VERIFIED_OVERLAY,
  CLAUDE_VERIFIED_OVERLAY_VERSION,
  ANTHROPIC_MODELS_API_VERSION,
  claudeCredentialScope,
  fetchAnthropicModelsApi,
  mergeAnthropicApiCatalogModels,
  mergeClaudeCatalogModels,
  probeClaudeCatalog,
  resolveClaudeDefaultModel,
  type ClaudeCatalogProbe,
} from "./claude-catalog.js";
import { claudeProjectSlug } from "../claude-project-slug.js";
import type { SessionSummary, SessionSummaryLine } from "../session-manager.js";
import { CLAUDE_FAST_MODE } from "../fast-mode.js";
import { redactProbeText } from "../probe-process.js";
import { classifySessionFailure } from "../session-failure.js";
import {
  classifyAndAttach,
  classifyWith,
  classifySharedRuntimeError,
  classified,
  isAdapterErrorKind,
  httpStatusOf,
  type AdapterErrorClassification,
  type AdapterErrorKind,
  type ClassifyContext,
} from "../error-classification.js";

/**
 * Claude ACP already attaches `data.errorKind` for some failures (observed:
 * `authentication_failed`, `server_error`). Map those onto the Seam taxonomy
 * so the orchestrator's `data.errorKind === "rate_limit"` check is a live
 * field rather than dead code. Distinctive journal signatures override the
 * ACP kind: Claude labelled a refresh-contention failure `server_error`.
 */
const CLAUDE_ACP_KIND: Record<string, AdapterErrorKind> = {
  authentication_failed: "auth_required",
  oauth_org_not_allowed: "auth_required",
  billing_error: "quota_exhausted",
  account_on_hold: "quota_exhausted",
  rate_limit: "rate_limit",
  rate_limited: "rate_limit",
  overloaded: "overloaded",
  invalid_request: "invalid_request",
  model_not_found: "model_not_found",
  max_output_tokens: "context_length",
  server_error: "server_error",
  worker_shutdown: "agent_exit",
  transport_lost: "connection_closed",
  no_result: "protocol_error",
  auth_required: "auth_required",
  quota_exhausted: "quota_exhausted",
  budget_exhausted: "quota_exhausted",
  context_exhausted: "context_length",
  provider_error: "server_error",
  bad_request: "invalid_request",
};

export function classifyClaudeError(error: unknown, agentId = "claude"): AdapterErrorClassification {
  return classifyWith(agentId, error, matchClaudeError);
}

function matchClaudeError(ctx: ClassifyContext): AdapterErrorClassification | AdapterErrorKind | null {
  const { haystack, agentId, message, data } = ctx;

  // Journal 2026-09-13: "Failed to refresh OAuth token: another Claude Code
  // process is refreshing it or exited mid-refresh". ACP labelled this
  // `server_error`. Matching "refresh" or "OAuth" alone would also catch a
  // revoked token; the distinctive phrase is the contention signature.
  if (/\banother claude code process is refreshing it\b/.test(haystack)) {
    return classified(agentId, "auth_contention", { details: message, sourceKind: sourceKindOf(data) });
  }
  // Journal 2026-09-13/15: "Failed to authenticate: OAuth session expired and
  // could not be refreshed". ACP kind was `authentication_failed`.
  if (/\boauth session expired and could not be refreshed\b/.test(haystack)) {
    return classified(agentId, "auth_expired", { details: message, sourceKind: sourceKindOf(data) });
  }
  // Wording the orchestrator already retries; produce `rate_limit` so that
  // check reads a field. Not observed in the current journal window.
  if (/\btemporarily limiting requests\b/.test(haystack) || /(?:^|[·.]\s*)rate limited\b/.test(haystack)) {
    return classified(agentId, "rate_limit", { details: message, sourceKind: sourceKindOf(data) });
  }
  if (/\bdimension limit for many-image\b/.test(haystack) || /\bexceeds the dimension limit\b/.test(haystack)) {
    return classified(agentId, "context_length", { details: message });
  }
  if (/\bclaude-agent-acp advertised (?:no model config option|an empty model list)\b/.test(haystack)) {
    return classified(agentId, "capability_absent", { details: message });
  }

  const acpKind = typeof data?.errorKind === "string" ? data.errorKind : null;
  if (httpStatusOf(ctx) === 529) return classified(agentId, "overloaded", { details: message, sourceKind: acpKind ?? "529" });
  // The wrapper calls most rejected requests a retryable provider error. A more
  // specific label, such as billing or sign-in, still wins.
  if (((acpKind ? CLAUDE_ACP_KIND[acpKind] : classifySessionFailure(ctx)) ?? "server_error") === "server_error") {
    if (/^prompt is too long\b/i.test(message)) return classified(agentId, "context_length", { details: message });
    if (/^api error: (400\b|an? [\w ]+ in the conversation could not be processed)/i.test(message)) {
      return classified(agentId, "invalid_request", { details: message });
    }
  }
  if (acpKind && CLAUDE_ACP_KIND[acpKind]) {
    const mapped = CLAUDE_ACP_KIND[acpKind]!;
    return classified(agentId, mapped, { details: message, sourceKind: acpKind });
  }
  if (acpKind && isAdapterErrorKind(acpKind) && acpKind !== "unclassified") {
    return classified(agentId, acpKind, { details: message, sourceKind: acpKind });
  }
  const session = /^Resource not found: ([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/.exec(message);
  if (ctx.errorCode === -32002 && session && session[0] === message
      && (!data || !("uri" in data) || data.uri === session[1])) {
    return classifySharedRuntimeError(ctx)
      ?? classified(agentId, "session_gone", { details: message });
  }
  return null;
}

function sourceKindOf(data: Record<string, unknown> | null): string | undefined {
  return typeof data?.errorKind === "string" && data.errorKind ? data.errorKind : undefined;
}

export function claudeNoModelConfigError(agentId = "claude"): Error {
  const err = new Error("claude-agent-acp advertised no model config option");
  classifyAndAttach(err, classified(agentId, "capability_absent", { details: err.message }));
  return err;
}

async function resolveProjectDir(claudeDir: string, cwd: string): Promise<string> {
  // Claude Code names the folder after its process cwd, which has symlinks resolved.
  const real = await fsp.realpath(cwd).catch(() => cwd);
  const name = claudeProjectSlug(process.platform === "darwin" ? real.normalize("NFC") : real);
  return path.join(claudeDir, "projects", name);
}

/**
 * Anthropic Claude Code as an ACP server, via the official adapter
 * `@agentclientprotocol/claude-agent-acp` (binary `claude-agent-acp`).
 *
 * Setup on the host (one-time):
 *   npm i -g @anthropic-ai/claude-code @agentclientprotocol/claude-agent-acp
 *   claude /login          # complete the OAuth / API-key flow
 *
 * Multi-account: set `configDir` to an alternate Claude config dir
 * (default `~/.claude`). The adapter honors `CLAUDE_CONFIG_DIR`, so we
 * inject it into the child env. Each dir holds its own auth and
 * settings, fully isolated from the others.
 *
 * MCP servers: the adapter forwards `mcpServers` provided on ACP
 * `session/new`. AgentRuntime already does this — we accept the option
 * for parity but don't need to translate to a config flag here.
 */
export function makeClaudeProfile(opts: {
  /** Profile id. Defaults to "claude". Must be unique across registered profiles. */
  id?: string;
  /** Serving route for compatible backends; independent of the display brand. */
  provider?: string;
  /** Display name shown in pickers. Defaults to "Anthropic Claude". */
  displayName?: string;
  /** Path to the `claude-agent-acp` binary. Defaults to looking it up on PATH. */
  cliPath?: string;
  /**
   * Override Claude's config directory (auth / settings). When set, the
   * spawned process gets `CLAUDE_CONFIG_DIR=<dir>`. When omitted, the
   * adapter's default (~/.claude) is used.
   */
  configDir?: string;
  staticModels?: ReadonlyArray<AdapterModel>;
  /** Default model id for sessions on this profile (e.g. "claude-sonnet-4.5"). */
  defaultModel: string;
  /**
   * Optional fixed thinking budget, forwarded as the deprecated
   * `MAX_THINKING_TOKENS` env var. 0 / undefined leaves it unset — modern models
   * still stream thinking on their own (Sonnet 4.6, Haiku 4.5), and adaptive
   * models (Opus 4.6+) ignore it. Only set to cap/force a budget on an older
   * model. Thinking *visibility* for Opus is governed by `thinkingDisplay`.
   */
  maxThinkingTokens?: number;
  /**
   * How thinking content is surfaced for adaptive-thinking models (Opus 4.6+),
   * via `_meta.claudeCode.options.thinking.display`. These models default to
   * "omitted" (empty thought chunks); "summarized" makes them stream a readable
   * summary of their reasoning. Non-adaptive models (Sonnet/Haiku) ignore this —
   * they already stream thinking via the maxThinkingTokens path.
   */
  thinkingDisplay?: "summarized" | "omitted";
  /**
   * Override the effort descriptor. Defaults to the Anthropic meta-effort path
   * (low|medium|high|xhigh|max via _meta). Set to {mechanism:"none",levels:[]}
   * for non-Anthropic backends (e.g. a Claude Code instance routed to Ollama) so
   * the `/seam effort` picker correctly reports effort isn't settable.
   */
  effort?: AgentAdapter["effort"];
  /** Accepted for parity; unused — MCP servers are forwarded via ACP. */
  mcpServers?: McpServer[];
  /** Custom environment variables to inject into the spawned process environment. */
  extraEnv?: Record<string, string>;
  /**
   * Status-card brand key (#96). Override for Claude-harness profiles that
   * are not Anthropic (zai → `z-ai`, ollama-cloud, claude-vertex → `vertex`).
   */
  brand?: string;
  /**
   * Opt in to direct-Anthropic-only capabilities — today just Fast mode (#37).
   * MUST stay a positive allowlist: set it only for profiles that reach
   * api.anthropic.com directly. Vertex/Bedrock/Foundry and Anthropic-compatible
   * third parties (Z.ai, Ollama Cloud) leave it unset, so no Fast control is
   * ever offered for a backend that cannot serve it.
   */
  directAnthropic?: boolean;
  /**
   * Dedicated API credential for canonical `GET /v1/models` discovery.
   * Defaults to `CLAUDE_CATALOG_API_KEY`. Catalog-only: never copied into the
   * Claude Code child environment.
   */
  catalogApiKey?: string;
  /** Optional Anthropic workspace selector for multi-workspace API credentials. */
  catalogWorkspaceId?: string;
  /** Test seam for the bounded Models API request. Production uses global fetch. */
  catalogApiFetch?: typeof fetch;
  /**
   * Test/embedding seam for the #232 live catalog probe. Production leaves it
   * unset and probes this profile's own `claude-agent-acp`.
   */
  catalogProbe?: () => Promise<ClaudeCatalogProbe>;
}): AgentAdapter {
  const cli = opts.cliPath?.trim() || "claude-agent-acp";
  const configDir = opts.configDir?.trim() || undefined;
  const maxThinkingTokens = opts.maxThinkingTokens;
  const thinkingDisplay = opts.thinkingDisplay;

  let identityCache: AgentIdentity | null = null;
  const catalogModels = opts.staticModels
    ?? [{ modelId: opts.defaultModel, name: opts.defaultModel }];
  const catalogEffort = opts.effort ?? {
    mechanism: "meta" as const,
    levels: ["low", "medium", "high", "xhigh", "max"],
  };
  // #232 is scoped to DIRECT Anthropic subscription profiles (the base profile
  // and any extra credential profiles). Vertex, Z.ai, Ollama Cloud and every
  // other Anthropic-compatible backend keep the validated-manifest strategy:
  // they answer a different API whose advertised list, effort support and
  // context windows were never verified against the deployment's evidence, so
  // they must not inherit the direct catalog as a side effect.
  const liveCatalog = opts.directAnthropic === true;
  const catalogApiEnabled = liveCatalog && Boolean(
    opts.catalogApiKey?.trim() || process.env.CLAUDE_CATALOG_API_KEY?.trim()
  );
  const configuredLabels = new Map(catalogModels.map((model) => [model.modelId, model.name]));

  /**
   * The one environment builder for this profile. Runtime spawn and #232
   * catalog discovery share it so a probe observes exactly what a real turn
   * would get: the same config dir (credentials), the same extra env, and the
   * same `ANTHROPIC_MODEL` forwarding decision for the model in question.
   * Probing under a different environment would publish capabilities the
   * runtime never sees.
   */
  function buildClaudeSpawnEnv(modelOverride?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
    if (maxThinkingTokens && maxThinkingTokens > 0) {
      env.MAX_THINKING_TOKENS = String(maxThinkingTokens);
    }
    if (opts.extraEnv) {
      for (const [k, v] of Object.entries(opts.extraEnv)) {
        if (v !== undefined) {
          env[k] = v;
        }
      }
      if (opts.extraEnv.CLAUDE_CODE_USE_VERTEX === "1") {
        delete env.ANTHROPIC_API_KEY;
      }
    }
    // The catalog credential exists only to read `/v1/models`. Since runtime
    // children inherit the bridge environment, failing to remove it exposes an
    // unrelated API credential to claude-agent-acp. Refuse only that exposure;
    // catalog refresh and subscription-backed runtime selection keep working.
    delete env.CLAUDE_CATALOG_API_KEY;
    delete env.CLAUDE_CATALOG_WORKSPACE_ID;
    // For non-Anthropic backends (Ollama Cloud, Z.ai, etc.): override the
    // model env vars so the adapter sends the right model to the backend.
    // setModel() (ACP config option) is rejected by claude-agent-acp for
    // non-Claude model IDs, so this is the only way to switch models.
    if (opts.extraEnv?.CLAUDE_CODE_USE_VERTEX === "1") {
      // Pin Vertex's primary model even when no override was supplied. Its
      // built-in aliases can resolve to models this project has not enabled.
      env.ANTHROPIC_MODEL = modelOverride || opts.defaultModel;
    } else if (modelOverride && opts.extraEnv?.ANTHROPIC_BASE_URL) {
      env.ANTHROPIC_MODEL = modelOverride;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = modelOverride;
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = modelOverride;
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = modelOverride;
    } else if (modelOverride && isForwardableFullModelId(modelOverride)) {
      // Direct Anthropic backend: the deployment's claude-agent-acp advertises
      // only a fixed alias set. A full
      // canonical ID that isn't advertised (e.g. a model that shipped after
      // this CLI version) is REJECTED by setSessionConfigOption("model", …)
      // with "Invalid value for config option model", and the session
      // silently falls back to the wrapper's default (observed: Sonnet). The
      // API itself can serve the model the day it ships, so forward it via
      // ANTHROPIC_MODEL — this both REGISTERS it in availableModels (so the
      // later set_config_option succeeds) AND selects it, no CLI upgrade
      // needed. Only ANTHROPIC_MODEL (the primary model) is set; the
      // small/fast/subagent model envs are left alone. Aliases like `default`
      // are intentionally excluded so Anthropic can keep pointing them at the
      // newest model server-side.
      env.ANTHROPIC_MODEL = modelOverride;
    }
    return env;
  }

  const profileId = opts.id ?? "claude";
  const catalogIdentity = {
    provider: opts.provider ?? (opts.directAnthropic ? "anthropic" : "claude-compatible"),
    backend: opts.extraEnv?.CLAUDE_CODE_USE_VERTEX === "1" ? "vertex" : opts.extraEnv?.ANTHROPIC_BASE_URL,
    credentialProfile: configDir ?? "default",
    project: opts.extraEnv?.ANTHROPIC_VERTEX_PROJECT_ID,
    region: opts.extraEnv?.CLOUD_ML_REGION,
  };
  return asLocalAdapter({
    id: profileId,
    harness: "claude", provider: catalogIdentity.provider,
    account: { provenance: "configured-context" },
    displayName: opts.displayName ?? "Anthropic Claude",
    ...(opts.brand ? { brand: opts.brand } : {}),
    defaultModel: opts.defaultModel,
    catalog: {
      scope: () => ({ ...manifestCatalogScope(catalogIdentity), ...(liveCatalog
        ? { sharing: catalogApiEnabled ? ("shared" as const) : ("binding" as const) }
        : {}) }),
      async fetch() {
        const common = { ...catalogIdentity, adapterVersion: AGENT_ADAPTER_VERSION };
        // Direct Anthropic only. With a catalog credential, `/v1/models` is the
        // whole canonical inventory; claude-agent-acp is not consulted. A fetch
        // failure throws so ModelCatalogService retains the previous generation.
        // Without a catalog credential, preserve the existing ACP strategy.
        if (liveCatalog) {
          const scope = manifestCatalogScope(common);
          const catalogApiKey = opts.catalogApiKey?.trim()
            || process.env.CLAUDE_CATALOG_API_KEY?.trim();
          const catalogWorkspaceId = opts.catalogWorkspaceId?.trim()
            || process.env.CLAUDE_CATALOG_WORKSPACE_ID?.trim();
          const apiModels = catalogApiKey
            ? await fetchAnthropicModelsApi({
                apiKey: catalogApiKey,
                ...(catalogWorkspaceId
                  ? { workspaceId: catalogWorkspaceId }
                  : {}),
                ...(opts.catalogApiFetch ? { fetchImpl: opts.catalogApiFetch } : {}),
              })
            : null;
          const models = apiModels
            ? mergeAnthropicApiCatalogModels({
                apiModels,
                aliases: catalogModels,
                displayNames: configuredLabels,
                effortMechanism: catalogEffort.mechanism,
                scopeRef: scope.fingerprint,
                ...(catalogEffort.configId ? { effortConfigId: catalogEffort.configId } : {}),
              })
            : mergeClaudeCatalogModels({
                probe: opts.catalogProbe
                  ? await opts.catalogProbe()
                  : await probeClaudeCatalog({
                      cliPath: cli,
                      env: buildClaudeSpawnEnv(),
                      // Canonical identity: the value a real catalog selection spawns
                      // with, not the raw advertised one.
                      modelEnv: (canonicalModelId) => buildClaudeSpawnEnv(canonicalModelId),
                    }),
                overlay: CLAUDE_VERIFIED_OVERLAY,
                displayNames: configuredLabels,
                effortMechanism: catalogEffort.mechanism,
                // The overlay is filtered to THIS profile's credential scope, so an
                // alternate credential profile never inherits evidence captured on
                // the default one.
                credentialScope: claudeCredentialScope(configDir),
                scopeRef: scope.fingerprint,
                ...(catalogEffort.configId ? { effortConfigId: catalogEffort.configId } : {}),
              });
          const candidate = await manifestCatalogSource({
            ...common,
            defaultModel: resolveClaudeDefaultModel(models, opts.defaultModel),
            models: () => models,
            // A resumed session takes the model it is started with.
            applicationMode: "reload",
            source: apiModels
              ? "anthropic-models-api"
              : "claude-acp-live+verified-overlay",
          }).fetch();
          // A config-directory label (especially "default") does not prove
          // that two hosts have the same account, wrapper, or advertised list.
          // Sharing it lets one host quarantine every model on the other.
          // `/v1/models` is the controller-owned canonical inventory, so all
          // ordinary Claude bridge bindings may consume this exact snapshot.
          // The wrapper probe remains binding-local: two hosts can advertise
          // different lists, and pretending otherwise caused the #337 outage.
          candidate.scope.sharing = apiModels ? "shared" : "binding";
          candidate.cliVersion = await readCliVersion(cli);
          candidate.sourceVersion = apiModels
            ? `anthropic-api-${ANTHROPIC_MODELS_API_VERSION}`
            : `overlay-v${CLAUDE_VERIFIED_OVERLAY_VERSION}`;
          return candidate;
        }
        const candidate = await manifestCatalogSource({
          ...common,
          defaultModel: opts.defaultModel,
          models: () => catalogModels,
          effort: {
            mechanism: catalogEffort.mechanism,
            ...(catalogEffort.configId ? { configId: catalogEffort.configId } : {}),
            choices: catalogEffort.levels,
          },
          applicationMode: "reload",
        }).fetch();
        candidate.cliVersion = await readCliVersion(cli);
        return candidate;
      },
    },
    configDir,
    // Effort is applied via `_meta.claudeCode.options.effort` in newSessionMeta.
    // Overridable for non-Anthropic backends (e.g. Ollama → mechanism "none").
    effort: catalogEffort,
    // Fast mode (#37) is a **direct-Anthropic** serving mode: upstream reports
    // `not_first_party` for Vertex / Bedrock / Foundry, and an Anthropic-compat
    // endpoint (Z.ai, Ollama Cloud) has no such concept at all.
    //
    // This is a POSITIVE allowlist — `directAnthropic` must be opted into by the
    // caller. A negative "no base URL" check silently re-broke for Vertex (which
    // redirects via CLAUDE_CODE_USE_VERTEX, not a base URL) and would re-break
    // for the next backend. Defaulting to off means a new profile is Fast-less
    // until someone deliberately says otherwise.
    //
    // Even opted in, this is eligibility only: AgentRuntime still requires the
    // live session to advertise config id `fast` before applying anything.
    ...(opts.directAnthropic ? { fastMode: CLAUDE_FAST_MODE } : {}),
    sessionMetaCodec: "claude",
    errorClassifier: "claude",
    classifyError(error: unknown) {
      return classifyAndAttach(error, classifyClaudeError(error, profileId));
    },
    spawn(modelOverride?: string, _effortOverride?: string) {
      return spawn(cli, [], {
        stdio: ["pipe", "pipe", "pipe"],
        env: buildClaudeSpawnEnv(modelOverride),
        detached: true,
      });
    },
    submissionSignals: "claude_sdk",
    claudeSessionOptions: { thinkingDisplay },
    newSessionMeta(modelId?: string, effort?: string) {
      return claudeSessionMetadata(opts, modelId, effort);
    },
    async whoami() {
      // The token outranks a stored login, so neither a stored account nor
      // `claude /login` says anything about this host. Vertex uses neither.
      const env = buildClaudeSpawnEnv();
      if (env.CLAUDE_CODE_OAUTH_TOKEN && env.CLAUDE_CODE_USE_VERTEX !== "1") {
        throw new Error(`Agent \`${profileId}\` signs in with a token on this host (\`CLAUDE_CODE_OAUTH_TOKEN\` is set).`);
      }
      // Only a found account is kept: someone can sign in at any time.
      identityCache ??= await readClaudeIdentity(configDir);
      return identityCache;
    },
    sessionManager: {
      async listSessions(cwd: string): Promise<SessionSummary[]> {
        const dir = configDir ?? path.join(process.env.HOME ?? "", ".claude");
        const projectDir = await resolveProjectDir(dir, cwd);

        try {
          const files = await fsp.readdir(projectDir);
          const summaries: SessionSummary[] = [];

          for (const file of files) {
            if (!file.endsWith(".jsonl")) continue;
            const sessionId = file.slice(0, -6);
            const filePath = path.join(projectDir, file);

            try {
              const stat = await fsp.stat(filePath);
              let createdAt = stat.birthtimeMs;
              let lastActivityAt = stat.mtimeMs;

              const content = await fsp.readFile(filePath, "utf8");
              const lines = content.split("\n").filter(l => l.trim().length > 0);
              
              const allMessages: Array<{ sender: "human" | "agent"; text: string; timestamp?: number }> = [];
              // Real context size = the last assistant turn's usage (input + cache
              // + output), which counts tool I/O, thinking, and cache the text-only
              // estimate misses. Falls back to the char estimate when no turn has
              // usage (e.g. a freshly compacted session).
              let lastUsage: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number } | null = null;

              for (const line of lines) {
                try {
                  const entry = JSON.parse(line);
                  if (entry.isMeta === true || entry.isSidechain === true) continue;
                  
                  let text = "";
                  if (entry.type === "user") {
                    const msgContent = entry.message?.content;
                    if (typeof msgContent === "string") {
                      text = msgContent;
                    } else if (Array.isArray(msgContent)) {
                      text = msgContent
                        .filter((c: any) => c.type === "text")
                        .map((c: any) => c.text || "")
                        .join("\n");
                    }
                    
                    const ts = entry.timestamp ? Date.parse(entry.timestamp) : undefined;
                    allMessages.push({ sender: "human", text, timestamp: ts });
                  } else if (entry.type === "assistant") {
                    const msgContent = entry.message?.content;
                    if (typeof msgContent === "string") {
                      text = msgContent;
                    } else if (Array.isArray(msgContent)) {
                      text = msgContent
                        .filter((c: any) => c.type === "text")
                        .map((c: any) => c.text || "")
                        .join("\n");
                    }
                    
                    const ts = entry.timestamp ? Date.parse(entry.timestamp) : undefined;
                    allMessages.push({ sender: "agent", text, timestamp: ts });
                    if (entry.message?.usage) lastUsage = entry.message.usage;
                  }
                } catch {
                  // ignore malformed lines
                }
              }

              // Extract timestamps from messages if available
              const validTimestamps = allMessages
                .map(m => m.timestamp)
                .filter((t): t is number => t !== undefined && !isNaN(t));
              if (validTimestamps.length > 0) {
                createdAt = validTimestamps[0]!;
                lastActivityAt = validTimestamps[validTimestamps.length - 1]!;
              }

              // Heuristic slice: first 6 and last 10 messages
              let previewLines: SessionSummaryLine[] = [];
              if (allMessages.length <= 16) {
                previewLines = allMessages.map(m => ({ sender: m.sender, text: m.text }));
              } else {
                const firstSix = allMessages.slice(0, 6);
                const lastTen = allMessages.slice(-10);
                previewLines = [...firstSix, ...lastTen].map(m => ({ sender: m.sender, text: m.text }));
              }

              const transcriptLines: string[] = [];
              for (const m of allMessages) {
                if (m.text.trim()) {
                  const prefix = m.sender === "human" ? "### User\n" : "### Assistant\n";
                  transcriptLines.push(`${prefix}${m.text.trim()}`);
                }
              }
              const realTokens = lastUsage
                ? (lastUsage.input_tokens || 0) + (lastUsage.cache_read_input_tokens || 0) +
                  (lastUsage.cache_creation_input_tokens || 0) + (lastUsage.output_tokens || 0)
                : 0;
              const estimatedTokens = realTokens > 0
                ? realTokens
                : Math.ceil(transcriptLines.join("\n\n").length / 4);

              summaries.push({
                sessionId,
                createdAt,
                lastActivityAt,
                previewLines,
                estimatedTokens,
                tokensFromUsage: realTokens > 0,
              });
            } catch (err) {
              // Ignore individual session parsing errors
            }
          }

          // Sort by lastActivityAt desc
          return summaries.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
        } catch (err) {
          // If directory doesn't exist or is unreadable, return empty list
          return [];
        }
      },

      async cloneSession(cwd: string, oldSessionId: string, newSessionId: string): Promise<void> {
        const dir = configDir ?? path.join(process.env.HOME ?? "", ".claude");
        const projectDir = await resolveProjectDir(dir, cwd);

        const oldFile = path.join(projectDir, `${oldSessionId}.jsonl`);
        const newFile = path.join(projectDir, `${newSessionId}.jsonl`);

        // Read old file, replace sessionId in JSON lines, write to new file
        const content = await fsp.readFile(oldFile, "utf8");
        const lines = content.split("\n");
        const newLines: string[] = [];

        for (const line of lines) {
          if (!line.trim()) {
            newLines.push("");
            continue;
          }
          try {
            const entry = JSON.parse(line);
            if (entry.sessionId === oldSessionId) {
              entry.sessionId = newSessionId;
            }
            newLines.push(JSON.stringify(entry));
          } catch {
            newLines.push(line.replace(new RegExp(oldSessionId, "g"), newSessionId));
          }
        }

        await fsp.writeFile(newFile, newLines.join("\n"), "utf8");

        // Clone the directory too, if it exists
        const oldSubDir = path.join(projectDir, oldSessionId);
        const newSubDir = path.join(projectDir, newSessionId);
        try {
          const stat = await fsp.stat(oldSubDir);
          if (stat.isDirectory()) {
            await fsp.cp(oldSubDir, newSubDir, { recursive: true });
          }
        } catch {
          // subdirectory might not exist, ignore
        }
      },

      async deleteSession(cwd: string, sessionId: string): Promise<void> {
        const dir = configDir ?? path.join(process.env.HOME ?? "", ".claude");
        const projectDir = await resolveProjectDir(dir, cwd);

        const file = path.join(projectDir, `${sessionId}.jsonl`);
        try {
          await fsp.unlink(file);
        } catch {
          // ignore
        }

        // Repair backups hold the same conversation.
        for (const name of await fsp.readdir(projectDir).catch(() => [] as string[])) {
          if (name.startsWith(`${sessionId}.jsonl.`) && name.endsWith(".bak")) {
            await fsp.rm(path.join(projectDir, name), { force: true });
          }
        }

        const subDir = path.join(projectDir, sessionId);
        try {
          await fsp.rm(subDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      },

      async getUsage(cwd: string, sessionId?: string, newerThanMs?: number) {
        const empty = { model: null, totalUsed: 0 };
        const dir = configDir ?? path.join(process.env.HOME ?? "", ".claude");
        const projectDir = await resolveProjectDir(dir, cwd);
        let targetPath: string | undefined;
        if (sessionId) {
          targetPath = path.join(projectDir, `${sessionId}.jsonl`);
          try { await fsp.access(targetPath); } catch { return empty; }
        }
        if (!targetPath) {
          try {
            const files = await fsp.readdir(projectDir);
            let newestMtime = 0;
            for (const f of files) {
              if (!f.endsWith(".jsonl")) continue;
              const stat = await fsp.stat(path.join(projectDir, f));
              if (stat.mtimeMs > newestMtime) {
                newestMtime = stat.mtimeMs;
                targetPath = path.join(projectDir, f);
              }
            }
          } catch { return empty; }
        }
        if (!targetPath) return empty;
        let content: string;
        try { content = await fsp.readFile(targetPath, "utf8"); }
        catch { return empty; }
        const lines = content.split("\n").filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const entry = JSON.parse(lines[i]!);
            if (entry.type !== "assistant" || !entry.message?.usage) continue;
            // If a timestamp filter is provided, skip entries older than the threshold.
            if (newerThanMs !== undefined && entry.timestamp) {
              const entryMs = Date.parse(entry.timestamp);
              if (!isNaN(entryMs) && entryMs < newerThanMs) continue;
            }
            const u = entry.message.usage;
            const model = entry.message.model ?? null;
            const input = u.input_tokens || 0;
            const cacheRead = u.cache_read_input_tokens || 0;
            const cacheCreation = u.cache_creation_input_tokens || 0;
            const output = u.output_tokens || 0;
            const totalUsed = input + cacheRead + cacheCreation + output;
            return {
              model,
              totalUsed,
            };
          } catch { /* skip malformed */ }
        }
        return empty;
      },

      async getHistoryPath(cwd: string, sessionId: string): Promise<string | undefined> {
        const dir = configDir ?? path.join(process.env.HOME ?? "", ".claude");
        const projectDir = await resolveProjectDir(dir, cwd);
        const file = path.join(projectDir, `${sessionId}.jsonl`);
        try {
          await fsp.access(file);
          return file;
        } catch {
          return undefined;
        }
      },

      async getTranscript(cwd: string, sessionId: string): Promise<string> {
        const dir = configDir ?? path.join(process.env.HOME ?? "", ".claude");
        const projectDir = await resolveProjectDir(dir, cwd);
        const file = path.join(projectDir, `${sessionId}.jsonl`);

        const content = await fsp.readFile(file, "utf8");
        const lines = content.split("\n").filter(l => l.trim().length > 0);
        const transcriptLines: string[] = [];

        for (const line of lines) {
          try {
            const entry = JSON.parse(line);
            if (entry.isMeta === true || entry.isSidechain === true) continue;

            let text = "";
            if (entry.type === "user") {
              const msgContent = entry.message?.content;
              if (typeof msgContent === "string") {
                text = msgContent;
              } else if (Array.isArray(msgContent)) {
                text = msgContent
                  .filter((c: any) => c.type === "text")
                  .map((c: any) => c.text || "")
                  .join("\n");
              }
              if (text.trim()) {
                transcriptLines.push(`### User\n${text.trim()}`);
              }
            } else if (entry.type === "assistant") {
              const msgContent = entry.message?.content;
              if (typeof msgContent === "string") {
                text = msgContent;
              } else if (Array.isArray(msgContent)) {
                text = msgContent
                  .filter((c: any) => c.type === "text")
                  .map((c: any) => c.text || "")
                  .join("\n");
              }
              if (text.trim()) {
                transcriptLines.push(`### Assistant\n${text.trim()}`);
              }
            }
          } catch {
            // ignore
          }
        }

        return transcriptLines.join("\n\n");
      },

      async repairSession(cwd: string, sessionId: string): Promise<void> {
        const dir = configDir ?? path.join(process.env.HOME ?? "", ".claude");
        const projectDir = await resolveProjectDir(dir, cwd);
        const file = path.join(projectDir, `${sessionId}.jsonl`);

        const content = await fsp.readFile(file, "utf8");
        const lines = content.split("\n");
        
        let lastAssistantIdx = -1;
        for (let i = lines.length - 1; i >= 0; i--) {
          const rawLine = lines[i];
          if (rawLine === undefined) continue;
          const line = rawLine.trim();
          if (!line) continue;
          try {
            const entry = JSON.parse(line);
            if (entry.type === "assistant") {
              lastAssistantIdx = i;
              break;
            }
          } catch {
            // ignore
          }
        }

        let linesToSave: string[] = [];
        if (lastAssistantIdx !== -1) {
          const keptLines = lines.slice(0, lastAssistantIdx + 1);
          
          for (let j = lastAssistantIdx + 1; j < lines.length; j++) {
            const rawLine = lines[j];
            if (rawLine === undefined) continue;
            const line = rawLine.trim();
            if (!line) continue;
            try {
              const entry = JSON.parse(line);
              if (entry.type !== "user" && entry.type !== "assistant") {
                keptLines.push(rawLine);
              } else {
                break;
              }
            } catch {
              break;
            }
          }
          linesToSave = keptLines;
        } else {
          linesToSave = lines;
        }

        const sanitizeEntry = (entry: any): any => {
          if (!entry || typeof entry !== "object") return entry;
          try {
            if (entry.message && typeof entry.message === "object" && Array.isArray(entry.message.content)) {
              entry.message.content = entry.message.content.map((block: any) => {
                if (!block || typeof block !== "object") return block;
                if (block.type === "image") {
                  return {
                    type: "text",
                    text: "[Image removed to prevent prompt size limit failure]"
                  };
                }
                if (block.type === "tool_result" && Array.isArray(block.content)) {
                  block.content = block.content.map((subBlock: any) => {
                    if (subBlock && typeof subBlock === "object" && subBlock.type === "image") {
                      return {
                        type: "text",
                        text: "[Image removed to prevent prompt size limit failure]"
                      };
                    }
                    return subBlock;
                  });
                }
                return block;
              });
            }

            if (entry.toolUseResult && typeof entry.toolUseResult === "object" && entry.toolUseResult.file && typeof entry.toolUseResult.file === "object") {
              if (typeof entry.toolUseResult.file.base64 === "string") {
                entry.toolUseResult.file.base64 = "[Stripped]";
              }
            }
          } catch {
            // ignore
          }
          return entry;
        };

        const sanitizedLines = linesToSave.map((rawLine) => {
          const trimmed = rawLine.trim();
          if (!trimmed) return rawLine;
          try {
            const entry = JSON.parse(trimmed);
            const sanitized = sanitizeEntry(entry);
            return JSON.stringify(sanitized);
          } catch {
            return rawLine;
          }
        });

        // The rewrite drops content for good, so keep what was there.
        await fsp.copyFile(file, `${file}.${Date.now()}.bak`);
        await fsp.writeFile(file, sanitizedLines.join("\n"), "utf8");
      }
    },
  });
}

export interface ClaudeUsageBucket {
  utilization: number;
  resetsAt: string | null;
}

export interface ClaudeUsageData {
  error?: string;
  login: string | null;
  subscriptionType: string | null;
  rateLimitTier: string | null;
  fiveHour: ClaudeUsageBucket | null;
  sevenDay: ClaudeUsageBucket | null;
  sevenDaySonnet: ClaudeUsageBucket | null;
  sevenDayOpus: ClaudeUsageBucket | null;
  extraUsage: {
    enabled: boolean;
    used: number;
    limit: number;
    utilization: number;
    currency: string;
  } | null;
}

// Claude Code 2.1.294 / agent SDK 0.3.293 OAuth configuration.
const CLAUDE_OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_OAUTH_REFRESH_SCOPES = [
  "user:profile", "user:inference", "user:sessions:claude_code",
  "user:mcp_servers", "user:file_upload", "user:plugins",
];

function claudeAccessTokenExpired(oauth: Record<string, unknown>): boolean {
  return typeof oauth.expiresAt === "number" && oauth.expiresAt <= Date.now();
}

function parseClaudeUsageCredentials(raw: string): Record<string, unknown> {
  try { return JSON.parse(raw) as Record<string, unknown>; }
  catch { throw new SyntaxError("invalid JSON"); }
}

function lockClaudeUsageCredentials(file: string) {
  // Claude Code's proper-lockfile namespace and stale interval.
  const lockDir = path.join(path.dirname(file), ".storage-write.lock");
  try {
    fs.mkdirSync(lockDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (fs.statSync(lockDir).mtimeMs >= Date.now() - 15_000) {
      throw new Error(`OAuth refresh credential write lock held (ELOCKED): ${lockDir}`);
    }
    fs.rmdirSync(lockDir);
    fs.mkdirSync(lockDir);
  }
  const owner = fs.statSync(lockDir, { bigint: true });
  const assertOwned = () => {
    const current = fs.statSync(lockDir, { bigint: true });
    if (current.dev !== owner.dev || current.ino !== owner.ino) {
      throw new Error(`OAuth refresh credential write lock ownership changed: ${lockDir}`);
    }
  };
  return {
    assertOwned,
    release: () => { assertOwned(); fs.rmdirSync(lockDir); },
  };
}

/**
 * Reads subscription info from credentials, then calls the same
 * `/api/oauth/usage` endpoint Claude Code's `/usage` command uses to
 * fetch utilization. Requires the `oauth-2025-04-20` beta header.
 * Returns whatever fields could be populated; caller cancellation throws.
 */
export async function fetchClaudeUsage(
  configDir?: string,
  signal?: AbortSignal
): Promise<ClaudeUsageData> {
  signal?.throwIfAborted();
  const dir = configDir?.trim() || path.join(process.env.HOME ?? "", ".claude");
  const result: ClaudeUsageData = {
    login: null,
    subscriptionType: null,
    rateLimitTier: null,
    fiveHour: null,
    sevenDay: null,
    sevenDaySonnet: null,
    sevenDayOpus: null,
    extraUsage: null,
  };
  let accessToken: string | null = null;
  let credentialFile: string | undefined;
  let oauth: Record<string, unknown> = {};
  let sensitiveValues: string[] = [];
  const messageOf = (error: unknown): string => redactProbeText(
    error instanceof Error ? error.message : String(error), undefined, sensitiveValues,
  );
  const useCredentials = (parsed: Record<string, unknown>): Record<string, unknown> => {
    const current = parsed.claudeAiOauth as Record<string, unknown> | undefined ?? {};
    accessToken = pickStringField(current, ["accessToken"]) ?? null;
    sensitiveValues.push(...[accessToken, pickStringField(current, ["refreshToken"])]
      .filter((value): value is string => Boolean(value)));
    result.login = pickLogin(parsed) ?? pickStringField(current, ["email", "login"]) ?? null;
    result.subscriptionType = pickStringField(current, ["subscriptionType"]) ?? null;
    result.rateLimitTier = pickStringField(current, ["rateLimitTier"]) ?? null;
    return current;
  };
  const candidates = [
    path.join(dir, ".credentials.json"),
    path.join(dir, "credentials.json"),
  ];
  for (const file of candidates) {
    try {
      const raw = await fsp.readFile(file, { encoding: "utf8", signal });
      const parsed = parseClaudeUsageCredentials(raw);
      oauth = useCredentials(parsed);
      credentialFile = file;
      if (accessToken) delete result.error;
      else result.error = `Claude usage: no OAuth access token in ${file}`;
      break;
    } catch (error) {
      signal?.throwIfAborted();
      // JSON parser messages can quote credential contents.
      const detail = error instanceof SyntaxError ? "invalid JSON" : messageOf(error);
      const cause = `Claude usage: could not read ${file}: ${detail}`;
      result.error = result.error ? `${result.error}; ${cause}` : cause;
    }
  }
  if (!result.login) {
    const identity = await readClaudeIdentity(configDir, signal);
    if (identity?.login) result.login = identity.login;
  }
  if (accessToken) {
    const readCurrent = async (requestSignal: AbortSignal) => {
      const raw = await fsp.readFile(credentialFile!, { encoding: "utf8", signal: requestSignal });
      const stat = await fsp.stat(credentialFile!, { bigint: true });
      requestSignal.throwIfAborted();
      const parsed = parseClaudeUsageCredentials(raw);
      return { raw, stat, parsed };
    };
    const refresh = async (requestSignal: AbortSignal, rejected: boolean): Promise<boolean> => {
      try {
        const writeLock = lockClaudeUsageCredentials(credentialFile!);
        try {
          const rejectedToken = accessToken;
          const snapshot = await readCurrent(requestSignal);
          oauth = useCredentials(snapshot.parsed);
          if (accessToken && !claudeAccessTokenExpired(oauth) && (!rejected || accessToken !== rejectedToken)) return true;
          const refreshToken = pickStringField(oauth, ["refreshToken"]);
          if (!refreshToken) throw new Error(`OAuth refresh: no refresh token in ${credentialFile}`);
          const response = await fetch(CLAUDE_OAUTH_TOKEN_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              grant_type: "refresh_token", refresh_token: refreshToken,
              client_id: pickStringField(oauth, ["clientId"]) ?? CLAUDE_OAUTH_CLIENT_ID,
              scope: (Array.isArray(oauth.scopes) && oauth.scopes.length ? oauth.scopes : CLAUDE_OAUTH_REFRESH_SCOPES).join(" "),
            }),
            signal: requestSignal,
          });
          if (!response.ok) {
            let detail = await response.text();
            requestSignal.throwIfAborted();
            let errorCode: unknown;
            try {
              const body = JSON.parse(detail);
              errorCode = body?.error;
              detail = typeof errorCode === "string"
                ? [errorCode, body.error_description].filter(Boolean).join(": ")
                : body?.error?.message ?? body?.message ?? detail;
            } catch { /* retain non-JSON response */ }
            const cause = `OAuth refresh endpoint returned ${response.status}: ${detail || response.statusText}`;
            if (errorCode === "invalid_grant") {
              // A different process may have rotated the rejected refresh token.
              try {
                const current = await readCurrent(requestSignal);
                oauth = useCredentials(current.parsed);
                if (accessToken && accessToken !== rejectedToken && !claudeAccessTokenExpired(oauth)) return true;
              } catch (error) {
                requestSignal.throwIfAborted();
                throw new Error(`${cause}; credential re-read failed: ${messageOf(error)}`);
              }
            }
            throw new Error(cause);
          }
          let body: Record<string, unknown>;
          try { body = await response.json() as Record<string, unknown>; }
          catch (error) {
            requestSignal.throwIfAborted();
            if (error instanceof SyntaxError) throw new Error("OAuth refresh endpoint returned invalid JSON");
            throw error;
          }
          requestSignal.throwIfAborted();
          const token = pickStringField(body, ["access_token"]);
          const rotatedRefresh = pickStringField(body, ["refresh_token"]) ?? refreshToken;
          sensitiveValues.push(...[token, rotatedRefresh].filter((value): value is string => Boolean(value)));
          if (!token || typeof body.expires_in !== "number" || !Number.isFinite(body.expires_in) || body.expires_in <= 0) {
            throw new Error("OAuth refresh response is missing a valid access_token or expires_in");
          }
          const updated = { ...snapshot.parsed, claudeAiOauth: {
            ...oauth, accessToken: token, refreshToken: rotatedRefresh, expiresAt: Date.now() + body.expires_in * 1000,
            ...(typeof body.refresh_token_expires_in === "number"
              ? { refreshTokenExpiresAt: Date.now() + body.refresh_token_expires_in * 1000 } : {}),
          } };
          const temp = `${credentialFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
          try {
            const mode = Number(snapshot.stat.mode & 0o7777n);
            await fsp.writeFile(temp, `${JSON.stringify(updated, null, 2)}\n`, {
              encoding: "utf8", mode, flag: "wx", signal: requestSignal,
            });
            await fsp.chmod(temp, mode);
            requestSignal.throwIfAborted();
            writeLock.assertOwned();
            // No async gap between the final comparison and atomic replacement.
            const currentRaw = fs.readFileSync(credentialFile!, "utf8");
            const stat = fs.statSync(credentialFile!, { bigint: true });
            if (currentRaw !== snapshot.raw || stat.ino !== snapshot.stat.ino || stat.dev !== snapshot.stat.dev
              || stat.mtimeNs !== snapshot.stat.mtimeNs || stat.ctimeNs !== snapshot.stat.ctimeNs || stat.mode !== snapshot.stat.mode) {
              oauth = useCredentials(parseClaudeUsageCredentials(currentRaw));
              if (accessToken && !claudeAccessTokenExpired(oauth)) return true;
              throw new Error("credentials changed during OAuth refresh; not overwriting the newer file");
            }
            fs.renameSync(temp, credentialFile!);
            oauth = useCredentials(updated);
          } finally {
            await fsp.rm(temp, { force: true });
          }
          return true;
        } finally {
          writeLock.release();
        }
      } catch (error) {
        signal?.throwIfAborted();
        result.error = `Claude usage ${messageOf(error)}`;
        return false;
      }
    };
    let refreshed = false;
    // The OAuth usage endpoint occasionally 429s / times out; a couple of quick
    // retries keep a single transient blip from surfacing as "quota
    // unavailable" (the cold-start case last-known-good retention can't cover).
    for (let attempt = 0; attempt < 3; attempt++) {
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000);
      try {
        if (!refreshed && claudeAccessTokenExpired(oauth)) {
          refreshed = true;
          if (!await refresh(requestSignal, false)) return result;
        }
        const readUsage = () => fetch("https://api.anthropic.com/api/oauth/usage", {
          headers: { Authorization: `Bearer ${accessToken}`, "anthropic-beta": "oauth-2025-04-20" },
          signal: requestSignal,
        });
        let res = await readUsage();
        if (res.status === 401 && !refreshed) {
          refreshed = true;
          await res.body?.cancel();
          if (!await refresh(requestSignal, true)) return result;
          res = await readUsage();
        }
        if (res.ok) {
          const body = (await res.json()) as Record<string, unknown>;
          result.fiveHour = parseBucket(body.five_hour);
          result.sevenDay = parseBucket(body.seven_day);
          result.sevenDaySonnet = parseBucket(body.seven_day_sonnet);
          result.sevenDayOpus = parseBucket(body.seven_day_opus);
          const extra = body.extra_usage as Record<string, unknown> | null | undefined;
          if (extra && typeof extra === "object") {
            result.extraUsage = {
              enabled: extra.is_enabled === true,
              used: typeof extra.used_credits === "number" ? extra.used_credits : 0,
              limit: typeof extra.monthly_limit === "number" ? extra.monthly_limit : 0,
              utilization: typeof extra.utilization === "number" ? extra.utilization : 0,
              currency: typeof extra.currency === "string" ? extra.currency : "USD",
            };
          }
          delete result.error;
          break;
        }
        let detail = await res.text().catch(messageOf);
        signal?.throwIfAborted();
        try {
          const body = JSON.parse(detail);
          detail = body?.error?.message ?? body?.message ?? detail;
        } catch { /* retain the non-JSON response */ }
        result.error = `Claude usage endpoint returned ${res.status}: ${messageOf(detail || res.statusText)}`;
        // Only 429/408/5xx are worth retrying; other 4xx (auth) won't recover.
        if (res.status !== 429 && res.status !== 408 && res.status < 500) break;
      } catch (error) {
        signal?.throwIfAborted();
        result.error = `Claude usage: ${messageOf(error)}`;
      }
      if (attempt < 2) {
        try {
          await delay(300 * (attempt + 1), undefined, { signal });
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
        }
      }
    }
  }
  return result;
}

function parseBucket(raw: unknown): ClaudeUsageBucket | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.utilization !== "number") return null;
  return {
    utilization: r.utilization,
    resetsAt: typeof r.resets_at === "string" ? r.resets_at : null,
  };
}

/**
 * Best-effort identity probe. Claude Code does not document a stable
 * "current user" file the way Copilot does, but ~/.claude/.credentials.json
 * (or ~/.claude.json on some setups) typically carries an `email` /
 * `account` field once `claude /login` has run. Returns null on any
 * failure so callers fall back to the generic "no account info" branch.
 */
async function readClaudeIdentity(
  configDir: string | undefined,
  signal?: AbortSignal
): Promise<AgentIdentity | null> {
  const dir = configDir ?? path.join(process.env.HOME ?? "", ".claude");
  const candidates = [
    path.join(dir, ".credentials.json"),
    path.join(dir, "credentials.json"),
    path.join(dir, "settings.json"),
    path.join(process.env.HOME ?? "", ".claude.json"),
  ];
  for (const file of candidates) {
    try {
      const raw = await fsp.readFile(file, { encoding: "utf8", signal });
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const login = pickLogin(parsed);
      if (login) return { login };
    } catch {
      signal?.throwIfAborted();
      /* try the next candidate */
    }
  }
  return null;
}

function pickLogin(obj: Record<string, unknown>): string | undefined {
  const direct = pickStringField(obj, [
    "email",
    "userEmail",
    "account",
    "username",
    "login",
  ]);
  if (direct) return direct;
  // Sometimes nested under e.g. `oauthAccount` or `user`.
  for (const key of ["oauthAccount", "user", "account", "primary"]) {
    const v = obj[key];
    if (v && typeof v === "object") {
      const inner = pickStringField(v as Record<string, unknown>, [
        "email",
        "emailAddress",
        "login",
        "username",
      ]);
      if (inner) return inner;
    }
  }
  return undefined;
}

function pickStringField(
  obj: Record<string, unknown>,
  fields: string[]
): string | undefined {
  for (const f of fields) {
    const v = obj[f];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

/** Whether a model id should be force-forwarded to the direct Anthropic backend
 *  via `ANTHROPIC_MODEL` at spawn time (see `spawn()`). True for full canonical
 *  Claude IDs (`claude-<family>-<version>`, e.g. `claude-opus-5`), which
 *  claude-agent-acp may not advertise and
 *  would therefore REJECT via `set_config_option` — forwarding makes them
 *  reachable + selected with no CLI upgrade. False for aliases (`default`,
 *  `sonnet`, `haiku`, `opus`, …) and empty values: those resolve through the
 *  wrapper's advertised list and are intentionally left dynamic so the backend
 *  can keep pointing them at the newest model server-side. */
export function isForwardableFullModelId(modelId?: string): boolean {
  if (!modelId) return false;
  // Official API ids span both family-first (`claude-opus-5-5`) and legacy
  // version-first (`claude-3-5-sonnet-20241022`) forms. Requiring one naming
  // order made the second form fall back to the wrapper's fuzzy selector. A
  // full, hyphenated `claude-*` id is safe to forward exactly; short aliases
  // remain excluded so Anthropic may keep resolving them dynamically.
  return /^claude-[a-z0-9]+(?:-[a-z0-9]+)+$/.test(modelId.trim().toLowerCase());
}

/** Same portable session metadata on a host adapter and its controller client. */
export function claudeSessionMetadata(
  opts: { defaultModel: string; thinkingDisplay?: "summarized" | "omitted" },
  modelId?: string,
  effort?: string,
): Record<string, unknown> {
  const model = modelId || opts.defaultModel;
  const thinkingDisplay = opts.thinkingDisplay;
  const options: Record<string, unknown> = {};

  // Reasoning effort is injected via _meta.claudeCode.options.effort, which
  // claude-agent-acp spreads straight into the SDK query Options.effort.
  // Seam uses this path for both new and resumed sessions. The 0.73.0
  // wrapper also exposes an ACP effort config option, but the query option
  // keeps stored thread configuration independent of wrapper UI state.
  // Verify applied values from the assistant JSONL entry's top-level
  // `effort` field; session/new no longer rejects arbitrary strings.
  if (effort && effort !== "default") {
    options.effort = effort;
  }

  // Thinking display: adaptive-thinking models (Opus 4.6+) default to
  // "omitted" — their reasoning never surfaces. Forwarding an adaptive
  // ThinkingConfig with display lets us show a summary. Verified end-to-end:
  // `thinking:{type:'adaptive',display:'summarized'}` flips Opus 4.8 from
  // empty thought chunks to readable summarized reasoning. Only applied to
  // adaptive models — Sonnet/Haiku stream thinking via the budget path.
  if (thinkingDisplay && isAdaptiveThinkingModel(model)) {
    options.thinking = { type: "adaptive", display: thinkingDisplay };
  }

  // Otherwise a second model call follows every turn to suggest the user's next prompt, which
  // Seam never shows. This option beats a host's own setting, so to keep suggestions set
  // CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=true where this metadata is built (the controller).
  if (process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION?.trim().toLowerCase() !== "true") {
    options.promptSuggestions = false;
  }

  // #536: use the supported feed, not a wrapper patch. The receiver retains
  // only lifecycle enums and message IDs; never raw SDK content. These
  // events do not count as output or change the existing retry heuristic.
  return { claudeCode: { options,
    emitRawSDKMessages: [{ type: "command_lifecycle" }, { type: "stream_event" }],
  } };
}

/** Whether the model takes an adaptive thinking display override. */
function isAdaptiveThinkingModel(modelId?: string): boolean {
  if (!modelId) return false;
  const m = modelId.toLowerCase().trim();
  if (m === "default") return true;
  // Opus 4.6+, Opus 5+, Sonnet 5+, and Fable/Mythos 5+ are always-on adaptive
  // thinking; Sonnet 4.6 and Haiku stream thinking via the budget path and are
  // left alone.
  return (
    /opus-(?:4[.-](?:[6-9]|\d{2,})|[5-9]|\d{2,})\b/.test(m) ||
    /(?:sonnet|fable|mythos)-(?:[5-9]|\d{2,})\b/.test(m)
  );
}
