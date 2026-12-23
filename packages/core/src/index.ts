import path from "node:path";
import {
  makeTestDispatchHandler,
  makeTestInteractionHandler,
  makeTestInventoryHandler,
  makeTestRestartHandler,
  TestDriverClient,
} from "./core/test-driver.js";
import { TesterBot } from "./core/tester-bot.js";
import {
  StagingCanaryRunner,
  SelfCanaryRunner,
  formatCanaryResult,
  providerSourceForAgent,
  publishCanaryCard,
  readGitIdentity,
  type CanaryRunOptions,
  type CanaryRunResult,
  type CanaryTarget,
} from "./core/canary.js";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { writeRestartSentinel } from "./core/restart-sentinel.js";
import { installBridgeUpdater, type BridgeUpdaterHandle } from "./core/bridge-updater.js";
import { DEPLOY_REQUEST_FILE, DEPLOY_RESULT_FILE, deployFleetRows, readDeployFile, sameController,
  verifyDeploy, writeDeployFile, type DeployRequest } from "./core/deploy-verification.js";
import { bootObserver } from "./lib/boot-observation.js";
import { projectChannelsFor, assertProjectChannelAvailable } from "./core/project-scope.js";
import { loadConfig, loadBootChannelPresets, configDisabledFeatures, disabledFeatureReason, areHostToolsEnabled, isChannelLocked, resolveThreadLocation, resolveThreadTtsVoice, resolveThreadTtsPace, resolveThreadTtsStyle, adminParticipantOverlapIds } from "./config.js";
import {
  hostEmoji,
  installAgentLocationDeny,
  isAgentLocationDenied,
  withoutDeniedBindings,
  setAgentLocationDeny,
} from "./core/location.js";
import { logger } from "./lib/logger.js";
import { startHealthServer } from "./lib/health.js";
import {
  startShutdownBudget,
  runBoundedStep,
  safeToCloseResources,
  undrainedStages,
  SHUTDOWN_BUDGET_MS,
  SHUTDOWN_EXIT_FALLBACK_MS,
  type DrainVerdict,
} from "./lib/shutdown-budget.js";
import { drainStoreWritingManagers } from "./lib/shutdown-managers.js";
import { SessionStore } from "./core/session-store.js";
import { DelegationReconciler } from "./core/delegation-reconciler.js";
import type { SessionRecord } from "./core/types.js";
import { DELEGATION_TERMINAL_STATUSES } from "./core/types.js";
import { SessionRouter } from "./core/session-router.js";
import { turnStalenessBoundMs } from "./core/turn-watchdog.js";
import {
  sweepAgyMcpHomes,
} from "@seam/adapters";
import { remoteSessionManager } from "./core/remote-session-manager.js";
import { controllerQuotaProfiles } from "./core/quota/controller-profiles.js";
import { GROK_DISABLED_MESSAGE, isGrokDisabled } from "./core/parked-agents.js";
import { discordRenderer } from "./platforms/discord/renderer.js";
import { DiscordAdapter } from "./platforms/discord/adapter.js";
import { GoogleChatAdapter } from "./platforms/google-chat/adapter.js";
import { GoogleChatSpaceEvents } from "./platforms/google-chat/space-events.js";
import { prepareGoogleChatSpaceSelection, bindGoogleChatSessionSpace } from "./platforms/google-chat/session-spaces.js";
import { GoogleChatSpaceSubscriptions } from "./platforms/google-chat/space-subscriptions.js";
import { GoogleDriveUploader } from "./core/files/google-drive-upload.js";
import { loadGoogleDriveUploadConfig } from "./core/files/google-drive-config.js";
import { GoogleRestApi } from "./platforms/google-chat/api.js";
import { multiplexChatAdapters } from "./platforms/google-chat/multiplex.js";
import { Orchestrator } from "./platforms/discord/orchestrator.js";
import { DEFAULT_THREAD_NAMER_CONFIG } from "./platforms/discord/thread-namer.js";
import { buildGlobalMcpServers } from "./mcp.js";
import { startTunnelGistPublisher } from "./lib/tunnel-gist.js";
import { ScheduledPromptManager } from "./core/scheduled-prompts/manager.js";
import { createScheduleListPorts } from "./core/schedule-list.js";
import { scheduleBuilderDefaults } from "./core/schedule-ui.js";
import { WakeManager } from "./core/wake/manager.js";
import { ParkedPromptManager } from "./core/parked-prompts/manager.js";
import { WarmSetManager } from "./core/warm-set/manager.js";
import { WatchManager } from "./core/watch/manager.js";
import { LiveHelpManager } from "./core/live-help/manager.js";
import { VoiceConsoleManager } from "./core/voice-console/manager.js";
import { VoiceConsoleController } from "./platforms/discord/voice-console-controller.js";
import {
  inertVoiceConsoleText,
  truncateVoiceConsoleText,
} from "./platforms/discord/voice-console-components.js";
import { VoiceLeaseManager } from "./core/voice-lease.js";
import { evaluateWatch } from "./core/watch/evaluate.js";
import { createRuntimeDispatchWatcher } from "./core/dispatch/watcher.js";
import { reconcileCompletedDoneFiles } from "./core/dispatch/done-reconcile.js";
import { bindDoneDeliveryResolver, DoneRetention } from "./core/dispatch/done-retention.js";
import { dispatchDirs, enqueueDispatchSpec, type DispatchSpec } from "./core/dispatch/types.js";
import { SeamTokenRegistry } from "./core/mcp/token-registry.js";
import { SeamMcpServer, KERNEL_MCP_TOOL_NAMES } from "./core/mcp/seam-mcp-server.js";
import { listSpaceEntries } from "./core/mcp/space-inventory.js";
import { listSiblingThreadEntries } from "./core/mcp/thread-inventory.js";
import { watchChannelPresets } from "./core/config-reload.js";
import { BridgeHub } from "./core/bridge-hub.js";
import { ServerStatusCard } from "./core/server-status-card.js";
import type { BridgeAgent } from "./core/server-status.js";
import {
  ChoiceResultHub,
  reconcileInterruptedChoiceAdmissions,
} from "./core/choice/result.js";
import { ChoiceIngest } from "./core/choice/ingest.js";
import { resolveIngestPublicBase, resolvePublicBridgeWsUrl } from "./core/mcp-url.js";
import fs from "node:fs";
import { projectAttemptCompletions } from "./core/dispatch/attempt-recovery.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { loadOrCreateLocalBridgeCredential } from "./core/local-bridge-credential.js";
import { ModelValueStore } from "./core/model-value/store.js";
import { ModelMetadataStore } from "./core/model-metadata/store.js";
import { ArtificialAnalysisMetadataSource } from "./core/model-metadata/artificial-analysis.js";
import { fetchCopilotPricing } from "./core/model-value/sources.js";
import { ModelIntelligenceStore } from "./core/model-intelligence/store.js";
import { ModelIntelligenceManager } from "./core/model-intelligence/manager.js";
import { ModelCatalogService, ModelCatalogStore } from "./core/model-catalog/index.js";
import { ModelHideList } from "./core/model-catalog/hide-list.js";
import { visibleModelMetadata, visibleModelRankings, visibleModelValueRows } from "./core/model-catalog/listings.js";
import type { AdapterCatalogCandidate, AgentAdapter } from "@seam/adapters";
import { ModelValueRankingsCard } from "./core/model-value/rankings-card.js";
import { createAdapterMessageReaders } from "./core/message-reader.js";
import { GoogleChatHistoryReader } from "./core/messages/google-chat-history.js";
import type { ServiceStatusMcpView } from "./core/service-status/mcp-view.js";
import { planAgyIdentityMigration, readAgyHandleOwnership } from "./core/agy-identity-migration.js";
import { PluginHost } from "./plugins/host.js";
import { BUILTIN_PLUGINS } from "./plugins/builtins.js";
import { buildSeamCommand, buildSeamAdminCommand } from "./platforms/discord/commands.js";

async function main(): Promise<void> {
  const controllerInstanceId = randomUUID();
  bootObserver.begin(path.resolve(process.env.DATA_DIR || "data"), readGitIdentity(), controllerInstanceId);
  const config = loadConfig();
  const plugins = new PluginHost(logger, {
    slash: [buildSeamCommand().toJSON(), buildSeamAdminCommand().toJSON()], mcp: KERNEL_MCP_TOOL_NAMES,
    storageRoot: config.DATA_DIR,
    storageAliases: { "service-status": {
      "service-status.sqlite": path.join(config.DATA_DIR, "service-status.sqlite"),
      "service-status-card.json": path.join(config.DATA_DIR, "service-status-card.json"),
    }, quota: { "agent-quota-card.json": path.join(config.DATA_DIR, "agent-quota-card.json") },
      presets: { "presets.sqlite": path.join(config.DATA_DIR, "seam.db") } },
  });
  await plugins.loadBuiltins(BUILTIN_PLUGINS);
  const ntfyTopicPrefix = config.SEAM_NTFY_TOPIC_PREFIX;
  if (config.SEAM_MCP_ENABLED && ntfyTopicPrefix) {
    await plugins.loadBuiltins([{ id: "ntfy", load: async () => {
      const { createNtfyPlugin } = await import("./plugins/ntfy/index.js");
      return createNtfyPlugin(ntfyTopicPrefix);
    } }]);
  }
  // Thread agent/model choices are saved in the presets file; with none
  // configured every switch was refused, so a fresh install keeps one here.
  if (!config.CHANNEL_PRESETS_FILE) {
    const file = path.join(config.DATA_DIR, "channel-presets.json");
    if (!fs.existsSync(file)) {
      fs.mkdirSync(config.DATA_DIR, { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ channels: {}, threads: {}, bridges: {} }, null, 2)}\n`);
    }
    Object.assign(config, { CHANNEL_PRESETS_FILE: file }, loadBootChannelPresets(file));
  }
  const localBridgeCredential = await loadOrCreateLocalBridgeCredential(config.DATA_DIR);
  setAgentLocationDeny(config.AGENT_LOCATION_DENY);
  console.log(`[BOOT] Loaded REPO_EMOJIS with ${config.REPO_EMOJIS.size} entries.`);
  logger.info(
    {
      agent: config.DEFAULT_AGENT,
      model: config.DEFAULT_MODEL,
      reposRoot: config.REPOS_ROOT,
      dataDir: config.DATA_DIR,
    },
    "seam-acp starting"
  );
  // #493: normal disposal removes each session HOME; this bounded startup pass
  // is only for crash residue. A cap/error leaves some residue for the next
  // boot while the bot and every adapter continue starting normally.
  const agyHomeSweep = await sweepAgyMcpHomes();
  if (agyHomeSweep.removedHomes > 0) {
    logger.info(agyHomeSweep, "removed orphaned AGY session HOMEs");
  }
  if (agyHomeSweep.bounded || agyHomeSweep.failedHomes > 0) {
    logger.warn(agyHomeSweep, "AGY session HOME sweep incomplete; residue retained for a later boot");
  }
  // #74: an id in BOTH admin and participant sets is an admin, not a restricted
  // participant. Silently picking one is how a privilege bug hides — name them.
  const adminParticipantOverlap = adminParticipantOverlapIds(config);
  if (adminParticipantOverlap.length > 0) {
    logger.warn(
      { overlappingUserIds: adminParticipantOverlap },
      `SEAM_CONFIG_ADMIN_USER_IDS and SEAM_PARTICIPANT_USER_IDS overlap — admin wins; these ids are NOT restricted participants: ${adminParticipantOverlap.join(", ")}`
    );
  }

  let mcpHttpHandle:
    | ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>)
    | undefined;
  let ingestHttpHandle:
    | ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>)
    | undefined;
  let testInteractionHandle:
    | ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>)
    | undefined;
  let testInventoryHandle:
    | ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>)
    | undefined;
  let testRestartHandle:
    | ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>)
    | undefined;
  let testDispatchHandle:
    | ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>)
    | undefined;
  const health = startHealthServer(config.HEALTH_PORT, logger, {
    boot: () => bootObserver.snapshot(),
    disabledFeatures: () => configDisabledFeatures(config),
    onMcp: (req, res) => {
      if (!mcpHttpHandle) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "mcp not ready" }));
        return;
      }
      return mcpHttpHandle(req, res);
    },
    ...(config.SEAM_TEST_DRIVER_KEY && config.SEAM_TEST_DRIVER_ACTOR_ID
      ? {
          onTestInteraction: (req: IncomingMessage, res: ServerResponse) => {
            if (!testInteractionHandle) {
              res.writeHead(503, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "test driver not ready" }));
              return;
            }
            return testInteractionHandle(req, res);
          },
          onTestRestart: (req: IncomingMessage, res: ServerResponse) => {
            if (!testRestartHandle) {
              res.writeHead(503, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "test restart driver not ready" }));
              return;
            }
            return testRestartHandle(req, res);
          },
          onTestDispatch: (req: IncomingMessage, res: ServerResponse) => {
            if (!testDispatchHandle) {
              res.writeHead(503, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "test dispatch driver not ready" }));
              return;
            }
            return testDispatchHandle(req, res);
          },
        }
      : {}),
    ...(config.SEAM_TEST_DRIVER_KEY
      ? {
          onTestInventory: (req: IncomingMessage, res: ServerResponse) => {
            if (!testInventoryHandle) {
              res.writeHead(503, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "test inventory not ready" }));
              return;
            }
            return testInventoryHandle(req, res);
          },
        }
      : {}),
    onIngest: (req, res) => {
      if (!ingestHttpHandle) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "ingest not ready" }));
        return;
      }
      return ingestHttpHandle(req, res);
    },
  });

  const seamDbPath = path.join(config.DATA_DIR, "seam.db");
  const store = new SessionStore(seamDbPath);
  const agyMigrationErrors = new Map<string, string>();
  if (config.AGY_NATIVE_RESTORE && !store.agyIdentityRestored()) {
    const pending = store.list(store.countSessions()).filter((record) => !store.hasAgyIdentityMigration(record.id));
    const binding = (record: ReturnType<SessionStore["list"]>[number]) => {
      const explicitAgent = config.threadPresets.get(record.channelRef)?.agent?.value
        ?? (record.parentRef ? config.channelPresets.get(record.parentRef)?.agent?.value : undefined);
      return { agent: explicitAgent ?? record.agentId, explicitAgent, location: resolveThreadLocation(config, record.channelRef) };
    };
    const refuse = (record: ReturnType<SessionStore["list"]>[number], error: Error) => {
      agyMigrationErrors.set(record.id, error.message);
      logger.error({ session: record.id, err: error }, "AGY identity migration disabled for this session");
    };
    try {
      const changes = planAgyIdentityMigration(
        pending,
        readAgyHandleOwnership(config.DATA_DIR, process.env.HOME ?? "", config.AGY_ACP_STATE_DIR ?? path.join(process.env.HOME ?? "", ".agy-acp")),
        binding, refuse,
      );
      store.applyAgyIdentityMigration(changes, { complete: agyMigrationErrors.size === 0 });
      logger.info({ total: changes.length, rebuildRequired: changes.filter((change) => change.rebuild).length }, "local AGY native identity restoration applied");
    } catch (error) {
      for (const record of pending) {
        const effective = binding(record);
        if (effective.location === "local" && ["agy", "agy-old"].includes(effective.agent)) refuse(record, error as Error);
      }
      logger.error({ err: error }, "AGY identity migration unavailable; unrelated sessions remain enabled");
    }
  }
  const modelValueStore = new ModelValueStore(seamDbPath, {
    inputTokens: config.MODEL_VALUE_STD_INPUT_TOKENS,
    outputTokens: config.MODEL_VALUE_STD_OUTPUT_TOKENS,
  });
  const modelMetadataStore = new ModelMetadataStore(seamDbPath);
  const modelIntelligenceStore = new ModelIntelligenceStore(seamDbPath);
  const modelCatalogStore = new ModelCatalogStore(seamDbPath);
  const artificialAnalysis = new ArtificialAnalysisMetadataSource(config.AA_API_KEY);
  const { servers: mcpServers } = buildGlobalMcpServers(logger, {
    dataDir: config.DATA_DIR,
  });

  const quotaProfiles = controllerQuotaProfiles(config, logger);
  // Agent-facing seam-MCP surface (#24). The shared HTTP server binds its port
  // later (after the adapter is up), so the router gets the token registry now
  // and a late-bound port getter; per-session injection happens at runtime start.
  const seamTokenRegistry = new SeamTokenRegistry({
    persistPath: path.join(config.DATA_DIR, "mcp-session-tokens.json"),
  });
  let seamMcpServer: SeamMcpServer | undefined;
  let bridgeHub: BridgeHub | undefined;
  let readServiceStatus: ServiceStatusMcpView["read"] | undefined;
  let stopCatalogBridgeRefresh: (() => void) | undefined;
  let stopBridgeUpdates: BridgeUpdaterHandle | undefined;
  let stopPermissionBridgeRecovery: (() => void) | undefined;
  let stopCatalogEnrichmentRefresh: (() => void) | undefined;

  const modelCatalog = new ModelCatalogService({
    store: modelCatalogStore,
    hideList: new ModelHideList(path.join(config.DATA_DIR, "model-hide.json"), logger),
    logger: logger.child({ mod: "model-catalog" }),
    bindings: () => {
      const bindings: Array<{ agentId: string; location: string }> = [];
      // Re-read durable observations on each orchestration pass so a
      // remote-only adapter first seen during this process remains part of
      // manual/scheduled refresh-all after its bridge disconnects.
      bindings.push(...modelCatalogStore.loadCurrentObservations()
        .filter(({ location }) => !bridgeHub?.get(location))
        .map(({ agentId, location }) => ({ agentId, location })));
      for (const bridge of bridgeHub?.listConnected() ?? []) {
        for (const [agentId, info] of bridge.agents) {
          if (info.installed) bindings.push({ agentId, location: bridge.bridgeId });
        }
      }
      // #622: keeps withheld bindings out of refresh-all and the fleet view.
      // The fetch refusal itself is `withheld` below, which covers callers
      // that never read this list (onBridgeReady, session, manual refresh).
      return withoutDeniedBindings(bindings, config.AGENT_LOCATION_DENY)
        .filter(({ agentId }) => !isGrokDisabled(agentId, config.GROK_ENABLED));
    },
    isOnline: ({ location }) => Boolean(bridgeHub?.isBridgeReady(location)),
    withheld: ({ agentId, location }) => isGrokDisabled(agentId, config.GROK_ENABLED) ? GROK_DISABLED_MESSAGE
      : isAgentLocationDenied(agentId, location, config.AGENT_LOCATION_DENY) ? "is withheld by AGENT_LOCATION_DENY" : null,
    scope: async ({ agentId, location }) => {
      if (!bridgeHub) throw new Error("bridge hub is not ready");
      return await bridgeHub.rpc(location, "describeModelCatalog", {}, agentId) as ReturnType<AgentAdapter["catalog"]["scope"]>;
    },
    fetch: async ({ agentId, location }): Promise<AdapterCatalogCandidate> => {
      if (!bridgeHub) throw new Error("bridge hub is not ready");
      return await bridgeHub.fetchModelCatalog(location, agentId) as AdapterCatalogCandidate;
    },
  });

  const router = new SessionRouter({
    logger,
    midturnReplyMode: config.SEAM_MIDTURN_REPLY_MODE,
    store,
    profiles: [],
    modelCatalog,
    claudeSessionOptions: {
      thinkingDisplay: config.CLAUDE_THINKING_DISPLAY,
    },
    profileMetadata: (id, location, retained) => bridgeHub?.agentMetadata(location, id, retained),
    profileIds: location => bridgeHub?.installedAgentsByHost(true).get(location)
      ?? modelCatalog.knownBindings().filter(binding => binding.location === location).map(binding => binding.agentId),
    profileCatalog: (id, location) => {
      return {
        scope: () => {
          const scope = bridgeHub?.agentMetadata(location, id, true)?.catalogScope
            ?? modelCatalog.lookup({ agentId: id, location }).snapshot?.candidate.scope;
          if (!scope) throw new Error(`catalog scope for ${id}@${location} is not available yet`);
          return scope;
        },
        fetch: async () => await bridgeHub!.fetchModelCatalog(location, id) as AdapterCatalogCandidate,
      };
    },
    profileSessions: (id, location) => {
      const capabilities = bridgeHub?.agentMetadata(location, id, true)?.sessionManagement;
      return capabilities ? remoteSessionManager(bridgeHub, location, id, capabilities) : undefined;
    },
    modelMetadata: modelMetadataStore,
    defaultAgentId: config.DEFAULT_AGENT,
    defaultAgentDisabledReason: config.defaultAgentDisabledReason,
    grokEnabled: config.GROK_ENABLED,
    agyMigrationErrors,
    defaultModel: config.DEFAULT_MODEL,
    // Legacy DEFAULT_AUTO_APPROVE=true overrides the policy default to "always".
    defaultPermissionMode: config.DEFAULT_AUTO_APPROVE
      ? "always"
      : config.DEFAULT_PERMISSION_POLICY,
    defaultPermissionModes: new Map([["google-chat", "always"]]),
    mcpServers,
    executionBridge: {
      muxForLocation: location => bridgeHub?.muxFor(location) ?? bridgeHub?.get(location)?.mux,
      isBridgeSession: (sessionId) => !!bridgeHub?.sessionBridgeId(sessionId),
      muxForSession: (sessionId) => {
        const id = bridgeHub?.sessionBridgeId(sessionId);
        return id ? bridgeHub?.muxFor(id) ?? bridgeHub?.get(id)?.mux : undefined;
      },
    },
    ...(config.SEAM_MCP_ENABLED
      ? {
          seamMcp: {
            registry: seamTokenRegistry,
            // `.port` throws before the server binds; treat unbound as "not yet
            // available" so an early runtime start just skips injection.
            getPort: () => {
              try {
                return seamMcpServer?.port;
              } catch {
                return undefined;
              }
            },
            getPublicUrl: () => bridgeHub?.mcpUrlForRemote(),
            isBridgeSession: (sessionId) => !!bridgeHub?.sessionBridgeId(sessionId),
            mcpServersForBridgeSpawn: (sessionId) =>
              bridgeHub?.mcpServersForBridgeSpawn(sessionId),
            bindSessionLocation: (sessionId, location) => {
              bridgeHub?.markSessionBridge(sessionId, location);
            },
          },
        }
      : {}),
    channelPresets: config.channelPresets,
    threadPresets: config.threadPresets,
    defaultCwd: config.REPOS_ROOT,
    bindSessionLocation: (sessionId, location) => {
      bridgeHub?.markSessionBridge(sessionId, location);
    },
    runtimeIdleTtlMs: config.RUNTIME_IDLE_TTL_SECONDS * 1000,
    // #442/#460: one silence observation. The prompt deadline fires when output
    // has been quiet for TURN_TIMEOUT_SECONDS. This bound is that deadline
    // plus the watchdog grace, so `stalled` is strictly later — it only stops
    // believing `busy` when the deadline did not end the turn. It is not a
    // second timer on the same instant.
    turnStalenessBoundMs: turnStalenessBoundMs(config.TURN_TIMEOUT_SECONDS),
  });
  installAgentLocationDeny(router, config.AGENT_LOCATION_DENY);
  router.startIdleReaper();

  // #249: one coordinator captures the operational catalog plus independent
  // source LKGs and atomically publishes metadata and value from exact inputs.
  const modelIntelligenceManager = new ModelIntelligenceManager({
    store: modelIntelligenceStore,
    logger: logger.child({ mod: "model-intelligence" }),
    source: artificialAnalysis,
    fetchPricing: (signal) => fetchCopilotPricing(fetch, signal),
    getCatalog: () => modelCatalog.fleetSnapshot(),
    scenario: {
      uncached_input_tokens: config.MODEL_VALUE_STD_INPUT_TOKENS,
      cached_input_tokens: config.MODEL_VALUE_STD_CACHED_INPUT_TOKENS,
      cache_write_tokens: config.MODEL_VALUE_STD_CACHE_WRITE_TOKENS,
      output_tokens: config.MODEL_VALUE_STD_OUTPUT_TOKENS,
      long_context_threshold_tokens: config.MODEL_VALUE_LONG_CONTEXT_THRESHOLD_TOKENS,
    },
  });
  // Enrichment must follow the operational generation, not merely its own
  // 12-hour clock. Each manager coalesces a publication behind any active
  // source fetch so a cold startup cannot finish with the pre-publication
  // empty catalog and remain stale until the next cron tick.
  stopCatalogEnrichmentRefresh = modelCatalog.onPublication(() => {
    modelIntelligenceManager.refreshForCatalogGeneration();
  });


  const renderer = discordRenderer;
  const testerBot = config.SEAM_TEST_BOT_TOKEN
    ? new TesterBot(config.SEAM_TEST_BOT_TOKEN, config.SEAM_TEST_BOT_CHANNEL_IDS)
    : undefined;
  const testDriver = config.SEAM_TEST_DRIVER_URL && config.SEAM_TEST_DRIVER_KEY
    ? new TestDriverClient(config.SEAM_TEST_DRIVER_URL, config.SEAM_TEST_DRIVER_KEY)
    : undefined;

  const adapter: DiscordAdapter = new DiscordAdapter({
    config,
    logger,
    plugins,
    slashHandler: async (interaction) => {
      await orchestrator.handleSlashInteraction(interaction);
    },
    autocompleteHandler: async (interaction) => {
      await orchestrator.handleAutocompleteInteraction(interaction);
    },
  });
  const googleChatApi = config.GOOGLE_CHAT_PROJECT_ID && config.GOOGLE_CHAT_CREDENTIALS_FILE
    ? new GoogleRestApi(config.GOOGLE_CHAT_CREDENTIALS_FILE, config.GOOGLE_CHAT_PROJECT_ID, config.GOOGLE_CHAT_MEDIA_TOKEN_FILE) : undefined;
  const googleChat = googleChatApi && config.GOOGLE_CHAT_SUBSCRIPTION
    ? new GoogleChatAdapter({
      api: googleChatApi,
      historyReader: new GoogleChatHistoryReader({ credentialsFile: config.GOOGLE_CHAT_CREDENTIALS_FILE!,
        isOwnMessage: message => store.googleChatSpaces.isOwnMessage(message) }),
      mediaUser: config.GOOGLE_CHAT_MEDIA_USER,
      nativeImages: Boolean(config.GOOGLE_CHAT_MEDIA_TOKEN_FILE && config.GOOGLE_CHAT_MEDIA_USER),
      subscription: config.GOOGLE_CHAT_SUBSCRIPTION,
      allowedUserIds: config.GOOGLE_CHAT_ALLOWED_USER_IDS,
      allowedSpaceIds: config.GOOGLE_CHAT_ALLOWED_SPACE_IDS,
      spaceEvents: config.GOOGLE_CHAT_TOPIC ? new GoogleChatSpaceEvents({
        api: googleChatApi, pubsubTopic: config.GOOGLE_CHAT_TOPIC, store: store.googleChatSpaces,
        allowedSpaceIds: config.GOOGLE_CHAT_ALLOWED_SPACE_IDS, logger: logger.child({ platform: "google-chat", mod: "space-events" }),
        isSessionSpace: name => store.getByChannel("google-chat", name.slice("spaces/".length))?.channelRef === name.slice("spaces/".length)
          || store.createdGoogleChatSpace(name),
        subscriptions: new GoogleChatSpaceSubscriptions({ pubsubTopic: config.GOOGLE_CHAT_TOPIC,
          credentialsFile: config.GOOGLE_CHAT_CREDENTIALS_FILE, logger: logger.child({ platform: "google-chat", mod: "space-events" }) }),
      }) : undefined,
      defaultCwd: config.GOOGLE_CHAT_DEFAULT_CWD ?? config.REPOS_ROOT,
      defaultLocation: config.GOOGLE_CHAT_DEFAULT_LOCATION,
      driveUploader: (() => {
        const drive = loadGoogleDriveUploadConfig({
          GOOGLE_CHAT_CREDENTIALS_FILE: config.GOOGLE_CHAT_CREDENTIALS_FILE,
          GOOGLE_CHAT_DRIVE_FOLDER_ID: config.GOOGLE_CHAT_DRIVE_FOLDER_ID,
          GOOGLE_CHAT_DRIVE_SHARING_POLICY: config.GOOGLE_CHAT_DRIVE_SHARING_POLICY,
          GOOGLE_CHAT_DRIVE_DOMAIN: config.GOOGLE_CHAT_DRIVE_DOMAIN,
          GOOGLE_CHAT_DRIVE_SPACE_FOLDERS: config.GOOGLE_CHAT_DRIVE_SPACE_FOLDERS,
        });
        return drive ? new GoogleDriveUploader(drive) : undefined;
      })(),
      logger: logger.child({ platform: "google-chat" }),
    }) : undefined;
  const chatAdapter = googleChat
    ? multiplexChatAdapters([adapter, googleChat], id => store.getByChannelRef(id)?.platform ?? "discord")
    : adapter;

  const serviceStatusEnabled = config.SERVICE_STATUS_ENABLED ?? Boolean(config.DISCORD_SERVICE_STATUS_THREAD_ID);
  if (serviceStatusEnabled) {
    await plugins.loadBuiltins([{ id: "service-status", load: async () => {
      const { createServiceStatusPlugin } = await import("./plugins/service-status/index.js");
      const serviceStatus = createServiceStatusPlugin(adapter);
      readServiceStatus = serviceStatus.read;
      return serviceStatus.plugin;
    } }], { "service-status": config });
  }

  await plugins.loadBuiltins([{ id: "quota", load: async () => {
    const { createUsageProviderPort } = await import("./core/quota/usage-provider.js");
    const { createQuotaPlugin } = await import("./plugins/quota/index.js");
    const usage = createUsageProviderPort({ profiles: quotaProfiles.profiles, agyRuntime: quotaProfiles.agyRuntime, grokCliPath: config.GROK_CLI_PATH,
      ollamaUsageCliPath: config.OLLAMA_USAGE_CLI_PATH, ollamaCloudEnabled: config.OLLAMA_CLOUD_ENABLED,
      liveRequest: id => { const runtime = router.getRuntime(id); return runtime ? (method, params) => runtime.request(method, params) : undefined; } });
    return createQuotaPlugin({ usage, bindings: usage.bindings,
      agents: () => (bridgeHub?.listConnected() ?? []).flatMap(bridge => [...bridge.agents].map(([id, info]) => ({
        id, displayName: info.metadata?.displayName ?? id, brand: info.metadata?.brand,
      }))),
      resolve: (threadId, parentId) => {
      if (!parentId) return undefined;
      const record = router.ensureSessionRecord({ platform: "discord", channelRef: threadId, parentRef: parentId, cwd: config.REPOS_ROOT });
      const resolved = router.describeConfig(record);
      const binding = usage.binding(resolved.agent.value, record.id, resolved.location.value);
      return router.getProfile(binding.agentId, binding.location)?.brand === "vertex"
        ? { ...binding, provider: null, quotaAvailable: false } : binding;
    }, card: { sendLayout: adapter.sendLayout.bind(adapter), editLayout: adapter.editLayout.bind(adapter),
      sendPanel: adapter.sendPanel.bind(adapter), editPanel: adapter.editPanel.bind(adapter),
      pinMessage: adapter.pinMessage.bind(adapter), deleteMessage: adapter.deleteMessage.bind(adapter), bumpThread: adapter.bumpThread.bind(adapter) } });
  } }], { quota: config });

  const orchestrator = new Orchestrator({
    logger,
    fences: plugins.fences,
    plugins,
    config,
    adapter: chatAdapter,
    router,
    store,
    renderer,
    modelCatalog,
    refreshModelIntelligence: (forceSources) => modelIntelligenceManager.refresh({ forceSources }),
  });

  googleChat?.setCommandDeps({ store, router, mutation: orchestrator.getConfigMutation(), runtimeTransition: orchestrator.getRuntimeTransition(),
    configPlan: orchestrator.getConfigApplyPlan(), modelCatalog,
    deliveryForChannel: (channel, messageId) => orchestrator.deliveryForChannel(channel, messageId),
    scheduleList: { adminUserIds: config.GOOGLE_CHAT_ADMIN_USER_IDS,
      ports: { ...createScheduleListPorts({ store, manager: () => scheduledManager, runNow: (id, onReserved) =>
        orchestrator.runScheduledPrompt(id, undefined, false, undefined, onReserved) }),
        reposRoot: config.REPOS_ROOT, builderDefaults: channel => scheduleBuilderDefaults({ config, router, modelCatalog }, channel) } },
    cancelChannel: channel => orchestrator.cancelChannel(channel),
    submitUserMessage: msg => orchestrator.submitUserMessage(msg),
    messagesWhileBusy: channel => orchestrator.messagesWhileBusy(channel),
    setMessagesWhileBusy: (channel, mode) => orchestrator.setMessagesWhileBusy(channel, mode) });
  googleChat?.installSessionSpaces({ config,
    prepare: snapshot => prepareGoogleChatSpaceSelection(snapshot, { router, modelCatalog,
      configPlan: orchestrator.getConfigApplyPlan(), defaultCwd: config.REPOS_ROOT }),
    bind: (channel, snapshot, actor) => bindGoogleChatSessionSpace(channel, snapshot,
      { store, router, mutation: orchestrator.getConfigMutation() }, actor) });
  if (googleChat) await plugins.loadBuiltins([{ id: "session-move", load: async () => {
    const { GoogleChatSessionMove } = await import("./core/session-move.js");
    const { createSessionMovePlugin } = await import("./plugins/session-move/index.js");
    const move = new GoogleChatSessionMove({ store, router, runtime: orchestrator.getRuntimeTransition(), logger,
      isChannelBusy: channel => orchestrator.isChannelBusy(channel),
      sendMessage: (channel, text) => googleChat.sendChannelNotice(channel, text),
      identityCommitted: session => orchestrator.flushIdentityEffects(session),
    });
    return createSessionMovePlugin(input => move.move(input));
  } }]);
  await plugins.loadBuiltins([{ id: "tts-attach", load: async () => {
    const { createTtsAttachPlugin } = await import("./plugins/tts-attach/index.js");
    return createTtsAttachPlugin((caller, input) => orchestrator.prepareReplyAudio(caller, input));
  } }]);
  await orchestrator.loadPlugins();
  orchestrator.install();

  const choiceResults = new ChoiceResultHub({
    store,
    logger: logger.child({ mod: "choice-result" }),
  });
  orchestrator.setChoiceResults(choiceResults);
  const ingestPublicBase = (): string => {
    let tunnel: string | null = null;
    try {
      tunnel = fs.readFileSync(path.join(config.DATA_DIR, "tunnel-url.txt"), "utf8").trim() || null;
    } catch {
      tunnel = null;
    }
    const ws = resolvePublicBridgeWsUrl({
      configured: config.SEAM_BRIDGE_PUBLIC_URL,
      tunnelUrl: tunnel,
      healthPort: config.HEALTH_PORT,
    });
    return resolveIngestPublicBase({
      ingestPublicUrl: config.SEAM_INGEST_PUBLIC_URL,
      bridgeWsUrl: ws,
      healthPort: config.HEALTH_PORT,
    });
  };
  const choiceIngest = new ChoiceIngest({
    store,
    results: choiceResults,
    logger: logger.child({ mod: "ingest" }),
    enqueue: (spec) => enqueueDispatchSpec(config.DATA_DIR, spec, store.turnAttempts),
    destLive: (card, optionIndex) => orchestrator.inspectChoiceDestLive(card, optionIndex),
    threadLive: (threadId) => orchestrator.inspectThreadLive(threadId),
    authoringSession: (channelRef) => store.getByChannel("discord", channelRef),
    authoringCwd: (record) => router.effectiveCwd(record),
    publicBase: ingestPublicBase,
    waitMs: config.SEAM_INGEST_WAIT_MS,
    bodyMax: config.SEAM_INGEST_BODY_MAX,
    ratePerMin: config.SEAM_INGEST_RATE_PER_MIN,
    defaultModel: (record) => record
      ? router.describeConfig(record).model.value
      : modelCatalog.model({ agentId: config.DEFAULT_AGENT, location: "local" }, "default")?.id ?? "default",
  });
  orchestrator.setIngestUrl(() => choiceIngest.ingestUrl());
  ingestHttpHandle = (req, res) => choiceIngest.handle(req, res);

  bridgeHub = new BridgeHub({
    logger,
    config,
    httpServer: health,
    mutation: orchestrator.getConfigMutation(),
    getMcpPort: () => {
      try {
        return seamMcpServer?.port;
      } catch {
        return undefined;
      }
    },
    getMcpRegistry: () => seamTokenRegistry,
    healthPort: config.HEALTH_PORT,
    dataDir: config.DATA_DIR,
    localBridgeTokenHash: localBridgeCredential.tokenHash,
  });
  orchestrator.setBridgeHub(bridgeHub);
  stopBridgeUpdates = await installBridgeUpdater(bridgeHub, logger);
  stopPermissionBridgeRecovery = bridgeHub.onBridgeReady(location => {
    orchestrator.recoverPermissionCards(location);
    void orchestrator.recoverWaitingTurns(location).catch(err => logger.warn({ err, location }, "waiting-turn recovery deferred"));
  });
  // Slots outlive controllers; rebind sessions before reaping true orphans.
  bridgeHub.onBridgeReady((location) => orchestrator.sweepUnownedSlots(location));
  stopCatalogBridgeRefresh = bridgeHub.onBridgeReady((location) => {
    const bridge = bridgeHub?.get(location);
    for (const [agentId, info] of bridge?.agents ?? []) {
      if (info.installed) void modelCatalog.refresh({ agentId, location }, "startup");
    }
  });

  // Wire the ask-the-user callback now that both the router and the adapter
  // exist. Router calls this when a session's policy is "ask".
  router.setAskUser((record, req, context) => orchestrator.requestPermission(record, req, context.requestId));

  const restartAfter = chatAdapter.catchUpMessagesAfter ? store.newestInboundMessageId(chatAdapter.platform) ?? null : null;
  // Before intake opens, so no park is still being written.
  await orchestrator.sweepParkedFiles().catch((err) => logger.warn({ err }, "parked file sweep failed"));
  await chatAdapter.start();
  if (config.SEAM_TEST_DRIVER_KEY && config.SEAM_TEST_DRIVER_ACTOR_ID) {
    testInteractionHandle = makeTestInteractionHandler({
      key: config.SEAM_TEST_DRIVER_KEY,
      actorId: config.SEAM_TEST_DRIVER_ACTOR_ID,
      inject: (spec, actorId) => adapter.injectTestInteraction(spec, actorId),
      logger,
    });
    const restartUnit = (unit: string): void => {
      const child = spawn("sudo", ["-n", "systemctl", "restart", unit], {
        detached: true,
        stdio: "ignore",
      });
      child.on("error", (err) => logger.error({ err, unit }, "test systemd restart failed to launch"));
      child.unref();
    };
    testRestartHandle = makeTestRestartHandler({
      key: config.SEAM_TEST_DRIVER_KEY,
      logger,
      prepare: (action) => {
        const needsBridge = action === "bridge" || action === "controller_bridge";
        const needsSessiond = action === "sessiond";
        const unit = needsBridge
          ? config.SEAM_TEST_DRIVER_BRIDGE_UNIT
          : needsSessiond
            ? config.SEAM_TEST_DRIVER_SESSIOND_UNIT
            : undefined;
        if ((needsBridge || needsSessiond) && !unit) {
          throw new Error(`test restart unit is not configured for ${action}`);
        }
        return () => {
          if (unit) restartUnit(unit);
          if (action === "controller" || action === "controller_bridge") {
            writeRestartSentinel(config.DATA_DIR);
          }
        };
      },
    });
    logger.warn({ actorId: config.SEAM_TEST_DRIVER_ACTOR_ID }, "test interaction driver enabled");
    logger.warn("test durability restart driver enabled");
    testDispatchHandle = makeTestDispatchHandler({
      key: config.SEAM_TEST_DRIVER_KEY,
      logger,
      enqueue: ({ id, channelId, prompt }) => enqueueDispatchSpec(config.DATA_DIR, {
        id,
        target: channelId,
        prompt,
        originPrompt: prompt,
        session: "live",
        kind: "wake",
        correlationId: id,
        createdUtc: new Date().toISOString(),
      }, store.turnAttempts),
    });
    logger.warn("test dispatch driver enabled");
  }
  if (config.SEAM_TEST_DRIVER_KEY) {
    testInventoryHandle = makeTestInventoryHandler({
      key: config.SEAM_TEST_DRIVER_KEY,
      inventory: () => {
        const identity = readGitIdentity();
        const configured = [...new Set((bridgeHub?.listConnected() ?? []).flatMap(bridge => [...bridge.agents.keys()]))].sort();
        return {
          controllerInstanceId,
          ...identity,
          bridges: (bridgeHub?.listConnected() ?? []).map((bridge) => ({
            host: bridge.bridgeId,
            instanceId: bridge.instanceId,
            ready: bridgeHub?.isBridgeReady(bridge.bridgeId) ?? false,
            agents: configured.map((agentId) => {
              const observed = bridge.agents.get(agentId);
              if (isAgentLocationDenied(agentId, bridge.bridgeId, config.AGENT_LOCATION_DENY)) {
                return {
                  id: agentId,
                  installed: observed?.installed ?? false,
                  ready: false,
                  withheld: true,
                  reason: "withheld by AGENT_LOCATION_DENY",
                };
              }
              if (!observed) {
                return {
                  id: agentId,
                  installed: false,
                  ready: false,
                  reason: "not reported by bridge (disabled or unavailable)",
                };
              }
              return {
                id: agentId,
                installed: observed.installed,
                ready: observed.ready,
                ...(!observed.ready
                  ? { reason: observed.reason ?? (observed.installed ? "not ready" : "not installed") }
                  : {}),
              };
            }),
          })),
        };
      },
    });
    logger.warn("test inventory driver enabled");
  }
  await orchestrator.recoverElicitations().catch((err) => {
    logger.warn({ err }, "elicitation recovery failed");
  });
  void orchestrator.catchUpAfterRestart(restartAfter).catch((err) => {
    logger.warn({ err }, "restart message catch-up failed");
  });
  // Reads were available from SQLite before Discord connected. Provider/CLI
  // work begins only now and is deliberately not awaited.
  modelCatalog.start();
  modelIntelligenceManager.start();

  const providerStatus = (agentId: string): string | undefined => {
    const sourceId = providerSourceForAgent(agentId);
    if (!sourceId || !readServiceStatus) return undefined;
    try {
      const source = readServiceStatus({ sourceIds: [sourceId] }).sources[0];
      if (!source) return undefined;
      if (source.reportedStatus === "operational" && source.observation.health === "ok") {
        return undefined;
      }
      return `${source.label} reports ${source.reportedStatus}; observation ${source.observation.health}`;
    } catch {
      return undefined;
    }
  };
  const stagingCanary = testerBot && testDriver && config.SEAM_CANARY_STAGING_CHANNEL_ID
    ? new StagingCanaryRunner({
        testerBot,
        testDriver,
        dataDir: config.DATA_DIR,
        stagingChannelId: config.SEAM_CANARY_STAGING_CHANNEL_ID,
        providerStatus,
      })
    : undefined;
  const selfCanaryChannelId = config.SEAM_CANARY_SELF_CHANNEL_ID
    ?? config.SEAM_CANARY_RESULT_CHANNEL_ID;
  const selfCanary = selfCanaryChannelId && bridgeHub
    ? new SelfCanaryRunner({
        dataDir: config.DATA_DIR,
        defaultAgent: config.DEFAULT_AGENT,
        agentCost: (host, agent, threadId) => {
          const record = threadId ? store.getByChannel("discord", threadId) : null;
          const model = record ? router.describeConfig(record).model.value
            : modelCatalog.models({ agentId: agent, location: host }).find(model => model.default)?.id;
          if (!model) return undefined;
          const pricing = modelMetadataStore.getAll().find(row => row.agent_models.some(binding =>
            binding.agent === agent && binding.id === model && (!binding.location || binding.location === host)))?.pricing;
          return pricing?.blended_per_million ?? (pricing?.input_per_million != null && pricing.output_per_million != null
            ? pricing.input_per_million + pricing.output_per_million : undefined);
        },
        inventory: () => {
          const configured = [...new Set(bridgeHub!.listConnected().flatMap(bridge => [...bridge.agents.keys()]))].sort();
          return {
            expectedHosts: [...new Set(["local",
              ...stopBridgeUpdates!.targets.filter(target => !target.excluded).map(target => target.bridgeId)])],
            bridges: bridgeHub!.listConnected().map((bridge) => ({
              host: bridge.bridgeId,
              ready: bridgeHub!.isBridgeReady(bridge.bridgeId),
              agents: configured.map((agentId) => {
                const observed = bridge.agents.get(agentId);
                if (isAgentLocationDenied(agentId, bridge.bridgeId, config.AGENT_LOCATION_DENY)) {
                  return {
                    id: agentId,
                    installed: observed?.installed ?? false,
                    ready: false,
                    withheld: true,
                    reason: "withheld by AGENT_LOCATION_DENY",
                  };
                }
                if (!observed) {
                  return {
                    id: agentId,
                    installed: false,
                    ready: false,
                    reason: "not reported by bridge (disabled or unavailable)",
                  };
                }
                return {
                  id: agentId,
                  installed: observed.installed,
                  ready: observed.ready,
                  ...(!observed.ready
                    ? { reason: observed.reason ?? (observed.installed ? "not ready" : "not installed") }
                    : {}),
                };
              }),
            })),
          };
        },
        createThread: (host, agent, name) =>
          orchestrator.createCanaryThread(selfCanaryChannelId, host, agent, name),
        threadExists: async (threadId) => {
          if (!adapter.getThreadLiveState) throw new Error("adapter cannot verify canary threads");
          return (await adapter.getThreadLiveState({ platform: "discord", id: threadId })) !== undefined;
        },
        dispatchTurn: async (threadId, prompt, dispatchId) =>
          orchestrator.dispatchCanaryTurn({
            id: dispatchId,
            target: threadId,
            prompt,
            session: "live",
            kind: "handoff",
            correlationId: dispatchId,
            stream: true,
            createdUtc: new Date().toISOString(),
          }),
        providerStatus,
      })
    : undefined;

  let runCanary:
    | ((target: CanaryTarget, options?: CanaryRunOptions) => Promise<CanaryRunResult>)
    | undefined;
  if (stagingCanary || selfCanary) {
    runCanary = async (target, options) => {
      if (target === "staging") {
        if (!stagingCanary || !config.SEAM_CANARY_RESULT_CHANNEL_ID) {
          throw new Error("staging canary is not configured on this deployment");
        }
        const result = await stagingCanary.run(target, options);
        return publishCanaryCard({
          result,
          adapter,
          channelId: config.SEAM_CANARY_RESULT_CHANNEL_ID,
          dataDir: config.DATA_DIR,
          logger,
        });
      }
      if (options?.durability) throw new Error("durability is available only for target staging");
      if (!selfCanary || !selfCanaryChannelId) {
        throw new Error("self canary is not configured on this deployment");
      }
      const result = await selfCanary.run(target);
      return publishCanaryCard({
        result,
        adapter,
        channelId: selfCanaryChannelId,
        dataDir: config.DATA_DIR,
        logger,
      });
    };
    orchestrator.setCanaryRunner(runCanary);
  }

  // Start the shared seam-MCP server now that the adapter exists (peek reads
  // threads through it). Its ephemeral port feeds the router's late-bound
  // getPort, so per-session injection works from here on. The tools only
  // enqueue dispatch specs / read threads — the DispatchWatcher + report-back
  // do the rest.
  if (config.SEAM_MCP_ENABLED) {
    const { reader: messageReader, search: messageSearch } = createAdapterMessageReaders(chatAdapter, { logger });
    const threadSessionControl = orchestrator.getRuntimeTransition();
    orchestrator.setSelfMigrationHandler((target, prepared) =>
      threadSessionControl.executeSelfMigration(target, prepared)
    );
    seamMcpServer = new SeamMcpServer({
      logger,
      pluginTools: plugins.mcp,
      ...(testerBot ? { testerBot } : {}),
      ...(testDriver ? { testDriver } : {}),
      ...(runCanary
        ? {
            runCanary: async (target: CanaryTarget, options?: CanaryRunOptions) =>
              formatCanaryResult(await runCanary!(target, options)),
          }
        : {}),
      resolveSession: (token) => {
        const sid = seamTokenRegistry.resolve(token);
        if (!sid) return undefined;
        return store.get(sid) ?? orchestrator.resolveIngestJob(sid);
      },
      enqueueDispatch: (spec) => enqueueDispatchSpec(config.DATA_DIR, spec, store.turnAttempts),
      dispatchResponderUserId: (caller) => orchestrator.dispatchResponderUserId(caller),
      resolveThread: (threadId, platform) => platform ? store.getByChannel(platform, threadId) : store.getByChannelRef(threadId),
      getThreadLiveState: (threadId, platform) =>
        chatAdapter.getThreadLiveState!({ platform: platform ?? store.getByChannelRef(threadId)?.platform ?? "discord", id: threadId }),
      configureThread: async (caller, target, input) => {
        const outcome = await threadSessionControl.configure(caller, target, input);
        if (!outcome.ok) return outcome;
        const presentation = await orchestrator.presentThreadConfigurationChange(
          caller,
          target,
          outcome
        );
        return {
          ...outcome,
          confirmationPosted: presentation.confirmationPosted,
          threadIdentityUpdated: presentation.threadIdentityUpdated,
          warnings: presentation.warning
            ? [...outcome.warnings, presentation.warning]
            : outcome.warnings,
        };
      },
      rebuildThread: (target) => orchestrator.rebuildThreadFromDiscord(target),
      resetThreadSession: (target) => threadSessionControl.reset(target),
      prepareSelfMigration: (caller, input) =>
        threadSessionControl.prepareSelfMigration(caller, input),
      ...(messageReader
        ? {
            readMessages: (threadId, input) => messageReader.readMessages(threadId, input),
            searchMessages: (input) => messageSearch!.search(input),
          }
        : {}),
      getModelValueRankings: (options, caller) => {
        const current = caller ? router.describeConfig(caller) : undefined;
        return visibleModelRankings(modelCatalog, modelValueStore.getRankings(options), current ? {
          agentId: current.agent.value, location: current.location.value, model: current.model.value,
        } : undefined);
      },
      getModelMetadata: (idOrSlug) => modelMetadataStore.get(idOrSlug),
      queryModelMetadata: (options, caller) => {
        const current = caller ? router.describeConfig(caller) : undefined;
        const result = modelMetadataStore.query(options, (rows) => visibleModelMetadata(modelCatalog, rows, current ? {
          agentId: current.agent.value, location: current.location.value, model: current.model.value,
        } : undefined));
        return result;
      },
      // NO inspect_image BACKEND (#377). The only one was an agy-package
      // sidecar, removed with that agent: 0 sessions and 0 turn attempts for
      // agy-package, 0 for ollama-cloud (its only permitted caller), and
      // OLLAMA_CLOUD_ENABLED=false, so the gate here refused before the
      // sidecar was ever reached. Structurally unreachable, not merely idle.
      //
      // The `inspectImage` dep is left OPTIONAL rather than removed: it is an
      // extension point, and `toolInspectImage` already answers an absent
      // backend with "inspect_image is not configured on this deployment".
      // `visionMode: "tool"` is a catalog property any future model may
      // carry, so the routing that leads here stays live and generic — what
      // was removed is one unverifiable backend, not the interface.
      // Agent-scheduled wake events (#59): arm/cancel a one-shot self-resumption
      // for the calling thread. The orchestrator owns the loop-safety guards and
      // the DB row; the WakeManager sweeper fires it via the dispatch queue.
      scheduleWake: (record, req) => orchestrator.scheduleWake(record, req),
      cancelWake: (record, id) => orchestrator.cancelWake(record, id),
      createChoice: (record, spec) => orchestrator.createChoice(record, spec),
      cancelChoice: (record, id) => orchestrator.cancelChoice(record, id),
      listChoices: (record, channel) => orchestrator.listChoices(record, channel),
      getChoice: (record, id) => orchestrator.getChoice(record, id),
      selectChoice: (record, input) => orchestrator.selectChoice(record, input),
      submitResult: (record, value) => orchestrator.submitChoiceResult(record, value),
      createIngest: (record, spec) => orchestrator.createIngest(record, spec),
      cancelIngest: (record, id) => orchestrator.cancelIngest(record, id),
      createLiveHelp: (record, spec) => orchestrator.createLiveHelp(record, spec),
      cancelLiveHelp: (record, id) => orchestrator.cancelLiveHelp(record, id),
      // Agent-defined watches (#60): register/cancel/list a bridge-evaluated
      // condition trigger for the calling thread. The orchestrator owns the
      // guards (including the D8 command gate) and the DB row; the WatchManager
      // sweeper evaluates the predicate and fires via the dispatch queue.
      createWatch: (record, req) =>
        orchestrator.createWatch(record, req as Parameters<typeof orchestrator.createWatch>[1]),
      cancelWatch: (record, id) => orchestrator.cancelWatch(record, id),
      listWatches: (record) =>
        orchestrator.listWatches(record.platform, record.channelRef).map((w) => ({
          id: w.id,
          kind: w.kind,
          spec: w.spec,
          intervalSeconds: w.intervalSeconds,
          mode: w.mode,
          fireCount: w.fireCount,
          maxFires: w.maxFires,
          expiresAtUtc: w.expiresAtUtc,
          reason: w.reason,
        })),
      // Durable multi-hop chains (#25): create the chain row and pop hop 1, so
      // the `chain` tool can enqueue the first dispatch. The runtime advances
      // the rest (Orchestrator.advanceChain).
      createChain: ({ hops, originRef, promptPreview }) => {
        const chainId = randomUUID();
        store.createChain({ id: chainId, hops, originRef, promptPreview: promptPreview ?? null });
        const advanced = store.advanceChain(chainId);
        if (!advanced?.nextHop) {
          throw new Error("chain requires at least one worker");
        }
        return { chainId, firstHop: advanced.nextHop };
      },
      getScheduledWork: (record) => orchestrator.scheduledWorkForCaller(record),
      // Project scopes reuse local inventory; configuration is read live on each call.
      projectChannels: record => projectChannelsFor(config, record),
      checkProjectChannel: channelId => assertProjectChannelAvailable(channelId, {
        allowedChannels: config.DISCORD_ALLOWED_CHANNEL_IDS,
        isChannelActive: id => store.isChannelActive(id),
        resolveChannel: chatAdapter.resolveChannel?.bind(chatAdapter),
      }),
      ...(googleChat ? { listSpaces: (record: SessionRecord) => listSpaceEntries(record, {
        listSessions: () => store.listSessionsUncapped(),
        storedSpace: name => store.googleChatSpaces.get(name)?.space,
        getSpace: id => googleChat.getSpaceInfo(id),
        describeConfig: session => router.describeConfig(session),
        isRuntimeBusy: id => router.isBusy(id),
        inspectChannels: refs => orchestrator.inspectChannelQueues(refs),
      }) } : {}),
      listThreads: (record, projectChannel) => listSiblingThreadEntries(record, {
        listSessionsByParent: (platform, parentRef) =>
          store.listSessionsByParent(platform, parentRef),
        describeConfig: (session) => router.describeConfig(session),
        isRuntimeBusy: (sessionId) => router.isBusy(sessionId),
        adapter: chatAdapter,
        inspectChannels: channelRefs => orchestrator.inspectChannelQueues(channelRefs),
        locationFor: (channelRef) => {
          const location = resolveThreadLocation(config, channelRef);
          const host = location === "local" ? undefined : config.bridgePresets.get(location);
          return {
            location,
            hostEmoji: hostEmoji(host, location),
          };
        },
      }, projectChannel),
      // #58 P1: read-only config introspection. describeConfig re-derives the
      // exact precedence startRuntime applies (which layer won); listConfigEntities
      // projects the schedules/presets visible to the calling thread. Both are
      // scoped to the token-resolved caller — no cross-thread reads.
      describeConfig: (record) => router.describeConfig(record),
      listConfigEntities: (record) => ({
        // #69: FULL schedule definitions (incl. promptText + id), not the thin
        // name/cron/tz listing — so an agent can describe AND target a schedule.
        schedules: store
          .listScheduledByChannel(record.platform, record.channelRef)
          .map((s) => ({
            id: s.id,
            name: s.name,
            promptText: s.promptText,
            cron: s.cron,
            timezone: s.timezone,
            enabled: s.enabled,
            sessionMode: s.sessionMode,
            model: s.model,
            cwd: s.cwd,
            targetChannel: s.targetChannel,
            outputType: s.outputType,
            catchupSeconds: s.catchupSeconds,
            legacyAttachmentCount: s.legacyAttachmentCount,
            lastStatus: s.lastStatus,
            lastRunUtc: s.lastRunUtc,
            nextRunUtc: s.nextRunUtc,
          })),
        presets: store.listPresetsForProject(record.parentRef).map((p) => ({
          name: p.name,
          scope: p.projectRef ? ("project" as const) : ("global" as const),
          agentId: p.agentId,
          model: p.model,
          role: p.role,
          disableThreadPrefix: p.disableThreadPrefix,
          effort: p.effort,
          permission: p.permission,
          cwd: p.repoPath,
          description: p.description,
          statusCardStyle: p.statusCardStyle,
        })),
      }),
      // #58 D2: the mutation tool refuses in a locked channel — enforced in the
      // tool layer via this predicate (read from the presets file, the source of
      // truth), never from a model-supplied value.
      isChannelLocked: (record) => isChannelLocked(config, record.parentRef ?? undefined),
      // #71: the propose gate's lock exemption — config admins (if configured)
      // may propose in a locked channel, but ONLY when the current turn's
      // harness-stamped speaker id is in the set. `currentSpeakerId` returns that
      // id (undefined when speaker identity is off or the turn has no human
      // author), so with the flag off a locked channel keeps refusing everyone.
      configAdminUserIds: config.SEAM_CONFIG_ADMIN_USER_IDS,
      configParticipantUserIds: config.SEAM_PARTICIPANT_USER_IDS,
      currentSpeakerId: (record) => orchestrator.currentSpeaker(record.channelRef),
      hostToolsEnabled: (record) =>
        areHostToolsEnabled(config, record.parentRef ?? undefined),
      hostExec: async (_record, input) => {
        if (!bridgeHub) throw new Error("bridge hub is not available");
        return bridgeHub.hostExec(input.host, input);
      },
      hostPush: async (record, input) => {
        if (!bridgeHub) throw new Error("bridge hub is not available");
        const sourceHost = bridgeHub.sessionBridgeId(record.id);
        if (!sourceHost) throw new Error("calling agent session has no bridge host");
        const file = await bridgeHub.readHostFile(sourceHost, input.from);
        const written = await bridgeHub.writeHostFile(input.host, input.to, file.bytesBase64);
        if (written.size !== file.size) throw new Error("host push byte count mismatch");
        return {
          sourceHost,
          targetHost: input.host,
          bytes: written.size,
          path: written.path,
        };
      },
      hostPull: async (record, input) => {
        if (!bridgeHub) throw new Error("bridge hub is not available");
        const targetHost = bridgeHub.sessionBridgeId(record.id);
        if (!targetHost) throw new Error("calling agent session has no bridge host");
        const file = await bridgeHub.readHostFile(input.host, input.from);
        const written = await bridgeHub.writeHostFile(targetHost, input.to, file.bytesBase64);
        if (written.size !== file.size) throw new Error("host pull byte count mismatch");
        return {
          sourceHost: input.host,
          targetHost,
          bytes: written.size,
          path: written.path,
        };
      },
      // #58 P2/P3: propose-then-confirm mutation. The orchestrator validates,
      // renders the confirm card, and applies only on a human click (D5),
      // auditing every change (D6).
      proposeConfig: (record, input) => orchestrator.proposeConfig(record, input),
      // Agent-callable thread compaction: the `compact` tool enqueues a
      // kind:"compact" dispatch (non-blocking); the DispatchWatcher invokes this
      // same primitive off-turn and posts the result into the target thread. The
      // dep's presence gates the tool (undefined ⇒ "not supported").
      compactThread: (record, opts) => orchestrator.compactThread(record, opts),
      // Agent inbox (#61): the PRODUCER (`send`) leaves a pull-only message in a
      // target thread's durable inbox — no dispatch, no turn — and the CONSUMER
      // (`poll_inbox`) drains the caller's OWN inbox. The orchestrator owns the
      // store rows + best-effort ledger; delivery is deliver-once-then-delete.
      pushInbox: (caller, to, message, priority) => orchestrator.pushInbox(caller, to, message, priority),
      drainInbox: (record) => orchestrator.drainInbox(record),
      // Preemptive interrupt (#67): `send(interrupt:true)` cancels the target's
      // in-flight turn and issues a fresh directive — the agent-facing twin of
      // `/seam steer now:true`. Suppresses the aborted handoff's report-back.
      interruptRedirect: (caller, to, message, fresh) =>
        orchestrator.interruptRedirect(caller, to, message, fresh),
    });
    await seamMcpServer.start();
    mcpHttpHandle = (req, res) => seamMcpServer!.handleRequest(req, res);
  }

  // Scheduled prompts: arm timers from the DB once Discord is connected (so a
  // catch-up fire can post immediately). onFire runs the schedule as an isolated
  // job and posts output to the thread.
  const scheduledManager = new ScheduledPromptManager({
    store,
    resolveExecution: row => orchestrator.scheduleExecution(row),
    reconcileOverlap: (pending, next, row) => orchestrator.reconcileScheduledOverlap(pending, next, row),
    logger: logger.child({ mod: "scheduled" }),
    onFire: (id, occurrence) => orchestrator.runScheduledPrompt(id, occurrence),
  });
  orchestrator.setScheduledManager(scheduledManager);

  // Agent-scheduled wake events (#59): a DB sweeper polls for due one-shot
  // wakes and hands each to the durable dispatch queue. No
  // rehydrate/re-arm — restart-safe by construction (D11). Started after the
  // adapter so a due-at-boot wake can post immediately.
  const wakeManager = new WakeManager({
    store,
    logger: logger.child({ mod: "wake" }),
    onFire: (wake, consume) => orchestrator.fireWake(wake, consume),
  });
  orchestrator.setWakeManager(wakeManager);

  // Agent-defined watches (#60): a DB sweeper polls each watch's predicate on
  // its interval and fires a turn via the dispatch queue ONLY when a condition
  // trips — the model is never invoked to check (D1). Restart-safe like the wake
  // sweeper. The command source is gated by config (D8): the evaluator re-checks
  // WATCH_COMMAND_ENABLED + the allowlist as a backstop to registration-time
  // refusal, so a command watch persisted before the flag flipped won't run.
  const watchManager = new WatchManager({
    store,
    logger: logger.child({ mod: "watch" }),
    evaluate: (watch) =>
      evaluateWatch(watch, {
        enabled: config.WATCH_COMMAND_ENABLED,
        allowlist: config.WATCH_COMMAND_ALLOWLIST,
      }),
    onFire: (watch, eventText, consume) => orchestrator.fireWatch(watch, eventText, consume),
    onExpire: (watch, consume) => orchestrator.fireWatchExpiry(watch, consume),
    onStopped: (watch, reason) => orchestrator.postWatchStopped(watch, reason),
  });
  orchestrator.setWatchManager(watchManager);

  const voiceLeases = new VoiceLeaseManager();
  const liveHelpManager = new LiveHelpManager({
    store,
    logger: logger.child({ mod: "live-help" }),
    apiKey: () => config.SEAM_GEMINI_API_KEY,
    leases: voiceLeases,
    host: {
      inspectVoiceChannel: (id) => adapter.inspectLiveHelpVoice(id),
      runCall: (opts) => adapter.runLiveHelpCall(opts),
      notify: async (threadId, text) => {
        await adapter.sendMessage({ platform: "discord", id: threadId }, text);
      },
    },
  });
  orchestrator.setLiveHelpManager(liveHelpManager);

  // Operator-dispatch bridge: a trusted process drops a spec into
  // <DATA_DIR>/dispatch/pending/ and the watcher runs it as a turn in the
  // target thread, writing the captured output to done/. Started after the
  // adapter so a dispatch never fires before Discord can receive its output.
  const doneRetention = new DoneRetention(bindDoneDeliveryResolver({
    dataDir: config.DATA_DIR,
    logger: logger.child({ mod: "done-retention" }),
    getDelegation: (id) => store.getDelegation(id),
    getReportBackByCorrelation: (id) => store.getReportBackByCorrelation(id),
    isAttemptDeliveryProven: (id) => store.turnAttempts.isDeliveryProven(id),
    reapUnsettledCompletions: () => store.turnAttempts.reapUnsettledCompletions(),
    getExpirationAuthorization: (id) => store.getDoneArtifactExpirationAuthorization(id),
  }));
  const dispatchWatcher = createRuntimeDispatchWatcher({
    attempts: store.turnAttempts,
    dataDir: config.DATA_DIR,
    logger: logger.child({ mod: "dispatch" }),
    runtime: orchestrator,
    // The orchestrator authorizes SQL recovery after its boot preconditions.
    // The flag controls prompted continuation, never original-input replay.
    resumeEnabled: config.SEAM_TURN_RESUME_ENABLED,
    isCompleted: (id) => store.isDispatchCompleted(id),
    onResultPublished: (id) => doneRetention.resultPublished(id),
    // Legacy ingress without an attempt still respects terminal ledger proof.
    // Once admitted, SQL execution state takes precedence over this projection.
    mayRecover: (id) => {
      const row = store.getDelegation(id);
      return !row || !DELEGATION_TERMINAL_STATUSES.includes(row.status);
    },
  });
  orchestrator.setDispatchWatcher(dispatchWatcher);

  // #247: result identity/schema is durable before dispatch publication. A
  // crash can therefore leave an `admitting` row. Reconcile only against the
  // exact artifact state before the watcher starts; never execute/replay here.
  const admissionRecovery = await reconcileInterruptedChoiceAdmissions({
    store,
    logger: logger.child({ mod: "choice-result-recovery" }),
    dataDir: config.DATA_DIR,
  });
  if (
    admissionRecovery.failed > 0 ||
    admissionRecovery.deferred > 0 ||
    admissionRecovery.truncated
  ) {
    logger.warn(admissionRecovery, "ingest admission boot reconciliation reported work or deferral");
  }

  const voiceConsoleController = new VoiceConsoleController({
    store,
    adapter,
    logger: logger.child({ mod: "voice-console" }),
    apiKey: () => config.SEAM_GEMINI_API_KEY,
    speechProvider: () => config.SEAM_GEMINI_SPEECH_PROVIDER,
    vertexProjectId: () => config.SEAM_GEMINI_VERTEX_PROJECT_ID,
    vertexLocation: () => config.SEAM_GEMINI_VERTEX_LOCATION,
    ttsModel: () => config.SEAM_GEMINI_TTS_MODEL,
    ttsDisabledReason: (voice) => voice ? undefined : disabledFeatureReason(config, "tts-default-voice"),
    isAllowedUser: (userId) => config.DISCORD_ALLOWED_USER_IDS.has(userId),
    isBindingBusy: (channelRef) => orchestrator.isChannelBusy(channelRef),
  });
  const voiceConsoleManager = new VoiceConsoleManager({
    store,
    logger: logger.child({ mod: "voice-console" }),
    leases: voiceLeases,
    host: voiceConsoleController,
    dispatch: {
      isBindingBusy: (binding) => orchestrator.isChannelBusy(binding.channelRef),
      inspectArtifact: async (id) => {
        const dirs = dispatchDirs(config.DATA_DIR);
        if (await dispatchWatcher.hasCompleted(id)) return "done";
        if (fs.existsSync(path.join(dirs.running, `${id}.json`))) return "running";
        if (fs.existsSync(path.join(dirs.pending, `${id}.json`))) return "pending";
        return "missing";
      },
      quarantineArtifact: async ({ dispatchId, bindingId, captureIds, reason }) => {
        const terminalized = await dispatchWatcher.quarantineArtifact(dispatchId, reason);
        if (terminalized.inFlight) {
          const binding = store.getVoiceConsoleBinding(bindingId);
          if (binding) {
            await orchestrator.quarantineThreadVoiceDispatch(binding.channelRef, dispatchId);
          }
        }
        const binding = store.getVoiceConsoleBinding(bindingId);
        if (!binding) return;
        const safeReason = truncateVoiceConsoleText(inertVoiceConsoleText(reason), 600);
        await adapter.sendMessage(
          {
            platform: "discord",
            id: binding.channelRef,
            ...(binding.parentRef ? { parentId: binding.parentRef } : {}),
          },
          `⚠️ Voice Console blocked quarantined artifact \`${dispatchId}\` ` +
            `(${captureIds.length} capture${captureIds.length === 1 ? "" : "s"}). ` +
            `No transcript text was dispatched.${safeReason ? ` Reason: ${safeReason}` : ""}`
        );
      },
      enqueue: async (request) => {
        const spec: DispatchSpec = {
          id: request.id,
          target: request.target,
          prompt: request.prompt,
          session: "live",
          kind: "thread_voice",
          authorId: request.authorId,
          authorName: request.authorName,
          voiceConsoleId: request.consoleId,
          voiceConsoleBindingId: request.bindingId,
          createdUtc: request.createdUtc,
        };
        await enqueueDispatchSpec(config.DATA_DIR, spec, store.turnAttempts);
      },
    },
  });
  voiceConsoleController.setManager(voiceConsoleManager);
  orchestrator.setVoiceConsoleManager(voiceConsoleManager, voiceConsoleController);
  // Reconcile both durable products before either can claim a boot lease.
  // Live Help v1 cannot reconnect, so its in-flight rows end first; eligible
  // muted Thread Voice rows may then reacquire and reconnect.
  liveHelpManager.reconcileOnBoot();
  await voiceConsoleManager.reconcileOnBoot({
    aliasFor: ({ channelRef }) => `Thread ${channelRef.slice(-6)}`,
    profileFor: ({ channelRef }) => ({
      voice: resolveThreadTtsVoice(config, channelRef) ?? config.SEAM_GEMINI_TTS_VOICE,
      pace: resolveThreadTtsPace(config, channelRef) ?? "natural",
      style: resolveThreadTtsStyle(config, channelRef) ?? "neutral",
    }),
  });
  // #174/#193: repair completions whose output reached `done/` but whose
  // DB-first side effects (ledger status, report-back, chain advance) were lost
  // to a shutdown race. #306 retention runs separately after delivery resolves.
  // Runs BEFORE the watcher starts, so a report-back this enqueues is picked up
  // by the first tick. The worker is never re-executed; output comes from disk.
  //
  // This deliberately runs BEFORE the #137 stale and #75 orphan passes below.
  // A done-backed row is a completed turn awaiting side effects, not stale
  // work to abandon or interrupted work to resume.
  // SQL completion fences replay even when its output projection is broken.
  // Repair/report each artifact independently; unrelated intake stays available.
  store.turnAttempts.retireDeadOwners();
  await projectAttemptCompletions(config.DATA_DIR, store.turnAttempts, (id) => {
    const row = store.getDelegation(id);
    return !row || !DELEGATION_TERMINAL_STATUSES.includes(row.status);
  }, logger);
  try {
    const repaired = await reconcileCompletedDoneFiles({
      dataDir: config.DATA_DIR,
      logger,
      getDelegation: (id) => store.getDelegation(id),
      listRecoveryCandidates: (after, limit) =>
        store.listNonTerminalDelegations(after, limit),
      replay: (result, route) => orchestrator.replayCompletedDispatch(result, route),
      abandonUnprovable: (id, reason) => store.abandonUnprovableDelivery(id, reason),
    });
    if (
      repaired.reconciled > 0 ||
      repaired.failed > 0 ||
      repaired.abandonedUnprovable > 0 ||
      repaired.skippedUnprovable > 0
    ) {
      logger.warn(repaired, "dispatch done-file boot maintenance reported work or failures");
    }
  } catch (err) {
    logger.warn({ err }, "done-file completion reconciliation failed");
  }
  // Only after done-backed completions have replayed may stale/orphan logic
  // terminalize remaining rows. Reversing this order destroys the evidence:
  // an old running row with a valid done-file becomes `abandoned`, and the
  // completion scan then (correctly) skips it as terminal.
  const delegationReconciler = new DelegationReconciler({
    store,
    logger,
    maxAgeMs: config.SEAM_TURN_RESUME_MAX_AGE_SECONDS * 1000,
  });
  delegationReconciler.reconcile();
  const orphaned = store.reconcileOrphanedDelegations();
  if (orphaned > 0) {
    logger.warn(
      { count: orphaned },
      "reconciled orphaned delegation ledger rows as interrupted"
    );
  }
  delegationReconciler.start();
  // Only now may durable specs run: Thread Voice verification, settlement,
  // lease reconciliation, and recovery bookkeeping are all installed first.
  // #303: reconcile interrupted turns while watcher admission is still closed,
  // so stale running specs are requeued into the same createdUtc-sorted first
  // pass as the existing backlog. The runtime watcher factory owns that barrier
  // so production and tests cannot silently diverge.
  await dispatchWatcher.start({ waitForInitialDispatches: false });
  // #303: false-wait start returns before recovery. Await admission separately,
  // without waiting for paid turns in initialDispatchesSettled().
  await plugins.jobs.startAfterAdmission(dispatchWatcher.admissionReleased());
  doneRetention.start();
  // Boot-time sweepers can emit visible turns/specs immediately. Start them
  // only after Voice Console recovery and the shared visible-speech hook are
  // installed, so a due schedule/wake/watch cannot bypass binding speech.
  scheduledManager.start();
  wakeManager.start();
  watchManager.start();

  // #88: parked prompts wait on onBridgeReady (no timer). Start after the
  // dispatch watcher so a boot-time fire can enqueue immediately. Rehydrate
  // fires any row whose host is already ready.
  const parkedManager = new ParkedPromptManager({
    store,
    hub: bridgeHub!,
    logger: logger.child({ mod: "parked" }),
    onFire: (parked, consume) => orchestrator.fireParked(parked, consume),
    // #89: a reconnect must not fire a `/seam queue` row while that thread's
    // current turn is still running (D5/D9 — park stays cancellable).
    isChannelBusy: (id, platform) => orchestrator.isChannelBusy({ platform, id }),
    hostOf: (parked) => orchestrator.parkedHost(parked),
  });
  orchestrator.setParkedManager(parkedManager);
  parkedManager.start();

  const warmSetManager = new WarmSetManager({
    logger: logger.child({ mod: "warm-set" }),
    store,
    router,
    hub: {
      isBridgeReady: (location) => Boolean(bridgeHub?.isBridgeReady(location)),
      slotHealthFor: (location) => bridgeHub?.slotHealthFor(location) ?? [],
    },
    threadPresets: config.threadPresets,
    hosts: config.WARM_SET_HOSTS,
    intervalMs: config.WARM_SET_INTERVAL_MS,
    maxConcurrent: config.WARM_SET_MAX_CONCURRENT,
  });
  warmSetManager.start();

  // P0 (#58): hot-reload data/channel-presets.json. The watcher mutates the
  // SAME map objects the router and orchestrator hold (config.channelPresets /
  // config.threadPresets), so an edit takes effect on the next turn with no
  // redeploy. Validated + atomic — a bad edit is rejected and the prior good
  // config is kept (see core/config-reload.ts).
  let stopPresetsWatch: (() => void) | undefined;
  if (config.CHANNEL_PRESETS_FILE) {
    stopPresetsWatch = watchChannelPresets(
      config.CHANNEL_PRESETS_FILE,
      config,
      logger,
      150,
      () => orchestrator.reloadPresets()
    );
  }

  logger.info("seam-acp ready");
  bootObserver.ready();

  // A deploy request belongs to this sentinel restart, not ordinary boots.
  void (async () => {
    const request = await readDeployFile<DeployRequest>(config.DATA_DIR, DEPLOY_REQUEST_FILE);
    const boot = bootObserver.snapshot()!;
    if (!request || sameController(request.previous, boot.identity)) return;
    const previous = await readDeployFile<CanaryRunResult>(config.DATA_DIR, DEPLOY_RESULT_FILE);
    if (previous?.id === request.id) return;
    const result = await verifyDeploy({ request, boot,
      health: async () => {
        const response = await fetch(`http://127.0.0.1:${config.HEALTH_PORT}/health`, { signal: AbortSignal.timeout(5000) });
        return response.ok && (await response.json() as { status: string }).status === "ok";
      },
      fleet: () => deployFleetRows({ updater: stopBridgeUpdates!, get: id => bridgeHub!.get(id), commit: boot.commit }),
      probe: () => {
        if (!selfCanary) throw new Error("self canary is not configured on this deployment");
        return selfCanary.run("self", { onePerHost: true });
      },
    });
    await writeDeployFile(config.DATA_DIR, DEPLOY_RESULT_FILE, result);
  })().catch(err => logger.error({ err }, "deploy verification failed"));

  // Operator-controlled, one-shot batch migration. Missing sentinel is a
  // silent no-op; malformed input is logged without taking the bot down.
  void orchestrator.runPendingThreadMigration().catch((err) =>
    logger.error({ err }, "pending thread migration failed")
  );

  // Best-effort startup notification to a configured channel.
  void orchestrator.postNotification("✅ Seam online.");


  // One pinned, cache-only model-value card. A successful #130 persistence
  // pokes it immediately; start() also renders the latest durable snapshot on
  // boot without fetching or recomputing ranking data.
  let stopRankingsCard: (() => void) | undefined;
  if (config.DISCORD_RANKINGS_THREAD_ID) {
    const rankingsCard = new ModelValueRankingsCard({
      logger,
      adapter,
      threadId: config.DISCORD_RANKINGS_THREAD_ID,
      dataDir: config.DATA_DIR,
      collect: () => visibleModelValueRows(modelCatalog, modelValueStore.getLatestRows()),
    });
    modelIntelligenceManager.setOnUpdate(() => rankingsCard.poke());
    stopRankingsCard = () => {
      modelIntelligenceManager.setOnUpdate(undefined);
      rankingsCard.stop();
    };
    void rankingsCard.start().catch((err) =>
      logger.warn({ err }, "model value rankings card failed to start")
    );
  }


  // One editable server-status card (uptime / turns / bridges). Posts once,
  // then edits in place — 30s tick + immediate bump on bridge connect/drop.
  let stopStatusCard: (() => void) | undefined;
  if (config.DISCORD_STATUS_THREAD_ID && bridgeHub) {
    const hub = bridgeHub;
    const statusCard = new ServerStatusCard({
      logger,
      adapter,
      threadId: config.DISCORD_STATUS_THREAD_ID,
      dataDir: config.DATA_DIR,
      collect: () => {
        const mem = process.memoryUsage();
        const connected = hub.connectedIds();
        const emojiByAgent = new Map(
          router.listProfiles().map((p) => [
            p.id,
            DEFAULT_THREAD_NAMER_CONFIG.agents.find((rule) =>
              p.id.toLowerCase().includes(rule.match.toLowerCase())
            )?.replacement,
          ] as const)
        );
        const bridges = [...config.bridgePresets.values()]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((b) => {
            const conn = hub.get(b.id);
            const agents: BridgeAgent[] = [];
            if (conn) {
              for (const [id, info] of conn.agents) {
                if (!info.installed) continue;
                agents.push({
                  id,
                  emoji: emojiByAgent.get(id),
                  ready: info.ready,
                });
              }
            }
            return {
              id: b.id,
              emoji: b.emoji,
              shortName: b.shortName,
              connected: connected.has(b.id),
              os: conn?.host.os,
              arch: conn?.host.arch,
              connectedAt: conn?.connectedAt,
              ...(conn ? { releaseSha: conn.releaseSha } : {}),
              agents,
              waiting: store.listParked().filter((p) => orchestrator.parkedHost(p) === b.id).length,
            };
          });
        return {
          nowUtc: Date.now(),
          startedUtc: Date.now() - process.uptime() * 1000,
          pid: process.pid,
          nodeVersion: process.version,
          memoryRssBytes: mem.rss,
          memoryHeapUsedBytes: mem.heapUsed,
          activeTurns: orchestrator.activeTurnCount(),
          activeScheduledOccurrences: orchestrator.activeScheduledOccurrenceCount(),
          liveRuntimes: router.liveRuntimeCount(),
          sessions: store.countSessions(),
          pendingWakes: store.countPendingWakes(),
          pendingWatches: store.listAllWatches().length,
          scheduledJobs: store.listScheduledEnabled().length,
          restartPending: orchestrator.isRestartPending(),
          discordPingMs: adapter.gatewayPingMs(),
          bridges,
        };
      },
    });
    const offReady = hub.onBridgeReady(() => statusCard.poke());
    const offDisc = hub.onBridgeDisconnect(() => statusCard.poke());
    orchestrator.setOnParkedChange(() => statusCard.poke());
    stopStatusCard = () => {
      offReady();
      offDisc();
      statusCard.stop();
    };
    void statusCard.start().catch((err) =>
      logger.warn({ err }, "server status card failed to start")
    );
  }

  // Publish quick-tunnel URL to gist whenever it changes.
  let stopTunnelGist: (() => void) | undefined;
  if (config.TUNNEL_GIST_ID) {
    const urlFile = path.join(config.DATA_DIR, "tunnel-url.txt");
    stopTunnelGist = startTunnelGistPublisher(config.TUNNEL_GIST_ID, urlFile, logger);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "shutting down");
    // #174: every bounded stage below draws from ONE budget. Per-stage ceilings
    // bound each stage but never their sum — 10+10+5+10 sequential is 35s, past
    // the ~30s a host allows before SIGKILL, and being killed mid-teardown is
    // the exact outcome this issue exists to prevent. Draining from a shared
    // budget makes the total an invariant: 20s of bounded stages plus the 5s
    // process-exit fallback plus untimed overhead stays under the strictest
    // host's 30s, no matter how `SHUTDOWN_QUIESCE_TIMEOUT_MS` is tuned — see
    // `shutdownFitsHostBudget()`.
    const budget = startShutdownBudget(SHUTDOWN_BUDGET_MS);
    /**
     * Run one teardown step against what is left of the budget. Never throws;
     * returns whether it actually FINISHED. A step that timed out or threw may
     * still have work resuming behind it, so callers that are about to close a
     * shared handle have to be able to see the difference.
     */
    const bounded = (
      label: string,
      capMs: number,
      work: () => Promise<unknown>
    ): Promise<boolean> =>
      runBoundedStep({
        label,
        timeoutMs: budget.forStage(capMs),
        work,
        onError: (l, err) => logger.warn({ err, label: l }, "shutdown step failed"),
        onTimeout: (l, timeoutMs) =>
          logger.warn({ label: l, timeoutMs }, "shutdown step exceeded its budget; proceeding"),
      });
    /** What every bounded DRAIN reported — teardown below is conditional on it. */
    const verdicts: DrainVerdict[] = [];
    orchestrator.stopSentinelWatcher();
    delegationReconciler.stop();
    modelIntelligenceManager.stop();
    stopCatalogEnrichmentRefresh?.();
    modelCatalog.stop();
    stopCatalogBridgeRefresh?.();
    stopBridgeUpdates?.();
    stopPermissionBridgeRecovery?.();
    stopRankingsCard?.();
    stopStatusCard?.();
    plugins.jobs.stop();
    scheduledManager.stop();
    doneRetention.stop();
    wakeManager.stop();
    parkedManager.stop();
    warmSetManager.stop();
    watchManager.stop();
    // #174 HTTP ingress closes FIRST, and synchronously. `/mcp` and `/ingest`
    // reach tools that write the ledger and enqueue dispatch specs, and both
    // stayed open across the whole phase-1 quiesce — so a call arriving after
    // the snapshot could still be writing when the store closed. Admission is
    // shut without awaiting anything, then the calls ALREADY admitted are
    // drained (bounded) while the store is still open, so their durable work
    // lands. Anything they enqueue afterwards is left in `pending/` by the
    // closed watcher intake and delivered on the next boot.
    //
    // Discord admission closes in the SAME synchronous beat, and for the same
    // reason. `quiesce()` calls `closeAdmission()` too, but that is on the far
    // side of the HTTP drain await below — a window of up to the full drain
    // budget in which a slash command, component click or message could still
    // be admitted and start store-backed work that nothing has yet begun
    // draining. All three gates shut before the first await, so there is no
    // such window.
    //
    // `closeAdmission()`, not `stopIntake()`: this is where the store is
    // about to close, so no new Discord handler may cross the boundary.
    seamMcpServer?.closeAdmission();
    health.closeIngress();
    orchestrator.closeAdmission();
    const httpDrain = budget.forStage(config.SHUTDOWN_QUIESCE_TIMEOUT_MS);
    const [mcpDrained, healthDrained] = await Promise.all([
      seamMcpServer
        ? seamMcpServer.drainRequests(httpDrain).then(
            (r) => r.drained,
            (err) => {
              logger.warn({ err }, "seam-mcp request drain failed");
              return false;
            }
          )
        : Promise.resolve(true),
      health.drainIngress(httpDrain).then(
        (r) => r.drained,
        (err) => {
          logger.warn({ err }, "health ingress drain failed");
          return false;
        }
      ),
    ]);
    verdicts.push({ stage: "seam-mcp-ingress", drained: mcpDrained });
    verdicts.push({ stage: "health-ingress", drained: healthDrained });
    // Drain manager callbacks only after already-admitted HTTP work has
    // finished. An admitted run-now request can enter a manager after the
    // synchronous stop() calls above; draining first would miss that late
    // callback and permit it to reach the store during teardown.
    // Model metadata/value refreshes write the same SQLite file, so their
    // in-flight fetches join this verdict set (#192).
    verdicts.push(
      ...(await drainStoreWritingManagers(
        {
          scheduled: scheduledManager,
          wake: wakeManager,
          watch: watchManager,
          parked: parkedManager,
          modelIntelligence: modelIntelligenceManager,
          plugins: plugins.jobs,
        },
        (label, work) => bounded(label, config.SHUTDOWN_QUIESCE_TIMEOUT_MS, work)
      ))
    );
    verdicts.push({
      stage: "model-catalog",
      drained: await bounded("model catalog drain", config.SHUTDOWN_QUIESCE_TIMEOUT_MS, () =>
        modelCatalog.drain()
      ),
    });
    verdicts.push({
      stage: "done-retention",
      drained: await bounded("done retention drain", config.SHUTDOWN_QUIESCE_TIMEOUT_MS, () => doneRetention.drain()),
    });
    // #174 phase 1: quiesce BEFORE anything is torn down. `dispatchWatcher.stop()`
    // only closes intake; `quiesce()` is the barrier that waits for claimed
    // dispatches, active channel turns, and post-turn continuations to settle
    // — while the adapter and store are still usable, so their DB-first
    // completion work (ledger status, report-back claim, chain advance)
    // actually lands. Bounded: a wedged agent cannot stall the restart, and
    // anything left over is repaired by boot done-file reconciliation.
    const quiesceDrained = await orchestrator
      .quiesce({ timeoutMs: budget.forStage(config.SHUTDOWN_QUIESCE_TIMEOUT_MS) })
      .then(
        (outcome) => outcome.drained,
        (err) => {
          logger.warn({ err }, "quiesce failed");
          return false;
        }
      );
    verdicts.push({ stage: "pre-dispose-quiesce", drained: quiesceDrained });
    // #250: drain may let a worker finish. Teardown must not impersonate that
    // completion: persist suspension before any runtime/voice/MCP disposal.
    orchestrator.suspendForRestart();
    // Voice console teardown settles bindings and posts closing state, so an
    // unfinished one is late work that reaches the store and the adapter.
    verdicts.push({
      stage: "voice-console-shutdown",
      drained: await bounded("voice console shutdown", 5000, () =>
        voiceConsoleController.shutdownAll()
      ),
    });
    voiceConsoleManager.shutdown();
    verdicts.push({
      stage: "live-help-shutdown",
      drained: await bounded("live help shutdown", 5000, () => liveHelpManager.stopAll()),
    });
    stopPresetsWatch?.();
    // Connection close only — admission and request draining already happened
    // above. Bounded: `server.close()` waits on open connections, so awaiting
    // it unbounded here would stall shutdown exactly when a hung tool call was
    // what caused the quiesce timeout.
    // Deliberately NOT a verdict: this is the listener close, and admission was
    // shut and drained long before it. A socket lingering past the deadline can
    // no longer start work — `handle()` refuses with 503 — so it cannot reach
    // the store, and the process exit closes it regardless.
    await bounded("seam-mcp stop", 5000, async () => {
      await seamMcpServer?.stop({ timeoutMs: budget.forStage(5000) });
    });
    stopTunnelGist?.();
    // Detach client transports while their late callbacks can still use the
    // adapter and store. The bridge-owned processes keep running.
    verdicts.push({
      stage: "router-dispose",
      drained: await bounded("router disposeAll", 10_000, () => router.disposeAll()),
    });
    // Closing client transports can register new continuation callbacks.
    // Drain those too before closing the adapter and store.
    const postDisposeDrained = await orchestrator
      .drainAfterDispose({ timeoutMs: budget.forStage(config.SHUTDOWN_QUIESCE_TIMEOUT_MS) })
      .then(
        (outcome) => outcome.drained,
        (err) => {
          logger.warn({ err }, "post-dispose drain failed");
          return false;
        }
      );
    verdicts.push({ stage: "post-dispose-drain", drained: postDisposeDrained });
    if (safeToCloseResources(verdicts)) {
      verdicts.push({ stage: "plugins", drained: await bounded("plugin dispose", config.SHUTDOWN_QUIESCE_TIMEOUT_MS, () => plugins.dispose()) });
    }

    // #174: close the adapter and the SQLite handles ONLY when every drain
    // above proved nothing can still be running. A stage that timed out or
    // whose barrier failed has left work that can RESUME — an admitted `/mcp`
    // call past its deadline, a turn the quiesce gave up on — and that work
    // reaches for exactly these handles. Closing underneath it does not save
    // the side effect; it turns a late write into a thrown
    // `TypeError: The database connection is not open`, which the dispatch
    // path records as a FAILED run with the agent's answer discarded (see the
    // negative control in test/shutdown-quiesce.test.ts). Leaking a file
    // descriptor and a gateway socket for the last moments of a process that
    // is already exiting is the cheaper mistake, and the bounded
    // `process.exit` below reclaims both regardless.
    if (safeToCloseResources(verdicts)) {
      // The adapter goes first, and its OWN success gates the stores. The
      // channel gate installed by `setActiveChannelCheck` calls
      // `store.isChannelActive()` on every inbound Discord event, and it runs
      // BEFORE the admission gate can refuse anything — so a gateway that did
      // not really stop still reaches the store on the next message. Closing
      // the stores after an unfinished `adapter.stop()` would be exactly the
      // race this issue is about, on the one path admission does not cover.
      if (await bounded("adapter stop", 5000, () => chatAdapter.stop())) {
        try {
          modelMetadataStore.close();
        } catch {
          /* ignore */
        }
        try {
          modelValueStore.close();
        } catch {
          /* ignore */
        }
        try {
          modelIntelligenceStore.close();
        } catch {
          /* ignore */
        }
        try {
          modelCatalogStore.close();
        } catch {
          /* ignore */
        }
        try {
          store.close();
        } catch {
          /* ignore */
        }
      } else {
        logger.warn(
          { remainingBudgetMs: budget.remaining() },
          "adapter did not stop cleanly; leaving the stores open — its channel gate reads them outside the admission gate"
        );
      }
    } else {
      logger.warn(
        { undrained: undrainedStages(verdicts), remainingBudgetMs: budget.remaining() },
        "shutdown did not fully drain; leaving the adapter and stores open so late work cannot hit a closed handle — process exit releases them"
      );
    }
    // The listener close is bounded by this fallback, not awaited: `close()`
    // does not call back while a connection is open, and the budget above is
    // sized so this 5s tail still lands inside the host's ~30s allowance.
    health.close(() => process.exit(0));
    setTimeout(() => process.exit(1), SHUTDOWN_EXIT_FALLBACK_MS).unref();
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.fatal({ err }, "fatal startup error");
  process.exit(1);
});
