import { spaceTarget } from "../../core/space-target.js";
import { ThreadReconfiguration } from "../../core/thread-reconfigure.js";
import { canAccessProjectChannel, projectChannelsFor } from "../../core/project-scope.js";
import type { ChoiceSelectionInput, ChoiceReview, ChoiceReviewResult, ChoiceListResult, ChoiceSelectionResult } from "../../core/choice/review.js";

import { createThreadReconfigurePlugin } from "../../plugins/thread-reconfigure/index.js";
import { acknowledgeInteraction, replyToInteraction, collectAcknowledgedInteractions, awaitAcknowledgedInteraction, ignoreCollectorTimeout } from "./interaction-response.js";
import { runAcknowledged } from "../interaction-response.js";
import fs from "node:fs";
import { newSubmissionEvidence, type SubmissionEvidence } from "../../agents/submission-evidence.js";
import { matchesContextBudget, validContextUsage, type ContextBudgetIdentity, type ContextBudgetObservation } from "../../core/context-budget.js";
import { promises as fsp } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { ActionCardManager } from "../../core/action-cards/manager.js";
import { SessionActions, assertConversationFits, attachCompactedSession, fitTranscriptToWindow } from "../../core/session-actions.js";
import { browserReplyFromInteraction, browserClick } from "./browser-reply.js";
import type { BrowserReply, SessionBrowserFacade } from "../../core/session-browser.js";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import {
  DispatchSuspendedError,
  inboundAttemptId,
  OPERATOR_SESSION_REPLACED_REASON,
  runningIdentity,
  type SettledUnstartedAttempt,
  type TurnAttempt,
} from "../../core/dispatch/attempt-store.js";
import { BootAcquisitionExhaustedError, DispatchAcquisitionPhase, isRetryableBootAcquisitionError, bootRecoveryBackoff, bootErrorClassification } from "../../core/dispatch/acquisition-phase.js";
import { BridgeUnreachableError, PROVIDER_RETRY_WINDOW_MS, providerRetryBackoff } from "@seam/adapters";
import { compareExecutionIdentity, executionIdentity, parseExecutionIdentity } from "../../core/dispatch/execution-identity.js";
import { projectAttemptCard } from "../../core/attempt-card-projection.js";
import { MessageFlags, EmbedBuilder, ButtonBuilder, ActionRowBuilder, ButtonStyle, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, AttachmentBuilder, type ChatInputCommandInteraction, type AutocompleteInteraction, type MessageComponentInteraction, type ModalSubmitInteraction, type Message, type InteractionEditReplyOptions } from "discord.js";
import type { Logger } from "../../lib/logger.js";
import { raceDeadline, type DeadlineClock } from "../../lib/shutdown-budget.js";
import type { Config } from "../../config.js";
import {
  resolveChannelPreset,
  areHostToolsEnabled,
  resolveThreadLocation,
  isChannelLocked,
  isThreadDetached,
  isThreadTtsEnabled,
  resolveThreadTtsVoice,
  threadTtsDisabledReason,
  threadPresetKey,
  resolveThreadTtsPace,
  resolveThreadTtsStyle,
  isRestrictedParticipant,
  mayConfigureUserIds,
  PARTICIPANT_CONFIG_REFUSAL,
} from "../../config.js";
import type { Renderer } from "../renderer.js";
import { serializePanelText } from "../renderer.js";
import { choicePickerPageCaption } from "./choice-picker.js";
import { workflowLanding, workflowNavigation, workflowCategoryList, WORKFLOW_CATEGORIES, type WorkflowCategory } from "./workflow-category-view.js";
import { workflowActionLabel } from "./workflows-view.js";
import { discordMessageLink } from "./message-link.js";
import { visibleWorkflowHistory, visibleWorkflowLedger, DAY_MS } from "./workflow-retention.js";
import { getSlashCommandAccess, getSlashAcknowledgement, type SlashCommandAccess } from "./commands.js";
import type {
  ChatAdapter,
  ChannelRef,
  DeliveryNonceOptions,
  ComponentEvent,
  ChoiceInteraction,
  IncomingMessage,
  MessageRef,
  MessageLink,
  MessageAttachment,
  SessionRecord,
} from "../chat-adapter.js";
import { AgentRuntime, type AgentEventHandler, type PromptOutcome } from "../../agents/agent-runtime.js";
import {
  isRemoteRecoverySnapshot,
  type BridgeSlotHealth,
  attachErrorClassification,
  readErrorClassification,
  resolveError,
  unclassified,
  type RemoteRecoveryResult,
} from "@seam/adapters";
import { DEFAULT_ERROR_RULES } from "../../core/error-resolution-rules.js";
import type { ISessionManager } from "@seam/adapters";
import type { ModelCatalogService, CatalogBinding } from "../../core/model-catalog/service.js";
import type { ModelIntelligenceRefreshResult } from "../../core/model-intelligence/manager.js";
import { parseRichHistory, renderHistory, type HistoryEvent, type RichHistory } from "../../core/compaction/source-reader.js";
import { MessageReader } from "../../core/message-reader.js";
import {
  ReconstructionUnavailableError,
  assembleReconstruction,
  projectDiscordConversation,
  resolveContextWindow,
} from "../../core/reconstruction/index.js";
import {
  RebuildCardSession,
  firstErrorLine,
  type RebuildSuccessStats,
} from "../../core/rebuild-card.js";
import { parseSessionCoverage, detectGaps, type TimeRange, type GapReport } from "../../core/compaction/gap-detector.js";
import { runPremiumCompaction, type PremiumCompactionResult, type RunAgent } from "../../core/compaction/pipeline.js";
import {
  DISCORD_COMPACTION_MODEL,
  discordCompactionExecutor,
  selectDiscordCompactionModel,
  resolveDiscordCompactionProfile,
} from "../../core/compaction/discord-executor.js";
import { pinnedFactsPrompt, parseJsonOutput, mergePinnedFacts, coercePinnedFacts, PINNED_FACTS_JSON_SCHEMA, assembleNewSession, type PinnedFacts } from "../../core/compaction/prompts.js";
import type { AgentAdapter } from "@seam/adapters";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { ScheduledPromptManager } from "../../core/scheduled-prompts/manager.js";
import type { ScheduledPrompt } from "../../core/scheduled-prompts/types.js";
import { scheduledOccurrenceKey, type ScheduledOccurrenceKey, type ScheduledOccurrence, type PreparedScheduledOccurrence,
  type ScheduledExecutionIdentity } from "../../core/scheduled-prompts/occurrence-store.js";
import { ScheduledActivityRegistry, scheduledActivityLine, type ScheduledActivitySnapshot } from "../../core/scheduled-prompts/activity.js";
import { rebuildMigratedAgySession } from "../../core/agy-identity-migration.js";
import type { WakeManager } from "../../core/wake/manager.js";
import type { WakeEvent, WakeScheduleRequest } from "../../core/wake/types.js";
import type { ParkedPromptManager } from "../../core/parked-prompts/manager.js";
import { QUEUED_BATCH_COMPONENT, queuedBatchActions, parseQueuedBatchAction } from "../../core/parked-prompts/controls.js";
import type { ParkedAttachment, ParkedKind, ParkedPrompt } from "../../core/parked-prompts/types.js";
import {
  PARKED_ATTACH_MAX_BYTES,
  saveParkedAttachment,
  deleteParkedAttachmentDir,
  listParkedAttachmentDirs,
  loadParkedAttachmentBytes,
} from "../../core/parked-prompts/attachments.js";
import type { InboxMessage } from "../../core/inbox/types.js";
import {
  restartSeamAcpProcess,
  restartSentinelPath,
  stageRestartSentinel,
} from "../../core/restart-sentinel.js";
import {
  raceUntilSilence,
  settleWithTurnWatchdog,
  turnWatchdogTimeoutMs,
  TurnWatchdogTimeoutError,
} from "../../core/turn-watchdog.js";
import {
  WAKE_MIN_DELAY_SECONDS,
  WAKE_MAX_DELAY_SECONDS,
  WAKE_DEFAULT_CATCHUP_SECONDS,
  WAKE_MAX_CHAIN_DEPTH,
  WAKE_MAX_PENDING_PER_THREAD,
} from "../../core/wake/types.js";
import type { WatchManager } from "../../core/watch/manager.js";
import type { WatchEvent, WatchCreateRequest, WatchKind } from "../../core/watch/types.js";
import {
  WATCH_MIN_INTERVAL_SECONDS,
  WATCH_MAX_INTERVAL_SECONDS,
  WATCH_MAX_EXPIRY_SECONDS,
  WATCH_MAX_PENDING_PER_THREAD,
  WATCH_DEFAULT_MODE,
  WATCH_DEFAULT_MAX_FIRES,
  WATCH_MAX_FIRES_CEILING,
} from "../../core/watch/types.js";
import { describeCron } from "../../core/scheduled-prompts/cron.js";
import { legacyAttachmentQuarantine } from "../../core/scheduled-prompts/quarantine.js";
import {
  formatWorkflowsView,
  clampFieldValue,
  formatAnomalyLines,
  buildInterruptedInventory,
  interruptedRowForCompletedAttempt,
  fitEmbedFields,
  interruptedRowActions,
  type InterruptedTurnRow,
} from "./workflows-view.js";
import { WorkflowInventoryController } from "./workflow-inventory-controls.js";
import {
  attachCardLifecycle,
  completionView,
  expiredCardView,
  type CardLifecycle,
  type CardView,
  type StoppableCollector,
} from "./collector-lifecycle.js";
import {
  describeAttachOutcome,
  type AttachIntent,
  type AttachOutcome,
} from "../../core/session-attach.js";
import { renderCatalogEvidenceLines } from "../../core/catalog-evidence-render.js";
import {
  DispatchWatcher,
  type DispatchTargetFence,
} from "../../core/dispatch/watcher.js";
import {
  CONTINUE_PROMPT,
  TURN_RESUME_MAX_AGE_SECONDS,
  TURN_RESUME_STAGGER_MS,
  abandonedNotice,
  createResumeScheduler,
  decideResume,
  finishLiveTurn,
  listAbandonedLiveTurns,
  listLiveMarkers,
  patchLiveMarker,
  writeLiveMarker,
  type LiveTurnMarker,
  type ResumePrecondition,
} from "../../core/dispatch/turn-resume.js";
import {
  REAUTH_COMPLETED_PREFIX,
  recoveryFactsFromAttempt,
  recoveryStory,
  type RecoveryAttemptSource,
  type RecoveryRender,
} from "../../core/dispatch/recovery-story.js";
import {
  acceptReauthWait,
  isAwaitingReauth,
  parkReauthAttempt,
  signInPark,
  ReauthParked,
  continueFailedOnSignIn,
  reauthWaitNotice,
  reauthStalledReason,
  reauthWaitingSince,
  reauthWaitingStatus,
  REAUTH_CHECKING_TEXT,
  SHARED_REAUTH_TASK_REFUSAL,
  type ReauthPark,
} from "../../core/reauth-negotiation.js";
import { reauthAcceptAttemptId, reauthChoiceSpec } from "../../core/reauth-card.js";
import { parkedTurnAction, parkedTurnChoiceSpec, parkedTurnContext, type ParkedTurnAction } from "../../core/parked-turn-card.js";
import { readDefaultBranchHead } from "../../core/dispatch/default-branch-head.js";

import { summarizeAnomalies } from "../../core/watchdog.js";
import type { BridgeHub, BridgeOutputGap } from "../../core/bridge-hub.js";
import { remoteSessionManager } from "../../core/remote-session-manager.js";
import { handleBridgeSlash } from "./bridge.js";
import { handleDebugSlash } from "./debug.js";
import {
  BRIDGE_ADMIN_REFUSAL,
  THREAD_VOICE_ADMIN_REFUSAL,
  isBridgeAdminRefused,
  isThreadVoiceAdminRefused,
} from "./admin-gate.js";
import {
  AutocompleteRegistry,
  collectStringOptionValues,
  DISCORD_AUTOCOMPLETE_MAX,
  labeledAutocompleteChoices,
  safeAutocompleteRespond,
  toAutocompleteChoices,
  tokenAutocompleteChoices,
  type AutocompleteContext,
  type AutocompleteResponder,
} from "./autocomplete.js";
import {
  findGeminiTtsVoice,
  geminiTtsVoiceChoices,
  GEMINI_TTS_VOICES,
  isTtsPace,
  isTtsStyle,
  synthesizeSpeechWithGemini,
} from "../../core/audio/gemini-tts.js";
import { getOrCreateTtsSample, warmTtsSamples } from "../../core/audio/tts-samples.js";
import {
  TtsEditorStore,
  authorizeTtsDraftClick,
  cyclePace,
  cycleStyle,
  effectiveTts,
  parseTtsCustomId,
  renderTtsCancelled,
  renderTtsHub,
  renderTtsSaved,
  renderTtsVoiceStep,
  ttsDirtyChanges,
  voiceIndexFor,
  type TtsEditorDraft,
} from "./tts-editor.js";
import {
  agentLocationPickerChoices,
  currentAgentAtLocation,
  currentHostPrefixedLabel,
  parseAgentAtLocation,
} from "./location.js";
import { INHERIT_VALUE, type ThreadConfigDraft } from "./config-editor.js";
import {
  bindSessionLocation,
  isolatedBindSessionId,
  planIsolatedBridgeSpawn,
} from "../../core/location-bind.js";
import { isBridgeWaitTimeout, remainingMaxAgeMs, waitUntilBridgeReady } from "../../core/bridge-resume.js";
import {
  isLocalLocation,
  LOCAL_LOCATION,
  normalizeLocation,
  formatAgentAtLocation,
  hostShortName,
} from "../../core/location.js";

/** Accent color for scheduled-prompt cards ("cron blue"). */
const SCHEDULED_COLOR = 0x3498db;
/** Accent color for the read-only delegation-ledger view ("ledger teal"). */
const WORKFLOWS_COLOR = 0x1abc9c;
/** Accent color for the read-only config-audit view (#70). */
/** Operator-dispatch cards — distinct from scheduled blue so a thread's history
 *  shows at a glance which turns came from the dispatch bridge. */
const DISPATCH_COLOR = 0x9b59b6;
/** Error accent for a failed dispatch stream panel (matches sendResultCard). */
const DISPATCH_ERROR_COLOR = 0xe74c3c;
/** Max chars of streamed body shown in the live/done indicator embed. Discord
 *  caps an embed description at 4096; we keep headroom for the "…" tail marker
 *  and the "full output attached" note. A body larger than this spills to a
 *  file at finalize (mirrors postDispatchOutput's overflow path). */
const DISPATCH_STREAM_DESC_MAX = 3800;

/** Discord's hard per-message content ceiling. The default plain "messages"
 *  dispatch stream grows a single message in place up to this; output that would
 *  exceed it finalizes as fresh plain messages (or a file) instead of truncating. */
const DISCORD_MESSAGE_MAX = 2000;

/** Accent color for wake-event cards (#59) — warm "alarm amber" so a
 *  self-scheduled resumption reads distinctly from cron blue / dispatch purple. */
const WAKE_COLOR = 0xf59e0b;

/** Accent color for watch cards (#60) — "signal green" so a condition-triggered
 *  re-entry reads distinctly from wake amber. */
const WATCH_COLOR = 0x22c55e;

/** Accent color for parked-prompt notices (#88). */
const PARKED_COLOR = 0x3498db;

const SCHEDULE_DEFAULT_TZ = "America/Chicago";
const VOICE_CONSOLE_EDITOR_ACTIONS: ReadonlySet<string> = new Set([
  "edit-alias", "edit-voice", "edit-pace", "edit-style", "edit-save", "edit-cancel",
  "voice-prev", "voice-next", "voice-preview", "voice-use", "voice-back",
  "duplicate-confirm", "duplicate-cancel", "alias-save",
]);
/** These actions delegate stale-versus-exact-replay resolution to Package A's
 * durable interaction ledger. Presentation-only actions still reject stale
 * revisions before opening or editing an ephemeral view. */
const VOICE_CONSOLE_DURABLE_ACTIONS: ReadonlySet<string> = new Set([
  "input", "output", "input-off", "fanout-arm", "fanout-disarm",
  "output-all-on", "output-all-off", "page-prev", "page-next",
  "fanout-keep", "edit-save", "duplicate-confirm", "end-preserve", "end-discard",
]);
import type { SessionStore } from "../../core/session-store.js";
import { makeSessionId } from "../../core/session-store.js";
import {
  ElicitationManager,
} from "../../core/elicitation/manager.js";
import type { InboundAdmission } from "../../core/inbound-admission/types.js";
import { CANCEL_SIGNAL_TIMEOUT_MS, DefaultAgentUnavailableError, SessionRouter, simpleCardGifForRender, statusCardStyleForRender } from "../../core/session-router.js";
import { GROK_DISABLED_MESSAGE, assertGrokEnabled, isGrokDisabled } from "../../core/parked-agents.js";
import {
  describeFastModeOutcome,
} from "../../core/fast-mode.js";
import { catalogEffortChoices } from "./catalog-view.js";
import { installConfigUi } from "../../core/config-ui.js";
import { configTarget } from "../../core/config-target.js";
import { saveConfigEditorCard, configSetRequest, configSetSummary } from "../../plugins/config-ui/view.js";
import { configUiInteraction } from "./config-ui-transport.js";
import { installScheduleUi } from "../../core/schedule-ui.js";
import { scheduleUiInteraction } from "./schedule-ui-transport.js";
import { presetUiInteraction } from "./preset-ui-transport.js";
import { installPresetUi } from "../../core/preset-ui.js";
import { discordComponentInteractions } from "./component-interactions.js";
import { installCardVisuals } from "../../core/card-visuals.js";
import {
  deleteSimpleCardGifMessage,
  isSimpleCardGifTerminal,
  postSimpleCardGifMessage,
  simpleCardGifPanel,
} from "../../core/simple-card-gif.js";
import { createConfigFacades, type ConfigApplyPlan, type ConfigSetFieldName, type ConfigSetRequest, type PreparedConfigSet } from "../../core/config-apply-plan.js";
import type { RuntimeTransition } from "../../core/runtime-transition.js";
import { ConfigMutationService, type ConfigMutationInput } from "../../core/config-mutation.js";
import type {
  ConfigureThreadSuccess,
  ExecuteSelfMigrationOutcome,
  PreparedSelfMigration,
} from "../../core/thread-session-control.js";
import { reloadChannelPresets } from "../../core/config-reload.js";
import type { ConfigProposeOutcome, RebuildThreadOutcome } from "../../core/mcp/seam-mcp-server.js";
import {
  formatCanaryResult,
  type CanaryRunResult,
  type CanaryTarget,
  type SelfCanaryDispatchResult,
} from "../../core/canary.js";
import {
  isSessionRecord,
  type InjectTarget,
  type InjectTurnOptions,
  type InjectTurnResult,
} from "../../core/inject-turn.js";
import {
  applyWatchFeedback,
  applyPresetIdentity,
  buildChainHopSpec,
  DispatchTurnError,
  dispatchArtifactState,
  dispatchOriginRefs,
  dispatchDisplayPrompt,
  resolveDispatchRuntimePrompt,
  bridgeOwnedRetryInProgress,
  enqueueDispatchSpec,
  findQueuedReportBackSpec,
  isStatelessHandoffWorker,
  shouldInlineCardReportBack,
  type DispatchResult,
  type DispatchSpec,
  type ThreadWorkProgress,
} from "../../core/dispatch/types.js";
import {
  DISPATCH_CARD_WINDOW_CHARS,
  rollingLineWindow,
} from "../../core/rolling-line-window.js";
import { dispatchPanelTitle } from "../../core/dispatch/presentation.js";
import { completionRoute, type CompletionRoute } from "../../core/dispatch/done-reconcile.js";
import {
  deliveryChunkNonce,
  deliveryNonce,
  type DurableDeliveryPayload,
} from "../../core/dispatch/delivery-proof.js";
import { promptExcerpt } from "../../core/prompt-excerpt.js";
import { buildSeamHelpPages } from "./help-text.js";
import { frameSteerPrompt, frameInterruptPrompt } from "../../core/steer.js";
import { agentChoiceRefusal, agentChoiceQuestion, agentChoiceOutput } from "../../core/choice/turn-origin.js";
import { formatLocalTime } from "../../core/format-time.js";
import { formatCoarseDuration } from "../../core/server-status.js";
import { humanInboxFrom, scrubDiscordUrls } from "../../core/human-inject.js";
import {
  TurnStatus,
  renderStatusPanel,
  formatContextUsage,
  formatAgentNotice,
  fmtTokens,
  hasOrigin,
} from "../../core/status-panel.js";
import { DispatchStatusPanel } from "../../core/dispatch-status-panel.js";
import { StatusSnapshotCard, observationFromTurn } from "../../core/status-snapshot.js";
import { LiveHelpManager } from "../../core/live-help/manager.js";
import type { VoiceConsoleManager } from "../../core/voice-console/manager.js";
import type { VoiceConsoleController } from "./voice-console-controller.js";
import {
  shouldAttachCompletedTurnVoice,
} from "./thread-voice-speech.js";
import {
  buildVoiceConsoleAliasModal,
  cycleVoiceConsolePace,
  cycleVoiceConsoleStyle,
  effectiveVoiceConsoleBindingProfile,
  inertVoiceConsoleAlias,
  parseVoiceConsoleAlias,
  parseVoiceConsoleInteraction,
  voiceConsolePreviewRequest,
  voiceConsoleVoiceIndex,
  type VoiceConsoleBindingEditorDraft,
} from "./voice-console-components.js";
import {
  renderDuplicateVoiceConfirmation,
  renderFanoutDisarmConfirmation,
  renderVoiceConsoleBindingEditor,
  renderVoiceConsoleEndConfirmation,
  renderVoiceConsoleMutationConfirmation,
  type VoiceConsoleMutationOutcome,
  renderVoiceConsoleVoicePreview,
  type VoiceConsolePanelSpec,
} from "./voice-console-panel.js";
import { DiscordAdapter } from "./adapter.js";
import { isWithinRoot } from "../../core/path-utils.js";
import {
  applyVoiceNoteTranscriptions,
  formatHeardMessage,
  voiceNoteSourceUrl,
  isVoiceNoteAttachment,
  withoutVoiceNotes,
} from "../../core/audio/voice-notes.js";
import {
  clipSpokenText,
  selectSpokenProse,
  shouldSpeakReply,
  speakReplyToOgg,
} from "../../core/audio/voice-replies.js";
import { ATTACH_FENCE_LANG, WAKE_FENCE_LANG, WATCH_FENCE_LANG, CHOICE_FENCE_LANG, RESULT_FENCE_LANG, sanitizeSpeakerName, sessionHasSeamMcp, withHarnessPreamble } from "../../core/agent-conventions.js";

import { PluginHost } from "../../plugins/host.js";
import type { McpInvocation } from "../../plugins/mcp-registry.js";
import { ExplicitReplyAudio } from "../../core/audio/explicit-reply-audio.js";
import type { SpeechInput } from "../../core/audio/speech-input.js";
import { replyTtsSettings } from "../../core/audio/reply-tts-settings.js";
import { installThreadNaming } from "../../core/thread-identity.js";
import type { SlashDispatchInvocation } from "../../plugins/slash-registry.js";
import {
  CHOICE_CUSTOM_TEXT_MAX,
  choiceAuthoringRules,
  choiceCardHideButtons,
  choiceClickRefusal,
  choiceConfirmNudge,
  choicePendingKey,
  choiceSelectionInRange,
  clampChoiceSelect,
  defaultMaxClicks,
  isChoiceAuthoringRefused,
  isChoiceMultiSelect,
  makeChoiceModalId,
  newChoiceId,
  normalizeIngress,
  parseChoiceCustomId,
  parseChoiceFence,
  parseChoiceSelectValues,
  parseChoiceSpec,
  renderChoicePanel,
  resolveIngestOptionIndex,
  resolveOptionTarget,
  type ChoiceCard,
  type ChoiceSpec,
} from "../../core/choice/types.js";
import { planChoiceDispatch, planChoiceMultiDispatch } from "../../core/choice/emit.js";
import { ChoiceResultHub, parseResultFence, extractSeamResultFromText } from "../../core/choice/result.js";
import {
  isDiscordSnowflake,
  newIngestEndpointId,
  parseIngestEndpointSpec,
  type IngestEndpoint,
} from "../../core/choice/endpoint.js";
import { ingestMintStoredModel } from "../../core/choice/ingest-model.js";
import { mintBridgeToken, hashBridgeToken } from "../../core/bridge-pairing.js";
import { FenceRegistry } from "../../plugins/fence-registry.js";
import {
  isInlineableForAgent,
  MAX_BYTES_PER_ATTACHMENT,
  resolveModelVisionRouting,
  type RejectedAttachment,
} from "../../agents/attachments.js";
import { errorMessage, stageAttachment, sweepStagedAttachments } from "@seam/adapters";
import {
  authorizeStagedImage,
  stagedAttachmentOwnerKey,
} from "../../core/vision/ollama-image-inspector.js";
import { splitForFlush } from "../../core/stream-flush.js";
import { FenceStream, type CompletedFence } from "../../core/fence-stream.js";
import { SerialQueue } from "../../core/serial-queue.js";
import { CardResultVault, type ClaimedCardResult } from "../../core/card-result-vault.js";
import { StreamingPanel } from "../../core/streaming-panel.js";
import {
  StreamingMessageRenderer,
  streamingMessageChunks,
  isInvalidMessagePayloadError,
} from "../../core/streaming-message-renderer.js";
import { mimeTypeForFilename } from "../../core/fence-mime.js";
import { resolveHostPath } from "../../core/host-path.js";
import { zipOneFile } from "../../core/zip-one.js";
import {
  assertSecretName,
  SECRET_TTL_MS,
  recordThreadSecretPath,
  listThreadSecrets,
  secretHarnessRules,
  sweepExpiredSecrets,
} from "../../core/thread-secrets.js";
import {
  defaultMessagesWhileBusy,
  defaultSessionConfig,
  type ActiveProject,
  type DelegationKind,
  type PanelOrigin,
  type PermissionPolicyMode,
  type Preset,
  type SessionConfigState,
  type StatusCardStyle,
  type StructuredPanel,
  type TurnState,
} from "../../core/types.js";
import { resolveDiscordSpeakerName } from "./adapter.js";
import type { TurnBinding } from "../../plugins/turn-activity-registry.js";
import {
  loadThreadMigrationPlan,
  runThreadMigrationPool,
} from "../../core/thread-migration.js";

const STATUS_EDIT_DEBOUNCE_MS = 2500;
const STATUS_HEARTBEAT_MS = 5000;
export const DISPATCH_SETTLEMENT_WARN_MS = 5_000;
const PLATFORM = "discord";

function terminalCardState(state: TurnState): boolean {
  return state === "Done" || state === "Failed" || state === "Timed out";
}

function permanentDiscordDeliveryCause(err: unknown): string | null {
  const code = err !== null && typeof err === "object" && "code" in err ? err.code : undefined;
  if (code !== 10003 && code !== 50001 && code !== 50035) return null;
  return `Discord rejected recorded delivery (${code}): ${err instanceof Error ? err.message : String(err)}`;
}

/**
 * Last resort when a quarantine has no recorded cause (#333).
 *
 * Reachable only from the boot re-notice path, for rows quarantined by a build
 * that predates classified refusals. A live refusal always carries a reason —
 * the constructor refuses an empty one — so seeing this in `stalled_reason`
 * means the row is old, not that a new site forgot to explain itself.
 */
const RETAINED_WITHOUT_REASON =
  "resume was retained after startup readiness; execution did not begin";

/** Stable bounded HTTP-facing failure text; never retain an Error/cause chain. */
function ingestFailureText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return (raw.trim() || "unknown failure").replace(/\s+/g, " ").slice(0, 1_000);
}

// `stalled` identifies a provider-sign-in wait; other retained attempts stay diagnostic.
export type ChannelQueueState = "idle" | "runtime_busy" | "queued" | "wedged" | "stalled";

export interface ChannelQueueHealth {
  state: ChannelQueueState;
  epoch: number;
  queued: number;
  ageMs: number;
  runtimeBusy: boolean;
  stalledDispatchCount: number;
  stalledDispatchIds: string[];
  /** #419: completed attempts with NO delivery disposition. They hold thread
   *  admission exactly like a stalled one, but carry no `stalled_utc`, so the
   *  recovery path could not see them and no operator control could clear
   *  them. Reported separately rather than folded into the stalled count,
   *  because the remedy differs: these are already finished and must be
   *  abandoned, never resumed. */
  unsettledDispatchCount: number;
  unsettledDispatchIds: string[];
}

interface ChannelQueueFence {
  channelId: string;
  epoch: number;
  /** Let the next queued task start while this one finishes its wrap-up. */
  release?: () => void;
}

interface ChannelQueueMeta {
  inboundMessageIds?: Set<string>;
  epoch: number;
  queued: number;
  runtimeIdleSinceMs?: number;
  /** Includes post-release presentation and wrap-up until the handler settles. */
  executing?: number;
}

interface QueueDiagnosticRows {
  inbound: InboundAdmission[];
  attempts: TurnAttempt[];
  unsettled: TurnAttempt[];
}

const emptyQueueRows = (): QueueDiagnosticRows => ({ inbound: [], attempts: [], unsettled: [] });
const QUEUE_INSPECTION_BATCH_SIZE = 8;

export class ChannelQueueFencedError extends Error {
  constructor(readonly channelId: string, readonly epoch: number) {
    super(`channel queue ${channelId} epoch ${epoch} was fenced`);
    this.name = "ChannelQueueFencedError";
  }
}

/**
 * Appended when a long job finishes onto a card whose collector has already
 * expired (#179). The result is still shown; the controls are not, so the note
 * has to say where they went.
 */
const LONG_JOB_CARD_EXPIRED_NOTE =
  "⏰ This session browser timed out while the job ran, so its buttons are gone — " +
  "run `/seam info sessions` again to act on the result.";

/** Flatten `**bold**` for a plain message, which has no embed. */
function stripMarkdownEmphasis(text: string): string {
  return text.replace(/\*\*/g, "");
}

/** The session-browser jobs that can outlive their card (#179). */
export type CardFallbackKind = "compaction" | "rebuild" | "compact_thread" | "summary" | "migration" | "import";

/**
 * The ONLY sentences a dead-token fallback may put in the thread (#179).
 *
 * A fixed table rather than a formatted string, because the card being replaced
 * was ephemeral and the thread is not. Composing this text at the call site is
 * how a session id — the name of a stored conversation — or a raw exception
 * message, which can carry file paths, prompt fragments or credentials, ends up
 * broadcast to everyone in the thread merely because an interaction token
 * expired. There is no parameter here to leak through.
 *
 * The RESULT the operator paid for is delivered separately, as a file
 * (`postCardFallback`); this is only the "your card is gone, here is what
 * happened" line.
 */
/**
 * Appended when a result was parked for private collection. Says that
 * something is waiting and how to get it — never what it is.
 */
export const CARD_RESULT_PARKED_NOTICE =
  "The result is held privately for you — run `/seam info sessions` in this thread to collect it.";

/** Fixed, contentless notice when a result cannot safely enter the vault. */
export const CARD_RESULT_REJECTED_NOTICE =
  "The private result could not be retained safely; check the bot logs for details.";

export const CARD_FALLBACK_TEXT: Record<CardFallbackKind, { ok: string; failed: string }> = {
  compaction: {
    ok: "🗳️ Your compaction finished, but the session browser expired before it could be shown. The new session is saved — run `/seam info sessions` to see and attach it.",
    failed: "🗳️ Your compaction failed, and the session browser expired before the error could be shown. Nothing was changed; check the bot logs for details.",
  },
  rebuild: {
    ok: "🏗️ Your Rebuild finished, but the session browser expired before it could be shown. Run `/seam info sessions` to see the result.",
    failed: "🏗️ Your Rebuild failed, and the session browser expired before the error could be shown. Nothing was changed; check the bot logs for details.",
  },
  compact_thread: {
    ok: "🧵 Compact from Thread finished, but the session browser expired before it could be shown. Run `/seam info sessions` to see the result.",
    failed: "🧵 Compact from Thread failed, and the session browser expired before the error could be shown. Nothing was changed; check the bot logs for details.",
  },
  summary: {
    ok: "🪄 Your AI summary finished, but the session browser expired before it could be shown.",
    failed: "🪄 Your AI summary failed, and the session browser expired before the error could be shown. Check the bot logs for details.",
  },
  migration: {
    ok: "🎉 Your session migration finished, but the session browser expired before it could be shown. Run `/seam info sessions` to see the result.",
    failed: "🎉 Your session migration failed, and the session browser expired before the error could be shown. Check the bot logs for details.",
  },
  import: {
    ok: "📤 Your session import finished, but the session browser expired before it could be shown. Run `/seam info sessions` to see the result.",
    failed: "📤 Your session import failed, and the session browser expired before the error could be shown. Check the bot logs for details.",
  },
};

/**
 * Default ceiling for the pre-close quiesce barrier (#174). Long enough for a
 * report-back enqueue and a card repaint to land, short enough that a wedged
 * agent cannot stall a restart — pm2 is already waiting on us at this point.
 */
const QUIESCE_TIMEOUT_MS = 10_000;

/** Result of one bounded shutdown drain phase (#174). */
export interface QuiesceOutcome {
  phase: "pre-dispose" | "post-dispose";
  /** True when the deadline won — outstanding work is left to boot repair. */
  timedOut: boolean;
  /**
   * True when a barrier stage threw. Reported separately from `timedOut`
   * because the two mean different things and NEITHER means "drained": a
   * swallowed rejection used to come back as `timedOut: false`, which reads as
   * a clean drain and is the most dangerous thing this type could say.
   */
  barrierFailed: boolean;
  /** The only positive signal: every stage ran and everything was quiet. */
  drained: boolean;
  activeTurns: number;
  inFlight: number;
  continuations: number;
}

export { catalogEffortChoices } from "./catalog-view.js";
export { presetModelSelectOptions } from "../../plugins/presets/view.js";

export function modelSelectionConfirmationPanel(
  current: string,
  picked: string,
  username: string
): StructuredPanel {
  if (picked === current) {
    return {
      color: 0x57f287,
      title: "✅ Model confirmed",
      fields: [{ name: "Model", value: `\`${current}\` *(no change)*`, inline: true }],
      footer: `Confirmed by ${username}`,
    };
  }
  return {
    color: 0x57f287,
    title: "✅ Model changed",
    fields: [
      { name: "Previous", value: `\`${current}\``, inline: true },
      { name: "New", value: `\`${picked}\``, inline: true },
    ],
    footer: `Changed by ${username}`,
  };
}
// Maximum total size of an inline-rendered fence message
// (```lang\n...\n``` plus optional notice). Fences whose rendered
// inline form would exceed this are uploaded as attachments instead.
// Discord's hard limit per message is 2000 chars; 1900 leaves headroom
// for the optional `_(notice)_` paragraph and a tiny safety margin.
const ORCH_INLINE_FENCE_MAX = 1900;

/** Resolved leaf access; group/command retain the full slash path. */
export type SlashGateOptions = {
  scope?: string | null;
  commandName?: string;
  group?: string | null;
  access?: SlashCommandAccess;
};

export interface VoiceConsoleVisibleTurnHandle {
  consoleId: string;
  bindingId: string;
  turnId: string;
}

/** Package E runtime facade; all renderer paths converge on this contract. */
export interface VoiceConsoleOrchestratorPort {
  beginVisibleTurn(channelRef: string, turnId: string): VoiceConsoleVisibleTurnHandle | null;
  acceptVisibleAgentText(
    handle: VoiceConsoleVisibleTurnHandle,
    ordinal: number,
    text: string
  ): void;
  finishVisibleTurn(handle: VoiceConsoleVisibleTurnHandle): Promise<void>;
  cancelVisibleTurn(handle: VoiceConsoleVisibleTurnHandle): Promise<void>;
  hasActiveBinding(channelRef: string): boolean;
  markBindingActivitySettled(channelRef: string): Promise<void>;
}

export interface DispatchInjectTurnResult {
  output: string;
  stopReason: string;
  deliveredOutput: string;
  toolSeen: boolean;
  statusCardDone: boolean;
  statusCardFinalizeTimeout?: SelfCanaryDispatchResult["statusCardFinalizeTimeout"];
}

/**
 * Glues the Discord adapter, the SessionRouter, and the agent runtimes
 * together. Handles incoming thread messages and `/seam` slash commands.
 */
export class Orchestrator {
  private readonly logger: Logger;
  private readonly config: Config;
  private readonly adapter: ChatAdapter;
  private readonly router: SessionRouter;
  private readonly store: SessionStore;
  private readonly replyAudio: ExplicitReplyAudio;
  private readonly replyAudioDeliveries = new Map<string, Promise<boolean>>();
  private readonly attemptBoot = randomUUID();
  private restartCutoff = false;
  private reauthProofBootChecked = false;
  private readonly dispatchAcquisitions = new Set<DispatchAcquisitionPhase>();

  /** Final restart cutoff, NOT ordinary drain/admission or intentional cancel.
   * Synchronous durable winner before teardown is allowed to reject prompts. */
  suspendForRestart(): void {
    this.restartCutoff = true;
    this.actionCards.detach();
    this.elicitations.detach();
    for (const panel of this.attemptStatusPanels.values()) panel.stop();
    this.attemptStatusPanels.clear();
    for (const unsubscribe of this.remoteAdoptionWaiters.values()) unsubscribe();
    this.remoteAdoptionWaiters.clear();
    for (const finish of this.remoteAdoptionFinishers.values()) finish();
    this.store.turnAttempts.suspendBoot(this.attemptBoot);
    for (const phase of this.dispatchAcquisitions) phase.shutdown();
  }
  private readonly renderer: Renderer;
  private readonly modelCatalog: ModelCatalogService;
  private readonly refreshModelIntelligence?: (forceSources: boolean) => Promise<ModelIntelligenceRefreshResult>;
  /** Installed by index.ts only while the upstream-status subsystem is active. */
  /** Installed by index.ts only when the staging test driver is configured. */
  private canaryRunner?: (target: CanaryTarget) => Promise<CanaryRunResult>;
  /** Injected only by deterministic restart tests; production uses detached PM2. */
  private readonly restartProcess: () => Promise<void>;
  /** Conversational config mutation engine (#58 P2/P3). Platform-agnostic; the
   *  orchestrator adds the Discord confirm card + apply/restart wiring. */
  private readonly configMutation: ConfigMutationService;
  private readonly plugins: PluginHost;
  private readonly identityEffects: ReturnType<typeof installThreadNaming>;
  /** #179: private hand-off for results whose card died before showing them. */
  private readonly cardResults: CardResultVault;
  private readonly elicitations: ElicitationManager;
  private readonly actionCards: ActionCardManager;

  /**
   * #174: one settle-promise per in-flight turn.
   *
   * This replaced a bare `activeTurns` counter. A counter can only be POLLED,
   * and the shutdown barrier needs to WAIT — an isolated turn (isolated
   * dispatch, isolated scheduled fire) appears in no other collection the
   * barrier watches, so the counter was the only evidence it existed. Holding
   * a promise per turn makes that wait exact instead of a spin, and makes the
   * count a derived value that cannot drift from reality.
   */
  private readonly activeTurnSettles = new Set<Promise<void>>();
  private restartPending = false;
  /** #174: set once WORK intake is closed, so `stopIntake()` is idempotent. */
  private intakeStopped = false;
  /**
   * #174: set once SHUTDOWN closes the Discord transport. Strictly stronger
   * than `intakeStopped` and deliberately separate — see `closeAdmission()`.
   */
  private gatewayClosed = false;
  /** Post-turn continuations run after the turn token is released.
   * `quiesce()` awaits them before controller-owned resources close. */
  private readonly pendingContinuations = new Set<Promise<void>>();
  private readonly channelQueues = new Map<string, Promise<void>>();
  private readonly channelGenerations = new Map<string, number>();
  /** Recovery replaces a channel tail by advancing this epoch. Every old
   * callback/output path checks its captured epoch before observable work. */
  private channelQueueEpochs = new Map<string, number>();
  private channelQueueMeta = new Map<string, ChannelQueueMeta>();
  /** Set by index.ts after construction; used by /seamadmin schedule handlers to
   *  arm/disarm timers and by the fire runner to drop deleted-thread schedules. */
  private scheduledManager?: ScheduledPromptManager;
  private scheduledActivity = new ScheduledActivityRegistry();
  /** Set by index.ts after construction; the DB sweeper for agent-scheduled
   *  wake events (#59). Held only so shutdown/diagnostics can reach it. */
  private wakeManager?: WakeManager;
  /** Set by index.ts after construction; the DB sweeper for agent-defined
   *  watches (#60). Held only so shutdown/diagnostics can reach it. */
  private watchManager?: WatchManager;
  /** Gemini Live voice-channel sessions (#98). In-memory run + durable rows. */
  private liveHelpManager?: LiveHelpManager;
  /** Explicit voice binding for authenticated speech → ordinary thread turns. */
  private voiceConsoleManager?: VoiceConsoleManager;
  private voiceConsoleControl?: VoiceConsoleController;
  private voiceConsole?: VoiceConsoleOrchestratorPort;
  private readonly voiceConsoleSpeechByChannel = new Map<string, VoiceConsoleVisibleTurnHandle>();
  private readonly voiceConsoleEphemeralViews = new Map<string, {
    consoleId: string;
    revision: number;
    userId: string;
    actions: ReadonlySet<string>;
    subjectId?: string;
  }>();
  private readonly voiceConsoleEditorDrafts = new Map<string, VoiceConsoleBindingEditorDraft>();
  /** Set by index.ts after construction; event-driven parked-prompt delivery (#88). */
  private parkedManager?: ParkedPromptManager;
  /** Post-turn activator for durable migrate_self dispatches (#141). */
  private selfMigrationHandler?: (
    target: SessionRecord,
    prepared: PreparedSelfMigration
  ) => Promise<ExecuteSelfMigrationOutcome>;
  /** The visual plugin loads independently of MCP. */
  private readonly cardVisualsReady: Promise<void>;
  private readonly scheduleUi: ReturnType<typeof installScheduleUi>;
  private readonly sessionBrowserReady: Promise<void>;
  /** Status-card poke after park/cancel so `📥 N waiting` updates immediately. */
  private onParkedChange?: () => void;
  /**
   * Wall-clock of the last real (msg.raw) user message per thread. A parked
   * fire that is older than this was superseded — D2: only the latest runs.
   */
  private readonly lastUserMessageAt = new Map<string, number>();
  /** Live self-renewal depth per thread (#59, D8): set while a woken turn runs
   *  (keyed by channelRef → the firing wake's `chainDepth`) so a `schedule_wake`
   *  call *during* that turn inherits depth+1. Absent ⇒ a fresh (depth-0) wake.
   *  In-memory by design — a restart breaks any runaway loop anyway. */
  private readonly activeWakeDepth = new Map<string, number>();
  /** The live dispatch currently executing on each target, for explicit operator cancellation. */
  private readonly activeLiveDispatch = new Map<string, string>();
  /** Exact Voice Console artifact currently inside the ordinary user-turn
   *  pipeline, plus ids fenced by Package A's durable quarantine recovery. */
  private readonly activeThreadVoiceDispatch = new Map<string, string>();
  private readonly quarantinedThreadVoiceDispatches = new Set<string>();
  /** Attempts whose exact bridge result is being adopted in this process.
   * Boot delivery reconciliation skips them so it cannot race the adopter's
   * nonce-backed first send; every other completed attempt still recovers. */
  private readonly adoptingRemoteResults = new Set<string>();
  private readonly remoteAdoptionFinishers = new Map<string, (retainChild?: boolean) => void>();
  private remoteRecoveryReconciliation?: Promise<void>;
  private readonly adoptedDeliveryRetryAfter = new Map<string, number>();
  private resumeLookupRetries?: Map<string, { generation: number; nextCheck: number; expiresAt: number; running?: boolean }>;
  private resumeLookupRetriesLoaded = false;
  private readonly remoteRecoveryLogFailures = new Map<string, {
    cause: string; err: unknown; sinceMs: number; lastLoggedMs: number;
  }>();
  private readonly attemptStatusPanels = new Map<string, DispatchStatusPanel<MessageRef>>();
  private readonly sharedSessionAttempts = new Set<string>();
  private readonly remoteAdoptionWaiters = new Map<string, () => void>();
  /** channelRef → the harness-stamped speaker id of the human turn CURRENTLY
   *  processing on that thread (#71/#57). Set at turn start when speaker identity
   *  is on and there's an author id, cleared in the turn's finally so it never
   *  leaks into a later dispatched/scheduled turn. The config_propose lock gate
   *  reads this (via `currentSpeaker`) — the id, never a display name. */
  private readonly currentSpeakerIds = new Map<string, string>();
  /** Discord author id of the CURRENT *user* turn on a thread (#91 D9).
   *  Always the message author id, independent of SPEAKER_IDENTITY_ENABLED.
   *  Unset for injected turns (dispatch / isolated / wake / watch). */
  private readonly currentAuthorIds = new Map<string, string>();
  /** In-memory pending multi-select picks (#94). Keyed by `${choiceId}:${userId}`
   *  → option indices. Reset on process restart is fine. */
  private readonly choicePending = new Map<string, number[]>();
  /** Set by index.ts after construction so command-layer cancel can finalize
   *  running/pending specs without going through dispose(). */
  private dispatchWatcher?: DispatchWatcher;
  /** channelRef → in-flight live-turn marker id. Command-layer cancel uses
   *  this to find the marker; dispose()/onDead must not. */
  private readonly liveTurnByChannel = new Map<string, string>();
  /** Set by index.ts after construction — pairing + debug + attach ferry. */
  private bridgeHub?: BridgeHub;
  /** In-memory /seam config edit drafts (#90). Idle TTL 60 min. */
  private readonly configUi: ReturnType<typeof installConfigUi>;
  private readonly presetsUi: ReturnType<typeof installPresetUi>;
  /** In-memory /seam config tts drafts. Idle TTL 60 min. */
  private readonly ttsEditor = new TtsEditorStore();
  /** #92: declared HTTP result waiters for ingest-triggered choice turns. */
  private choiceResults?: ChoiceResultHub;
  /** #95: synthetic session records for headless ingest jobs (dispatch id → record). */
  private readonly ingestJobs = new Map<string, SessionRecord>();
  /** Bot-wide slash autocomplete registry (#93). Keyed by group/sub/option. */
  private readonly autocomplete = new AutocompleteRegistry();
  /** Public POST /ingest base (no token). */
  private ingestUrl?: () => string;
  /** Stash a marker so a live-turn re-fire reuses it instead of writing a
   *  second one (which would double-resume on the next crash). */
  private readonly pendingLiveResume = new Map<string, LiveTurnMarker>();
  /** Situation already announced for a live refire. The prompt must reuse it. */
  private readonly stagedRecovery = new Map<string, RecoveryRender>();
  /** Shared start-gate so N resumes stagger instead of firing at once. */
  private readonly resumeScheduler = createResumeScheduler({
    staggerMs: TURN_RESUME_STAGGER_MS,
  });
  private readonly recoverySleep: (ms: number) => Promise<void>;
  private readonly fences: FenceRegistry;
  private readonly threadReconfigureReady: Promise<void>;

  constructor(opts: {
    logger: Logger;
    config: Config;
    adapter: ChatAdapter;
    router: SessionRouter;
    store: SessionStore;
    renderer: Renderer;
    fences?: FenceRegistry;
    plugins?: PluginHost;
    modelCatalog: ModelCatalogService;
    refreshModelIntelligence?: (forceSources: boolean) => Promise<ModelIntelligenceRefreshResult>;
    restartProcess?: () => Promise<void>;
    /** Test seam for bounded boot-recovery backoff. */
    recoverySleep?: (ms: number) => Promise<void>;
  }) {
    this.logger = opts.logger.child({ comp: "orchestrator" });
    this.config = opts.config;
    this.adapter = opts.adapter;
    this.router = opts.router;
    this.store = opts.store;
    this.replyAudio = new ExplicitReplyAudio(this.store.turnAttempts, (threadId, input) =>
      speakReplyToOgg({ ...replyTtsSettings(this.config, threadId), ...input, verbatim: true }));
    this.renderer = opts.renderer;
    this.fences = opts.fences ?? new FenceRegistry(this.logger);
    this.recoverySleep = opts.recoverySleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.modelCatalog = opts.modelCatalog;
    this.refreshModelIntelligence = opts.refreshModelIntelligence;
    this.restartProcess = opts.restartProcess ?? restartSeamAcpProcess;
    this.plugins = opts.plugins ?? new PluginHost(this.logger, { storageRoot: this.config.DATA_DIR, storageAliases: { presets: { "presets.sqlite": this.store.dbPath } } });
    this.registerKernelComponents();
    this.identityEffects = installThreadNaming({ config: this.config, store: this.store, router: this.router, adapter: this.adapter, logger: this.logger, plugins: this.plugins });
    this.cardResults = new CardResultVault(this.config.DATA_DIR, this.logger);
    this.elicitations = new ElicitationManager({
      store: this.store,
      adapter: this.adapter,
      logger: this.logger,
      currentUserId: (channelRef) => this.currentAuthorIds.get(channelRef),
      owner: async (row, response) => {
        const record = this.store.get(row.sessionRecordId);
        if (!record || record.acpSessionId !== row.acpSessionId) return {
          state: "gone", pid: 0, detail: !record
            ? "The originating session record no longer exists."
            : "The originating ACP session changed; its request is no longer current.",
        };
        const identity = JSON.parse(row.requestCorrelation) as {
          requestId?: string | number | null;
          owner?: { location: string; slot: number; ownerPid?: number };
        };
        // Older rows bind their original request when it is replayed.
        if (!identity.owner || identity.requestId === undefined) return undefined;
        const mux = this.bridgeHub?.muxFor(identity.owner.location);
        if (!mux) throw new Error(`bridge ${JSON.stringify(identity.owner.location)} is not connected`);
        const result = await mux.sendCmd(response ? "answerPermission" : "permissionStatus", {
          slot: identity.owner.slot, permission: {
            method: "elicitation/create", requestId: identity.requestId, sessionId: row.acpSessionId,
            ...(identity.owner.ownerPid ? { ownerPid: identity.owner.ownerPid } : {}),
          }, ...(response ? { response } : {}),
        }) as import("../../core/elicitation/types.js").ElicitationOwnerState;
        // Older children have no ordinary-request cache; unknown is not gone.
        return result.state === "gone" && result.pid > 0 && result.detail === undefined ? undefined : result;
      },
    });
    this.router.setElicitationHandlers({
      create: (record, request, context) => this.elicitations.create(record, request, context),
      complete: async (record, notification) => {
        const completed = await this.elicitations.completeUrl(
          notification.elicitationId,
          record.id
        );
        if (!completed) {
          this.logger.info(
            { elicitationId: notification.elicitationId, sessionId: record.id },
            "ignored stale or mismatched elicitation completion"
          );
        }
      },
      cancel: async (record, reason, detail) => {
        await this.elicitations.cancelForSession(record.id, reason, detail);
        await this.actionCards.cancelForSession(record, detail ?? "This permission request was interrupted.");
      },
    });

    // #58 P2/P3: the mutation engine reuses the router's precedence resolver
    // (describeConfig) and the operational catalog, and hot-reloads the LIVE preset maps
    // (config.channelPresets / config.threadPresets — the same references
    // SessionRouter holds) after a validated Tier-C write, so a channel-preset
    // change takes effect on the next turn with no redeploy (P0).
    this.configMutation = new ConfigMutationService({
      store: this.store,
      configKeys: this.plugins.configKeys,
      describeConfig: (record) => this.router.describeConfig(record),
      modelCatalog: this.modelCatalog,
      modelHideList: this.modelCatalog?.hideList,
      isAgentAvailable: (agentId, location) => Boolean(this.router.getProfile(agentId, location)),
      presetsFile: this.config.CHANNEL_PRESETS_FILE,
      tierCEnabled: this.config.SEAM_CONFIG_MUTATION_TIER_C_ENABLED,
      reloadPresets: () => this.reloadPresets(),
      // #69 Tier D: (re)arm the manager's croner timer after a schedule write, so
      // the row and the live timer never diverge. `scheduledManager` is set by
      // index.ts after construction; the `?.` guards the pre-wire window.
      reschedule: (id) => this.scheduledManager?.reschedule(id),
      defaultTimezone: SCHEDULE_DEFAULT_TZ,
      logger: this.logger,
    });

    this.cardVisualsReady = installCardVisuals({ plugins: this.plugins, config: this.config, store: this.store, router: this.router, mutation: this.configMutation,
      plan: () => this.getConfigApplyPlan(), offer: async (channel, actor, key) => {
        await this.configUi.ready;
        await this.configUi.ui.offerFollowChannel(channel, { id: actor.id, username: actor.name }, [key]);
      } });
    this.scheduleUi = installScheduleUi({
      plugins: this.plugins, config: this.config, logger: this.logger, store: this.store, router: this.router, modelCatalog: this.modelCatalog,
      manager: () => this.scheduledManager, runNow: (id, onReserved) => onReserved
        ? this.runScheduledPrompt(id, undefined, false, undefined, onReserved) : this.runScheduledPrompt(id),
      component: evt => scheduleUiInteraction(discordComponentInteractions.get(evt) as MessageComponentInteraction, {
        channel: interaction => this.channelRefFromInteraction(interaction) ?? undefined,
        mutationRefusal: interaction => this.slashAccessRefusal(interaction, { kind: "mutating" }),
        lifecycle: (interaction, collector, expired) => this.attachListLifecycle(interaction, collector, expired),
        onError: err => this.logger.warn({ err }, "schedule collector failed"),
      }),
      interaction: i => scheduleUiInteraction(i, {
        channel: interaction => this.channelRefFromInteraction(interaction) ?? undefined,
        mutationRefusal: interaction => this.slashAccessRefusal(interaction, { kind: "mutating" }),
        lifecycle: (interaction, collector, expired) => this.attachListLifecycle(interaction, collector, expired),
        onError: err => this.logger.warn({ err }, "schedule collector failed"),
      }),
    });
    this.presetsUi = installPresetUi({
      plugins: this.plugins, config: this.config, logger: this.logger, store: this.store, router: this.router, modelCatalog: this.modelCatalog,
      plan: () => this.getConfigApplyPlan(), agentsByHost: () => this.catalogAgentsByHost(),
      listWorkspace: channel => this.listHostWorkspacePaths(channel?.id), transport: this.adapter,
      promptRepoPath: (channel, options) => this.promptRepoPath(channel, options),
      resolveRequestedRepoPath: (channel, requested) => this.resolveRequestedRepoPath(channel, requested), repoDisplay: repo => this.repoDisplay(repo),
      canCreateThread: !!this.adapter.createThread,
      createThread: (channel, name, author) => this.createChildThread(channel, name, author), bindThread: channel => this.bindSessionToThread(channel),
      openTurn: (channel, record, preset, author) => this.startPresetOpeningTurn(channel, record, preset, author),
      reply: (target, user, channel) => this.adapter.restoreBrowserReply!(target, user, channel),
      track: work => this.trackedCardWork(work),
      component: evt => presetUiInteraction(discordComponentInteractions.get(evt) as MessageComponentInteraction | ModalSubmitInteraction, {
        channel: interaction => this.channelRefFromInteraction(interaction),
        projectScopeId: interaction => this.projectScopeId(interaction),
        mutationRefusal: interaction => this.slashAccessRefusal(interaction, { kind: "mutating" }),
      }),
      interaction: i => presetUiInteraction(i, {
        channel: interaction => this.channelRefFromInteraction(interaction),
        projectScopeId: interaction => this.projectScopeId(interaction),
        mutationRefusal: interaction => this.slashAccessRefusal(interaction, { kind: "mutating" }),
      }),
    });
    this.sessionBrowserReady = this.installSessionBrowser();

    this.configUi = installConfigUi({
      plugins: this.plugins, config: this.config, logger: this.logger, store: this.store,
      router: this.router, modelCatalog: this.modelCatalog,
      plan: () => this.getConfigApplyPlan(),
      transport: this.adapter,
      canEditChannelPreset: (user, parent) => Orchestrator.canEditChannelPreset(this.config, user, parent),
      agentChoices: () => agentLocationPickerChoices(this.router.listProfiles(), {
        bridges: this.config.bridgePresets.values(), connected: this.bridgeHub?.connectedIds(), agentsByHost: this.catalogAgentsByHost(),
      }),
      promptRepoPath: (channel, options) => this.promptRepoPath(channel, options),
      rebuild: channel => this.configSetRebuildNote(this.router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id, ...(channel.parentId ? { parentRef: channel.parentId } : {}), cwd: this.config.REPOS_ROOT }), channel),
      codeBlock: (text, language) => this.renderer.codeBlock(text, language),
      repoDisplay: repo => this.repoDisplay(repo),
      autocomplete: option => this.autocomplete.get("config", "set", option),
      interaction: i => configUiInteraction(i, this.channelRefFromInteraction(i) ?? undefined),
      parentChannels: async () => {
        if (!this.adapter.configParentChannels) throw new Error("This platform cannot enumerate parent channels.");
        return this.adapter.configParentChannels();
      },
    });

    const threadReconfigure = new ThreadReconfiguration({ config: this.config, store: this.store, router: this.router, adapter: this.adapter,
      plan: () => this.getConfigApplyPlan(), runtime: () => this.getRuntimeTransition(),
      allowed: (actor, parent) => Orchestrator.canEditChannelPreset(this.config, actor.id, parent),
      busy: ref => {
        const queue = this.inspectChannelQueue(ref);
        const work = this.inspectThreadWorkProgress(ref, Date.now(), queue);
        return this.isChannelBusy(ref) || queue.state !== "idle" || queue.unsettledDispatchCount > 0
          || work.watcherOwnedDispatchIds.length > 0 || work.queuedDispatchIds.length > 0 || work.assignedNotStartedDispatchIds.length > 0
          || work.activeUnobservedDispatchIds.length > 0 || work.progressing;
      },
    });
    this.threadReconfigureReady = this.plugins.loadBuiltins([{ id: "thread-reconfigure", load: async () => createThreadReconfigurePlugin(threadReconfigure) }]);

    this.actionCards = new ActionCardManager({
      store: this.store.actionCards, adapter: this.adapter, logger: this.logger,
      binding: (record, acpSessionId) => {
        const attempt = [...this.store.turnAttempts.list("active"), ...this.store.turnAttempts.list("suspended")]
          .find(row => row.spec.target === record.channelRef && row.remoteRecovery && (acpSessionId
            ? row.remoteRecovery.acpSessionId === acpSessionId
            : row.spec.session === "live"));
        if (!attempt?.remoteRecovery) return undefined;
        return { attemptId: attempt.id, location: attempt.remoteRecovery.location, slot: attempt.remoteRecovery.slot };
      },
      owner: async (row, response) => {
        const mux = this.bridgeHub?.muxFor(row.location);
        if (!mux) throw new Error(`bridge ${JSON.stringify(row.location)} is not connected`);
        return await mux.sendCmd(response ? "answerPermission" : "permissionStatus", {
          slot: row.slot, permission: { requestId: row.requestId, sessionId: row.acpSessionId,
            toolCallId: row.request.toolCall.toolCallId, ...(row.ownerPid ? { ownerPid: row.ownerPid } : {}) },
          ...(response ? { response } : {}),
        }) as { state: "pending" | "answered" | "gone"; pid: number };
      },
      isAttemptOpen: id => {
        const state = this.store.turnAttempts.get(id)?.state;
        return state === "active" || state === "suspended";
      },
      apply: (row, actor) => {
        const record = this.store.get(row.sessionId);
        if (!record) throw new Error("This proposal's session no longer exists.");
        const service = this.getConfigApplyPlan();
        const built = service.prepare(record, row.input, actor);
        if (!built.ok) throw new Error(built.error);
        const result = service.apply(built.plan);
        return { auditId: result.auditId, message: result.message };
      },
      afterApply: async row => {
        if (row.proposal.restartsSession) await this.getRuntimeTransition().retire(row.sessionId);
        await this.identityEffects.flush(row.sessionId);
        await this.adapter.sendMessage(row.channel, `✅ ${row.detail}`);
      },
    });
    this.store.turnAttempts.onSettled(id => {
      this.trackContinuation(this.releaseParkedFiles(id).catch(err =>
        this.logger.warn({ err, attemptId: id }, "parked file cleanup failed")));
      this.trackContinuation(this.confirmProvenSignins(id).catch(err =>
        this.logger.warn({ err, attemptId: id }, "completed-turn sign-in confirmation failed")));
      this.trackContinuation(this.retireParkedTurnCards(id).catch(err =>
        this.logger.warn({ err, attemptId: id }, "parked-turn card retirement failed")));
      this.trackContinuation(this.actionCards.finishAttempt(id).catch(err =>
        this.logger.warn({ err, attemptId: id }, "permission cleanup after turn failed")));
      // A replaced session cancels what was parked on it; only a parked turn still has a stalled reason.
      const gone = this.store.turnAttempts.get(id);
      if (gone?.state === "cancelled" && gone.source === "inbound") this.finishCancelledInbound(gone);
      // Normally the queue link starts the next batch. After the watchdog dropped the link, only this does.
      if (gone?.state === "completed" && gone.source === "inbound") {
        this.trackContinuation(Promise.resolve()
          .then(() => this.tryFireParked(gone.spec.target, this.platformForAttempt(gone)))
          .catch(err => this.logger.warn({ err, attemptId: id }, "waiting batch after a completed turn failed")));
      }
      if (gone?.stalledReason && gone.outcome?.error === OPERATOR_SESSION_REPLACED_REASON) {
        this.trackContinuation(this.adapter.sendMessage({ platform: this.platformForAttempt(gone), id: gone.spec.target },
          `🚫 Cancelled the parked turn \`${id}\`: this thread's session was replaced, for example by an agent or host change. ` +
          "Send the request again if you still want it.").catch(err =>
          this.logger.warn({ err, attemptId: id }, "replaced parked-turn notice failed")));
      }
      // Prompted turns finalize after output; early settlements have no live finalizer.
      this.trackContinuation(Promise.resolve().then(async () => {
        const attempt = this.store.turnAttempts.get(id);
        if (attempt) await this.refreshDispatchChoice(attempt.spec);
        if (attempt && !attempt.promptStarted) await this.renderPersistedAttemptCard(attempt);
      }).catch(err => this.logger.warn({ err, attempt: id }, "terminal status-card settlement failed")));
    });

    this.router.onSessionReplaced?.(channel => this.trackContinuation(
      new Promise<void>(resolve => setImmediate(resolve))
        .then(() => this.tryFireParked(channel.id, channel.platform))
        .catch(err => this.logger.warn({ err, channelId: channel.id }, "waiting batch after session replacement failed"))));

    this.autocomplete.register("config", "tts", "voice", "canonical", (ctx) =>
      toAutocompleteChoices(geminiTtsVoiceChoices(ctx.focusedValue))
    );
    this.autocomplete.register("voice", "configure", "voice", "canonical", (ctx) =>
      toAutocompleteChoices(geminiTtsVoiceChoices(ctx.focusedValue))
    );
    this.wireSlashAutocomplete();
  }

  /** Wait for the effects of committed identity changes. */
  async flushIdentityEffects(sessionId?: string): Promise<void> { await this.identityEffects.flush(sessionId); }

  /** Shared commit path for mutation writes and the raw preset-file watcher. */
  reloadPresets() {
    const reloaded = this.getConfigApplyPlan().reloadPresets(() => {
      const before = new Map(this.config.channelPresets);
      const result = reloadChannelPresets(this.config, this.config.CHANNEL_PRESETS_FILE, this.logger);
      if (result.ok) this.identityEffects.presetsCommitted(new Set(
        [...new Set([...before.keys(), ...this.config.channelPresets.keys()])]
          .filter(id => JSON.stringify(before.get(id)) !== JSON.stringify(this.config.channelPresets.get(id)))
      ));
      return result;
    });
    // A thread moved off an offline host may have waiting work that can run now.
    if (reloaded.ok) void this.parkedManager?.rehydrate();
    return reloaded;
  }

  async loadPlugins(): Promise<void> { await Promise.all([this.identityEffects.ready, this.cardVisualsReady, this.scheduleUi.ready, this.configUi.ready, this.presetsUi.ready, this.sessionBrowserReady, this.threadReconfigureReady]); }

  /**
   * Bounded slash autocomplete responders (#slash-autocomplete). Registered
   * next to the preset / TTS voice responders; dispatch stays in
   * `handleAutocompleteInteraction` (never a one-off branch there).
   */
  private catalogBinding(ctx: AutocompleteContext, selectedAgent?: string): CatalogBinding | null {
    const isNewThread = ctx.group === null && ctx.subcommand === "new";
    const newParent = isNewThread ? (ctx.parentId ?? ctx.channelId) : undefined;
    const inheritedNewAgent = isNewThread
      ? resolveChannelPreset(this.config, newParent, undefined).agent?.value
      : undefined;
    const raw = selectedAgent?.trim() || inheritedNewAgent ||
      (isNewThread ? this.config.DEFAULT_AGENT : ctx.agentId);
    if (!raw) return null;
    const parsed = parseAgentAtLocation(raw);
    const location = parsed.explicit
      ? parsed.location
      : isNewThread
        ? LOCAL_LOCATION
        : resolveThreadLocation(this.config, ctx.channelId);
    return { agentId: parsed.agentId, location };
  }

  private cachedDefaultModel(agentId: string, location: string): string {
    return this.modelCatalog?.model?.({ agentId, location }, "default")?.id ?? "default";
  }

  private choiceDefaultModel(record?: SessionRecord | null): string {
    if (record) {
      const described = this.router.describeConfig(record);
      return described.model?.value ?? this.store.readConfig(record).model ?? this.cachedDefaultModel(
        described.agent?.value ?? record.agentId,
        described.location?.value ?? LOCAL_LOCATION
      );
    }
    return this.cachedDefaultModel(this.config.DEFAULT_AGENT ?? "claude", LOCAL_LOCATION);
  }

  private catalogModelForAutocomplete(ctx: AutocompleteContext, binding: CatalogBinding): string | null {
    const selected = ctx.optionValues?.model?.trim();
    if (selected) return selected;
    if (!ctx.channelId) return null;
    const record = this.store.get(makeSessionId(PLATFORM, ctx.channelId));
    const current = record ? this.router.describeConfig(record).model.value : null;
    if (current && this.modelCatalog.model(binding, current)) return current;
    return this.modelCatalog.model(binding, "default")?.id ?? null;
  }

  private currentModelForAutocomplete(ctx: AutocompleteContext, binding: CatalogBinding): string | undefined {
    if (!ctx.channelId || ctx.group === null && ctx.subcommand === "new") return undefined;
    const record = this.store.get(makeSessionId(PLATFORM, ctx.channelId));
    if (!record) return undefined;
    const current = this.router.describeConfig(record);
    return current.agent.value === binding.agentId && current.location.value === binding.location ? current.model.value : undefined;
  }

  /** Connected inventory plus durable observations for offline remote-only agents. */
  private catalogAgentsByHost(): Map<string, Set<string>> {
    const out = this.bridgeHub?.installedAgentsByHost() ?? new Map<string, Set<string>>();
    const knownBindings = typeof this.modelCatalog.knownBindings === "function"
      ? this.modelCatalog.knownBindings()
      : [];
    for (const { agentId, location } of knownBindings) {
      if (isGrokDisabled(agentId, this.config.GROK_ENABLED)) continue;
      if (this.bridgeHub?.get(location)) continue;
      const ids = out.get(location) ?? new Set<string>();
      ids.add(agentId);
      out.set(location, ids);
    }
    return out;
  }

  private wireSlashAutocomplete(): void {
    const registerConfigSurface = (
      option: ConfigSetFieldName,
      mode: "canonical" | "opaque",
      responder: AutocompleteResponder
    ) => {
      this.autocomplete.register("config", "set", option, mode, responder);
      this.autocomplete.register(null, "new", option, mode, responder);
    };
    this.autocomplete.register("catalog", "refresh", "agent", "canonical", (ctx) =>
      labeledAutocompleteChoices(
        [
          { name: "All catalogs", value: "all" },
          ...agentLocationPickerChoices(this.router.listProfiles(), {
            bridges: this.config.bridgePresets.values(),
            connected: this.bridgeHub?.connectedIds(),
            agentsByHost: this.catalogAgentsByHost(),
          }).map((choice) => ({ name: choice.label, value: choice.value })),
        ],
        ctx.focusedValue
      )
    );
    const agentAtLocationResponder: AutocompleteResponder = (ctx) => {
      try {
        const choices = agentLocationPickerChoices(this.router.listProfiles(), {
          bridges: this.config.bridgePresets.values(),
          connected: this.bridgeHub?.connectedIds(),
          agentsByHost: this.catalogAgentsByHost(),
        });
        return labeledAutocompleteChoices(
          choices.map((c) => ({ name: `${c.label} (${c.value})`, value: c.value })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    };
    this.autocomplete.register("config", "agent", "id", "canonical", agentAtLocationResponder);

    registerConfigSurface("agent", "canonical", agentAtLocationResponder);

    const repoResponder: AutocompleteResponder = async (ctx) => {
      try {
        const dirs = await this.listHostWorkspacePaths(ctx.channelId);
        if (!dirs) return [];
        return labeledAutocompleteChoices(
          dirs.map((p) => ({ name: path.basename(p), value: p })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    };
    this.autocomplete.register("config", "repo", "path", "canonical", repoResponder);
    const configSurfaceRepoResponder: AutocompleteResponder = async (ctx) => {
      try {
        const selected = ctx.optionValues?.agent?.trim();
        const parsed = selected ? parseAgentAtLocation(selected) : undefined;
        const location = parsed?.explicit
          ? parsed.location
          : ctx.group === null && ctx.subcommand === "new"
            ? LOCAL_LOCATION
            : undefined;
        const dirs = await this.listHostWorkspacePaths(ctx.channelId, location);
        if (!dirs) return [];
        return labeledAutocompleteChoices(
          dirs.map((p) => ({ name: path.basename(p), value: p })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    };
    registerConfigSurface("repo", "canonical", configSurfaceRepoResponder);

    this.autocomplete.register("config", "model", "id", "canonical", async (ctx) => {
      try {
        const binding = this.catalogBinding(ctx);
        if (!binding) return [];
        const models = this.modelCatalog.models(binding, { current: this.currentModelForAutocomplete(ctx, binding) });
        return labeledAutocompleteChoices(
          models.map((m) => ({
            name: m.displayName && m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id,
            value: m.id,
          })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    });

    const configSurfaceModelResponder: AutocompleteResponder = async (ctx) => {
      try {
        const selectedAgent = ctx.optionValues?.agent?.trim() ||
          (ctx.group === null && ctx.subcommand === "new" ? undefined : ctx.agentId);
        const binding = this.catalogBinding(ctx, selectedAgent);
        if (!binding) return [];
        const models = this.modelCatalog.models(binding, { current: this.currentModelForAutocomplete(ctx, binding) });
        return labeledAutocompleteChoices(
          models.map((m) => ({
            name: m.displayName && m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id,
            value: m.id,
          })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    };
    registerConfigSurface("model", "canonical", configSurfaceModelResponder);

    const configSurfaceEffortResponder: AutocompleteResponder = (ctx) => {
      try {
        const selectedAgent = ctx.optionValues?.agent?.trim() ||
          (ctx.group === null && ctx.subcommand === "new" ? undefined : ctx.agentId);
        const binding = this.catalogBinding(ctx, selectedAgent);
        const model = binding ? this.catalogModelForAutocomplete(ctx, binding) : null;
        const levels = binding && model ? this.modelCatalog.effortChoices(binding, model) : [];
        return labeledAutocompleteChoices(
          [
            ...(levels.includes("default") ? [{ name: "Default / unset", value: "default" }] : []),
            ...catalogEffortChoices(levels.filter((level) => level !== "default")).map((choice) => ({
              name: choice.label,
              value: choice.value,
            })),
          ],
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    };
    registerConfigSurface("effort", "canonical", configSurfaceEffortResponder);

    this.autocomplete.register("config", "effort", "level", "canonical", (ctx) => {
      try {
        const binding = this.catalogBinding(ctx);
        const model = binding ? this.catalogModelForAutocomplete(ctx, binding) : null;
        const levels = binding && model ? this.modelCatalog.effortChoices(binding, model) : [];
        return labeledAutocompleteChoices(
          catalogEffortChoices(levels).map((choice) => ({ name: choice.label, value: choice.value })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    });

    const configSurfaceRoleResponder: AutocompleteResponder = (ctx) =>
      labeledAutocompleteChoices(
        [
          { name: "Auto / none", value: "auto" },
          { name: "Orchestrator", value: "orchestrator" },
          { name: "Worker", value: "worker" },
          { name: "QA", value: "qa" },
          { name: "Analyst", value: "analyst" },
          { name: "Planner", value: "planner" },
        ],
        ctx.focusedValue
      );
    registerConfigSurface("role", "canonical", configSurfaceRoleResponder);
    const fixedSetChoices: ReadonlyArray<{
      option: "permissions" | "card" | "gif";
      choices: ReadonlyArray<{ name: string; value: string }>;
    }> = [
      {
        option: "permissions",
        choices: [
          { name: "Always approve", value: "always" },
          { name: "Ask each time", value: "ask" },
          { name: "Deny", value: "deny" },
        ],
      },
      {
        option: "card",
        choices: [
          { name: "Full", value: "full" },
          { name: "Simple", value: "simple" },
          { name: "Default / inherit", value: "default" },
        ],
      },
      {
        option: "gif",
        choices: [
          { name: "On", value: "on" },
          { name: "Off", value: "off" },
          { name: "Default / inherit", value: "default" },
        ],
      },
    ];
    for (const { option, choices } of fixedSetChoices) {
      registerConfigSurface(option, "canonical", (ctx) =>
        labeledAutocompleteChoices(choices, ctx.focusedValue)
      );
    }
    registerConfigSurface("queue-mode", "canonical", this.autocomplete.get("config", "set", "gif")!);

    this.autocomplete.register("config", "mode", "id", "canonical", (ctx) => {
      try {
        if (!ctx.sessionId) return [];
        const rt = this.router.getRuntime(ctx.sessionId);
        const modes = rt?.getSessionInfo()?.availableModes ?? [];
        return labeledAutocompleteChoices(
          modes.map((m) => ({
            name: m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id,
            value: m.id,
          })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    });

    this.autocomplete.register(null, "workflows", "resume", "opaque", async (ctx) => {
      if (!ctx.channelId) return [];
      const rows = await this.collectInterruptedRows(ctx.channelId);
      return tokenAutocompleteChoices(rows.filter(row => interruptedRowActions(row).includes("resume"))
        .map(row => ({ id: row.id, label: workflowActionLabel("resume", row, new Date()) })), ctx.focusedValue);
    });
    this.autocomplete.register(null, "workflows", "cancel-wake", "opaque", (ctx) => {
      try {
        if (!ctx.channelId) return [];
        return tokenAutocompleteChoices(
          this.listWakes(PLATFORM, ctx.channelId).map((w) => ({
            id: w.id,
            label: w.reason || w.id,
          })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    });
    this.autocomplete.register(null, "workflows", "cancel-watch", "opaque", (ctx) => {
      try {
        if (!ctx.channelId) return [];
        return tokenAutocompleteChoices(
          this.listWatches(PLATFORM, ctx.channelId).map((w) => ({
            id: w.id,
            label: w.reason || `${w.kind}:${w.spec}`,
          })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    });
    this.autocomplete.register(null, "workflows", "cancel-choice", "opaque", (ctx) => {
      try {
        if (!ctx.channelId) return [];
        return tokenAutocompleteChoices(
          this.store.listOpenChoiceCards(PLATFORM, ctx.channelId).map((c) => ({
            id: c.id,
            label: c.title,
          })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    });
    this.autocomplete.register(null, "workflows", "cancel-ingest", "opaque", (ctx) => {
      try {
        if (!ctx.channelId) return [];
        return tokenAutocompleteChoices(
          this.store.listOpenIngestEndpoints(PLATFORM, ctx.channelId).map((e) => ({
            id: e.id,
            label: e.name,
          })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    });
    this.autocomplete.register(null, "workflows", "cancel-live", "opaque", (ctx) => {
      try {
        if (!ctx.channelId) return [];
        const rows = (this.liveHelpManager?.listForThread(PLATFORM, ctx.channelId) ?? []).filter(
          (s) => s.status === "starting" || s.status === "live"
        );
        return tokenAutocompleteChoices(
          rows.map((s) => ({
            id: s.id,
            label: s.channelName ? `${s.channelName} · ${s.status}` : s.status,
          })),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    });

    this.autocomplete.register(null, "steer", "thread", "opaque", async (ctx) => {
      try {
        const parent = ctx.projectScopeId ?? ctx.parentId;
        if (!parent) return [];
        const siblings = this.store.listSessionsByParent(PLATFORM, parent);
        const inspections = await this.inspectChannelQueues(siblings.map(s => s.channelRef));
        return labeledAutocompleteChoices(
          siblings.map((s) => {
            let agent = s.agentId;
            try {
              const v = this.router.describeConfig(s)?.agent?.value;
              if (typeof v === "string" && v) agent = v;
            } catch {
              /* mock routers */
            }
            const queue = inspections.get(s.channelRef)!.queue;
            const busy =
              queue.state === "idle"
                ? "idle"
                : queue.state === "runtime_busy"
                  ? "busy"
                  : queue.state;
            return {
              name: `${s.channelRef} · ${agent} · ${busy}`,
              value: s.channelRef,
            };
          }),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    });
    this.autocomplete.register(null, "recover", "thread", "opaque", async (ctx) => {
      try {
        const parent = ctx.projectScopeId ?? ctx.parentId;
        if (!parent) return [];
        const siblings = this.store.listSessionsByParent(PLATFORM, parent);
        const inspections = await this.inspectChannelQueues(siblings.map(record => record.channelRef));
        return labeledAutocompleteChoices(
          siblings.map((record) => {
            const health = inspections.get(record.channelRef)!.queue;
            return {
              name: `${record.channelRef} · ${health.state} · epoch ${health.epoch}`,
              value: record.channelRef,
            };
          }),
          ctx.focusedValue
        );
      } catch {
        return [];
      }
    });
  }

  /**
   * Discord autocomplete dispatcher (#93). Looks up a registry responder and
   * always `respond()`s — empty list on miss or error, never throws.
   */
  async handleAutocompleteInteraction(interaction: AutocompleteInteraction): Promise<void> {
    // Refusal answers with no suggestions — Discord shows an empty list rather
    // than an error, and nothing reads the store.
    return this.runInbound(
      "autocomplete",
      () => this.handleAutocompleteInteractionInner(interaction),
      async () => {
        await interaction.respond([]).catch(() => {});
      }
    );
  }

  private async handleAutocompleteInteractionInner(
    interaction: AutocompleteInteraction
  ): Promise<void> {
    await this.loadPlugins();
    await safeAutocompleteRespond(
      (choices) => interaction.respond(choices),
      async () => {
        const group = interaction.options.getSubcommandGroup(false);
        const sub = interaction.options.getSubcommand(false);
        const focused = interaction.options.getFocused(true);
        const pluginContext = this.autocompleteContext(interaction, group, sub, focused.name, String(focused.value ?? ""));
        const pluginResponder = this.plugins.slash.autocomplete(interaction.commandName ?? "seam", pluginContext);
        if (pluginResponder) return pluginResponder(pluginContext);
        const responder = this.autocomplete.get(group, sub, focused.name);
        if (!responder) return [];
        return responder(
          this.autocompleteContext(
            interaction,
            group,
            sub,
            focused.name,
            String(focused.value ?? "")
          )
        );
      }
    );
  }

  private autocompleteContext(
    interaction: ChatInputCommandInteraction | AutocompleteInteraction,
    group: string | null,
    subcommand: string | null,
    optionName: string,
    focusedValue: string
  ): AutocompleteContext {
    const channelId = interaction.channelId ?? undefined;
    const ch = interaction.channel as
      | { isThread?: () => boolean; parentId?: string | null }
      | null
      | undefined;
    const parentId =
      ch && typeof ch.isThread === "function" && ch.isThread()
        ? (ch.parentId ?? undefined)
        : undefined;
    const session = channelId ? this.store.get(makeSessionId(PLATFORM, channelId)) : undefined;
    let agentId = session?.agentId;
    if (session) {
      agentId = this.router.describeConfig(session).agent.value;
    }
    return {
      group,
      subcommand,
      optionName,
      focusedValue,
      projectScopeId: this.projectScopeId(interaction),
      channelId,
      parentId,
      sessionId: session?.id,
      agentId,
      optionValues: collectStringOptionValues(interaction.options.data ?? []),
    };
  }

  private normalizeAutocompleteSubmission(
    interaction: ChatInputCommandInteraction,
    group: string | null,
    subcommand: string,
    optionName: string,
    input: string
  ): Promise<string> {
    return this.autocomplete.normalizeSubmission(
      group,
      subcommand,
      optionName,
      input,
      this.autocompleteContext(interaction, group, subcommand, optionName, input)
    );
  }

  /**
   * Propose a config mutation for the calling thread (#58 P2/P3), invoked by the
   * seam-MCP `config_propose` tool. Validates + builds the diff (side-effect
   * free), posts a confirm CARD into the thread, and returns as soon as the card
   * is posted — the change is applied only when a human clicks Apply (D5). The
   * lock is enforced in the tool layer BEFORE this is called (D2); this method
   * never bypasses it.
   */
  async proposeConfig(
    record: SessionRecord,
    input: ConfigMutationInput
  ): Promise<ConfigProposeOutcome> {
    const built = this.getConfigApplyPlan().buildProposal(record, input);
    if (!built.ok) return { ok: false, error: built.error };
    const proposal = built.proposal;

    if (proposal.tier === "model-hide" && !this.config.SEAM_CONFIG_ADMIN_USER_IDS?.size) {
      return { ok: false, error: "Model hiding requires a configured config admin to confirm." };
    }
    try { await this.actionCards.propose(record, input, proposal); }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }

    return {
      ok: true,
      summary: proposal.title,
      fields: proposal.fields,
      warnings: proposal.warnings,
      restartsSession: proposal.restartsSession,
    };
  }

  private registerKernelComponents(): void {
    const context = Object.freeze({ logger: this.logger, config: undefined });
    this.plugins.components.register("kernel", [
      { namespace: "seam-elicit:", types: ["button", "select", "modal"], lifetime: "persistent", access: "read-only", authorization: "user",
        acknowledgement: evt => evt.kind === "button" && evt.customId.startsWith("seam-elicit:answer:") ? "modal" : "update",
        handle: evt => this.elicitations.handleComponent(evt) },
      { namespace: QUEUED_BATCH_COMPONENT, types: ["button"], lifetime: "persistent", access: "mutating", authorization: "user",
        acknowledgement: "update", handle: evt => this.handleQueuedBatchComponent(evt) },
      { namespace: "seam-tts:", types: ["button", "select", "modal"], lifetime: "persistent", access: "read-only", authorization: "user",
        acknowledgement: "update", handle: evt => this.handleTtsEditorComponent(evt) },
      { namespace: "tvc:", types: ["button", "select", "modal"], lifetime: "persistent", access: "read-only", authorization: "user",
        acknowledgement: evt => {
          const parsed = parseVoiceConsoleInteraction({ customId: evt.customId, values: [...evt.values ?? []] });
          return evt.kind === "button" && parsed.ok && parsed.id.action === "edit-alias" ? "modal" : "update";
        },
        handle: evt => this.runVoiceConsoleComponent(evt) },
    ], context);
    this.plugins.components.register("kernel-actions", [
      { namespace: "seam-perm:", types: ["button"], lifetime: "persistent", access: "read-only", authorization: "user",
        acknowledgement: "update",
        handle: evt => this.actionCards.handlePermission(evt) },
      { namespace: "seam-cfg:", types: ["button"], lifetime: "persistent", access: "mutating", authorization: "config-admin",
        acknowledgement: "update",
        handle: evt => this.actionCards.handleProposal(evt) },
    ], context);
  }

  install(): void {
    this.adapter.onMessage((msg) =>
      this.runInbound(
        "message",
        () => this.handleIncomingMessage(msg),
        async () => {
          await this.adapter.sendMessage?.(
            { platform: msg.channel.platform, id: msg.channel.id },
            "⏳ Restarting — I'll pick this up as soon as I'm back."
          );
        }
      )
    );
    this.adapter.onComponent?.((evt) => {
      // Admission and shutdown tracking cover every persistent contribution.
      return this.runInbound(
        "component",
        async () => {
          await this.loadPlugins();
          const contribution = this.plugins.components.get(evt.customId, evt.kind);
          if (contribution) {
            const queueControl = contribution.namespace === QUEUED_BATCH_COMPONENT;
            const access = queueControl ? Orchestrator.slashAccess("queue")
              : { kind: typeof contribution.access === "function" ? contribution.access(evt.customId) : contribution.access };
            const scope = evt.channel.parentId ?? evt.channel.id;
            const admins = this.config.SEAM_CONFIG_ADMIN_USER_IDS;
            const refusal = !(queueControl ? this.userAllowed(evt.channel.platform, evt.userId) : this.config.DISCORD_ALLOWED_USER_IDS.has(evt.userId)) ? "This user is not allowed to use Seam."
              : Orchestrator.isParticipantSlashRefused(this.config, "", evt.userId, { access }) ? PARTICIPANT_CONFIG_REFUSAL
              : Orchestrator.isLockedSlashRefused(this.config, scope, "", evt.userId, { access }) ? "🔒 This channel is locked — its configuration can't be changed."
              : contribution.authorization === "config-admin" && admins && !admins.has(evt.userId) ? "This action requires a config admin." : undefined;
            if (refusal) { await evt.replyEphemeral(refusal); return; }
            await this.plugins.components.dispatch(evt);
            return;
          }
        },
        async () => {
          await evt
            .replyEphemeral("♻️ Restarting — that action was not taken. Try again in a moment.")
            .catch(() => {});
        }
      );
    }, evt => this.plugins.components.acknowledgement(evt) ?? "update");
    this.adapter.onChoiceInteraction?.((evt) =>
      this.runInbound(
        "choice",
        () => this.handleChoiceCardInteraction(evt),
        async () => {
          await evt
            .replyEphemeral("♻️ Restarting — your pick was not recorded. Try again in a moment.")
            .catch(() => {});
        }
      ), evt => {
        const parsed = parseChoiceCustomId(evt.customId);
        const card = parsed && this.store.getChoiceCard(parsed.choiceId);
        const index = parsed?.kind === "select" ? Number.parseInt(evt.values?.[0] ?? "", 10) : parsed?.optionIndex;
        return evt.kind !== "modal" && card && !card.select && index !== undefined && card.options[index]?.kind === "custom" ? "modal" : "update";
      }
    );
    this.adapter.onThreadDelete?.((channelRef) => this.handleThreadDeleted(channelRef));
    // DB-backed channel activation (#22): let the adapter's channel gate treat
    // an enabled active_projects row as allowed, additive to the env allowlist.
    this.adapter.setActiveChannelCheck?.((ref) => this.store.isChannelActive(ref));
    this.watchSentinel();
    this.watchQueueWedges();
    this.trackContinuation(this.recoverBatchCancellations());
  }

  /** Rebind cards to their surviving requests; retire only requests that ended. */
  async recoverElicitations(): Promise<number> {
    await this.actionCards.recover();
    return this.elicitations.recoverOpen();
  }

  requestPermission(record: SessionRecord, req: RequestPermissionRequest, requestId: string | number | null): Promise<RequestPermissionResponse> {
    return this.actionCards.requestPermission(record, req, requestId);
  }

  /**
   * The Voice Console component handler plus its user-facing recovery — the
   * only one of the four that tells the user, falling back to a follow-up when
   * the interaction was already acknowledged.
   *
   * If BOTH posts fail this rethrows, so the aggregate's per-handler catch
   * reports it. The old trailing `.catch(() => {})` swallowed exactly that
   * case: the action failed, the user was never told, and nothing was logged.
   */
  private async runVoiceConsoleComponent(evt: ComponentEvent): Promise<void> {
    try {
      await this.handleVoiceConsoleComponent(evt);
    } catch (err) {
      this.logger.warn({ err, customId: evt.customId }, "voice console component failed");
      await evt
        .replyEphemeral(
          `Voice Console action failed: ${err instanceof Error ? err.message : String(err)}`
        )
        .catch(() => evt.followUpEphemeral(`Voice Console action failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  /** Instant cleanup when a thread is deleted: drop its scheduled prompts.
   *  (Fire-time 404 is the lazy fallback if the bot was offline when the delete
   *  happened.) Also drops a parked prompt (#88). Any pre-#158 bytes under
   *  `data/scheduled-attachments/` are deliberately left alone. */
  /**
   * #174: skipped during shutdown — pure cleanup with an existing lazy
   * fallback (a fire against a deleted thread 404s and drops the row then), so
   * deferring to the next boot costs nothing. Tracked when it does run.
   */
  private async handleThreadDeleted(channelRef: string): Promise<void> {
    return this.runInbound("thread-delete", () => this.handleThreadDeletedInner(channelRef));
  }

  private async handleThreadDeletedInner(channelRef: string): Promise<void> {
    const rows = this.store.listScheduledByChannel(PLATFORM, channelRef);
    if (rows.length > 0) {
      this.logger.info({ channelRef, count: rows.length }, "thread deleted; dropping scheduled prompts");
      for (const row of rows) {
        this.scheduledManager?.disarm(row.id);
        this.store.deleteScheduled(row.id);
      }
    }
    await this.dropParkedForDeletedThread(channelRef);
  }

  async postNotification(message: string): Promise<void> {
    const channelId = this.config.DISCORD_NOTIFICATIONS_CHANNEL_ID;
    if (!channelId) return;
    try {
      await this.adapter.sendMessage({ platform: PLATFORM, id: channelId }, `**seam-acp**: ${message}`);
    } catch (err) {
      this.logger.warn({ err }, "failed to post notification");
    }
  }

  /**
   * In-flight turns (user + scheduled + dispatch), derived from the tracked
   * set so the count and the thing shutdown awaits can never disagree.
   */
  private get activeTurns(): number {
    return this.activeTurnSettles.size;
  }

  /**
   * Register an in-flight turn; the returned release MUST be called from a
   * `finally`. Every turn — queued or isolated — goes through here, which is
   * what lets `settleAllWork()` await turn completion directly instead of
   * watching a number and hoping.
   */
  private beginTurn(): () => void {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => (settle = resolve));
    this.activeTurnSettles.add(settled);
    return () => {
      // Idempotent: a double release must not drop a later turn's promise.
      if (!this.activeTurnSettles.delete(settled)) return;
      settle();
    };
  }

  /** In-flight turns (user + scheduled + dispatch). */
  activeTurnCount(): number {
    return this.activeTurns;
  }

  /** Counts logical occurrences, not the live schedule's nested turn tokens. */
  activeScheduledOccurrenceCount(): number { return this.scheduledActivity?.snapshot().length ?? 0; }

  /** Token-resolved scope only. Require both frozen and current channel
   * membership so a moved/deleted thread cannot leak work to its former parent. */
  scheduledWorkForCaller(caller: Pick<SessionRecord, "platform" | "channelRef" | "parentRef">): ScheduledActivitySnapshot {
    const all = this.scheduledActivity?.snapshot() ?? [];
    return { total: all.length, entries: all.filter(work => {
      if (work.platform !== caller.platform) return false;
      const current = this.store.getByChannel(work.platform, work.channelRef);
      if (!current) return false;
      return caller.parentRef
        ? work.parentRef === caller.parentRef && current.parentRef === caller.parentRef
        : work.channelRef === caller.channelRef;
    }) };
  }

  /** True when this thread has admitted work, including a tail whose runtime
   * has gone idle while its renderer/finalizer remains wedged (#180). */
  isChannelBusy(channel: string | ChannelRef): boolean {
    const id = typeof channel === "string" ? channel : channel.id;
    const platform = typeof channel === "string" ? this.platformForChannel(channel) : channel.platform;
    if (this.channelQueues.has(this.queueChannelRef(id, platform)) || this.store.hasUnstartedUserBatch(platform, id)) return true;
    return this.store.listInboundNonterminal(id).some(row => {
      if (row.platform !== platform || row.commandResult) return false;
      const attempt = this.store.turnAttempts.get(inboundAttemptId(row.messageId));
      // A finished turn still owns the thread through its queue link until its answer is posted.
      return attempt ? attempt.state !== "cancelled" && attempt.state !== "completed"
        : !this.failedSetups?.has(row.messageId);
    });
  }

  /** Messages whose setup failed in this process. Their rows wait for the next boot, so nothing is running them. */
  private readonly failedSetups = new Set<string>();

  /** Work that is running, or that Seam will finish by itself. Anything else unfinished waits for a person. */
  private hasWorkInProgress(channel: ChannelRef): boolean {
    if (this.channelQueues.has(this.queueChannelRef(channel.id, channel.platform))
      || this.store.hasUnstartedUserBatch(channel.platform, channel.id)) return true;
    return this.store.listInboundNonterminal(channel.id).some(row => row.platform === channel.platform
      && !row.commandResult && this.finishesUnaided(row));
  }

  private finishesUnaided(row: InboundAdmission): boolean {
    const attempt = this.store.turnAttempts.get(inboundAttemptId(row.messageId));
    // Unclaimed: queued or awaiting boot recovery. A legacy `running` row is never replayed.
    if (!attempt) return row.state === "pending" && !this.failedSetups?.has(row.messageId);
    return this.attemptFinishesUnaided(attempt);
  }

  private attemptFinishesUnaided(attempt: TurnAttempt): boolean {
    if (attempt.state !== "suspended") return attempt.state !== "cancelled" && attempt.state !== "completed";
    if (isAwaitingReauth(attempt.stalledReason)) return false;
    // The bridge still holds it, even while disconnected or silent.
    if (attempt.remoteRecovery) return true;
    const lookup = attempt.resumeLookupFailure;
    if (lookup?.waiting) return Date.now() - Date.parse(lookup.firstFailedUtc) < 15 * 60_000;
    return !attempt.stalledReason || attempt.stalledReason.startsWith(REAUTH_COMPLETED_PREFIX);
  }

  /** A cancelled turn frees its thread: close its admission and start what was waiting. */
  private finishCancelledInbound(attempt: TurnAttempt): void {
    this.store.settleInboundExecution(attempt.id.slice("inbound-".length));
    const channel = { platform: this.platformForAttempt(attempt), id: attempt.spec.target };
    // A running turn settles its own card. Read now, before a replacement joins the queue.
    const running = this.channelQueues.has(this.queueChannelRef(channel.id, channel.platform));
    this.trackContinuation((async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!running && attempt.promptStarted) await this.renderPersistedAttemptCard(attempt);
      // A session replacement is still in progress here; the router reports when it has finished.
      if (attempt.outcome?.error !== OPERATOR_SESSION_REPLACED_REASON) await this.tryFireParked(channel.id, channel.platform);
    })().catch(err => this.logger.warn({ err, attemptId: attempt.id }, "cancelled turn follow-up failed")));
  }

  /** A batch turn has no inbound row, so a newer message cancels it here, and only while it waits for a person. */
  private cancelWaitingBatchTurns(channel: ChannelRef): void {
    for (const attempt of this.store.turnAttempts.list("suspended")) {
      if (attempt.source !== "inbound" && attempt.spec.kind === "parked" && attempt.spec.target === channel.id
        && (attempt.spec.targetPlatform ?? PLATFORM) === channel.platform && !this.attemptFinishesUnaided(attempt)) {
        this.store.turnAttempts.cancel(attempt.id);
      }
    }
  }

  /** A newer message replaces turns waiting for a person, as the interrupt path does, but keeps the waiting batch. */
  private async supersedeWaitingTurns(channel: ChannelRef): Promise<void> {
    for (const row of this.store.listInboundNonterminal(channel.id)) {
      if (row.platform === channel.platform && !row.commandResult) this.store.supersedeInbound(row.messageId);
    }
    this.cancelWaitingBatchTurns(channel);
    await this.tryFireParked(channel.id, channel.platform);
  }

  private queueEpoch(channelRef: string): number {
    this.channelQueueEpochs ??= new Map<string, number>();
    return this.channelQueueEpochs.get(this.queueChannelRef(channelRef)) ?? 0;
  }

  private queueFenceCurrent(fence: ChannelQueueFence | undefined): boolean {
    return !fence || this.queueEpoch(fence.channelId) === fence.epoch;
  }

  private assertQueueFence(fence: ChannelQueueFence | undefined): void {
    if (fence && !this.queueFenceCurrent(fence)) {
      throw new ChannelQueueFencedError(fence.channelId, fence.epoch);
    }
  }

  /** Discord uses its env allowlist; another platform's adapter decides. Unknown fails closed. */
  private userAllowed(platform: string, userId: string): boolean {
    if (platform === PLATFORM) return this.config.DISCORD_ALLOWED_USER_IDS.has(userId);
    return this.adapter.isAllowedUser?.(platform, userId) ?? false;
  }

  /** Session for a bare channel ref on any platform. */
  private recordForChannel(channelRef: string, platform?: string): SessionRecord | null {
    if (channelRef.startsWith("google-chat:")) return this.store.getByChannel("google-chat", channelRef.slice("google-chat:".length));
    return platform ? this.store.getByChannel(platform, channelRef) : this.store.getByChannelRef(channelRef);
  }

  /** A moved Chat home still owns the original runtime's turn FIFO and fences. */
  private queueChannelRef(channelRef: string, platform?: string): string {
    const record = this.recordForChannel(channelRef, platform);
    return record?.platform === "google-chat" ? record.id : channelRef;
  }

  dispatchTargetKey(spec: DispatchSpec): string {
    return this.queueChannelRef(spec.target, this.platformForDispatch(spec));
  }

  private platformForDispatch(spec: DispatchSpec): string {
    return spec.targetPlatform ?? this.platformForChannel(spec.target);
  }

  private dispatchChannel(spec: DispatchSpec, platform = this.platformForDispatch(spec)): ChannelRef {
    const record = this.recordForChannel(spec.target, platform);
    return { platform, id: record?.channelRef ?? spec.target };
  }

  /** Platform that owns a bare channel ref; Discord when no session exists yet. */
  private platformForChannel(channelRef: string): string {
    return this.recordForChannel(channelRef)?.platform ?? PLATFORM;
  }

  private platformForAttempt(attempt: TurnAttempt): string {
    return (attempt.source === "schedule" ? this.store.scheduledOccurrences.get(attempt.id)?.row.platform : undefined)
      ?? this.platformForDispatch(attempt.spec);
  }

  /** Queue ownership and observed idle time used by status and operator recovery. */
  inspectChannelQueue(channelRef: string, nowMs = Date.now(), rows?: QueueDiagnosticRows): ChannelQueueHealth {
    this.channelQueueMeta ??= new Map<string, ChannelQueueMeta>();
    const record = this.recordForChannel(channelRef);
    const queueRef = this.queueChannelRef(channelRef);
    let meta = this.channelQueueMeta.get(queueRef);
    // Execution includes post-prompt wrap-up and bridge-owned restart recovery.
    const bridgeOwned = (rows?.attempts ?? this.store.turnAttempts.list("suspended"))
      .some((attempt) => attempt.state === "suspended" && attempt.remoteRecovery && this.queueChannelRef(attempt.spec.target, attempt.spec.targetPlatform) === queueRef);
    const runtimeBusy = (record ? this.router.isBusy(record.id) : false)
      || (meta?.executing ?? 0) > 0
      || bridgeOwned;
    const durable = rows?.inbound ?? this.store.listInboundNonterminal(channelRef);
    const stalled = rows ? this.stalledQueueAttempts(rows) : this.store.turnAttempts.listStalled(channelRef);
    const newestInbound = durable.at(-1);
    const awaitingReauth = newestInbound && stalled.some(attempt =>
      attempt.id === inboundAttemptId(newestInbound.messageId) && isAwaitingReauth(attempt.stalledReason));
    const unsettled = rows?.unsettled ?? this.store.turnAttempts.listUnsettledCompletions(channelRef);
    // Admission time says nothing about when a runtime became idle.
    if (!meta && durable.length > 0) {
      meta = { epoch: this.queueEpoch(channelRef), queued: 0 };
      this.channelQueueMeta.set(queueRef, meta);
    }
    if (meta) {
      if (runtimeBusy) meta.runtimeIdleSinceMs = undefined;
      else meta.runtimeIdleSinceMs ??= nowMs;
      if (meta.queued === 0 && !runtimeBusy && durable.length === 0 && !this.channelQueues.has(queueRef)) {
        this.channelQueueMeta.delete(queueRef);
        meta = undefined;
      }
    }
    const ageMs = runtimeBusy || meta?.runtimeIdleSinceMs === undefined
      ? 0 : Math.max(0, nowMs - meta.runtimeIdleSinceMs);
    const graceMs = (this.config.CHANNEL_QUEUE_WEDGE_GRACE_SECONDS ?? 30) * 1000;
    const state: ChannelQueueState = runtimeBusy
      ? "runtime_busy"
      : awaitingReauth
        ? "stalled"
        : (meta || durable.length > 0) && ageMs >= graceMs
          ? "wedged"
          : meta || durable.length > 0
            ? "queued"
            // #509: retained defects and completed receipts describe attempts,
            // not a channel queue. With no admitted/running work the channel is
            // idle, even if diagnostic history exists. Defects remain quarantined
            // and visible below; this does not retry or abandon them.
            : "idle";
    return {
      state,
      epoch: meta?.epoch ?? this.queueEpoch(channelRef),
      queued: Math.max(meta?.queued ?? 0, durable.length),
      ageMs,
      runtimeBusy,
      unsettledDispatchCount: unsettled.length,
      unsettledDispatchIds: unsettled.map((a) => a.id),
      stalledDispatchCount: stalled.length,
      stalledDispatchIds: stalled.map((attempt) => attempt.id),
    };
  }

  private stalledQueueAttempts(rows: QueueDiagnosticRows): TurnAttempt[] {
    return rows.attempts.filter(attempt => attempt.state === "suspended" && attempt.stalledUtc !== null)
      .sort((a, b) => a.stalledUtc!.localeCompare(b.stalledUtc!) || a.id.localeCompare(b.id));
  }

  private readQueueDiagnostics(): Map<string, QueueDiagnosticRows> {
    const groups = new Map<string, QueueDiagnosticRows>();
    const group = (ref: string) => {
      let rows = groups.get(ref);
      if (!rows) groups.set(ref, rows = emptyQueueRows());
      return rows;
    };
    const attempts = this.store.turnAttempts.readQueueDiagnostics((id, err) =>
      this.logger.warn({ id, err }, "queue diagnostics: attempt row unreadable"));
    for (const attempt of attempts.nonterminal) group(this.queueChannelRef(attempt.spec.target, attempt.spec.targetPlatform)).attempts.push(attempt);
    for (const attempt of attempts.unsettled) group(this.queueChannelRef(attempt.spec.target, attempt.spec.targetPlatform)).unsettled.push(attempt);
    for (const inbound of this.store.listInboundNonterminal()) group(this.queueChannelRef(inbound.channelRef, inbound.platform)).inbound.push(inbound);
    return groups;
  }

  /** Read durable inputs once per request, then let I/O run between channel batches. */
  async inspectChannelQueues(channelRefs: readonly string[]): Promise<Map<string, {
    queue: ChannelQueueHealth; workProgress: ThreadWorkProgress;
  }>> {
    const rows = this.readQueueDiagnostics();
    const inspections = new Map<string, { queue: ChannelQueueHealth; workProgress: ThreadWorkProgress }>();
    for (let i = 0; i < channelRefs.length; i++) {
      if (i > 0 && i % QUEUE_INSPECTION_BATCH_SIZE === 0) await yieldToEventLoop();
      const ref = channelRefs[i]!;
      const diagnostic = rows.get(this.queueChannelRef(ref)) ?? emptyQueueRows();
      const now = Date.now();
      const queue = this.inspectChannelQueue(ref, now, diagnostic);
      inspections.set(ref, { queue, workProgress: this.inspectThreadWorkProgress(ref, now, queue, diagnostic) });
    }
    return inspections;
  }

  /**
   * The single composed answer to "is work on this thread progressing?" (#530).
   *
   * Router `busy`, watcher ownership, and the SQL attempt phase are all true
   * about different moments. None is promoted over the others: positive
   * progress requires either a live router turn or BOTH current watcher
   * ownership and a durable prompt_started bit. An active pre-prompt row is
   * therefore `assigned_not_started`, never silently presented as running.
   *
   * This is observation only. Unknown/retained work is reported narrowly and
   * cannot disable the thread, change admission, or reclassify an attempt.
   */
  inspectThreadWorkProgress(
    channelRef: string,
    nowMs = Date.now(),
    queue = this.inspectChannelQueue(channelRef, nowMs),
    rows?: QueueDiagnosticRows
  ): ThreadWorkProgress {
    const attempts = rows ? rows.attempts.filter(attempt => attempt.source === "dispatch")
      .sort((a, b) => a.updatedUtc.localeCompare(b.updatedUtc) || a.id.localeCompare(b.id))
      : this.store.turnAttempts.listNonterminalDispatches(channelRef, (id, err) =>
      this.logger.warn({ id, err, channelRef }, "thread progress: attempt row unreadable")
    );
    const watcherOwnedDispatchIds = this.dispatchWatcher?.inFlightIdsForTarget(this.queueChannelRef(channelRef)) ?? [];
    const owned = new Set(watcherOwnedDispatchIds);
    const active = attempts.filter((attempt) => attempt.state === "active");
    const pending = attempts.filter((attempt) => attempt.state === "pending");
    const retained = attempts.filter((attempt) => attempt.state === "suspended");
    const runningDispatchIds = active
      .filter((attempt) => attempt.promptStarted && owned.has(attempt.id))
      .map((attempt) => attempt.id);
    const assignedNotStartedDispatchIds = active
      .filter((attempt) => !attempt.promptStarted)
      .map((attempt) => attempt.id);
    const activeUnobservedDispatchIds = active
      .filter((attempt) => attempt.promptStarted && !owned.has(attempt.id))
      .map((attempt) => attempt.id);
    const queuedDispatchIds = pending.map((attempt) => attempt.id);
    const retainedDispatchIds = retained.map((attempt) => attempt.id);
    const remoteRecovery = attempts.flatMap((attempt) => {
      const binding = attempt.remoteRecovery;
      if (!binding) return [];
      const observed = this.bridgeHub?.slotHealthFor(binding.location)
        .find((health) => health.slot === binding.slot)?.recovery;
      const exact = observed?.submissionId === binding.submissionId
        && observed.acpSessionId === binding.acpSessionId ? observed : undefined;
      return [{
        attemptId: attempt.id,
        owner: "bridge" as const,
        location: binding.location,
        slot: binding.slot,
        submissionId: binding.submissionId,
        observed: exact !== undefined,
        ...(exact ? { phase: exact.phase, retry: exact.retry, remaining: exact.remaining,
          ...(exact.terminalReason ? { terminalReason: exact.terminalReason } : {}) } : {}),
      }];
    });
    const bridgeRecoveryDispatchIds = remoteRecovery
      .filter(bridgeOwnedRetryInProgress)
      .map((recovery) => recovery.attemptId);
    // An observed recovery is executing; successors are queued, not stalled.
    const blockedByDispatchIds = pending.length > 0
      ? retained.filter((attempt) => attempt.promptStarted
          && !bridgeRecoveryDispatchIds.includes(attempt.id)).map((attempt) => attempt.id)
      : [];
    const progressing = queue.runtimeBusy || runningDispatchIds.length > 0
      || bridgeRecoveryDispatchIds.length > 0;
    const state: ThreadWorkProgress["state"] = progressing
      ? "running"
      : assignedNotStartedDispatchIds.length > 0
        ? "assigned_not_started"
        : activeUnobservedDispatchIds.length > 0
          ? "active_unobserved"
          : blockedByDispatchIds.length > 0 || queue.state === "wedged"
            ? "blocked"
            : queuedDispatchIds.length > 0 || queue.state === "queued"
              ? "queued"
              : retainedDispatchIds.length > 0
                ? "retained"
                : "idle";
    const nonprogressing = attempts.filter((attempt) =>
      !runningDispatchIds.includes(attempt.id)
      && !bridgeRecoveryDispatchIds.includes(attempt.id)
    );
    const attemptAgeMs = nonprogressing.reduce((oldest, attempt) => {
      const updatedMs = Date.parse(attempt.updatedUtc);
      return Number.isFinite(updatedMs)
        ? Math.max(oldest, Math.max(0, nowMs - updatedMs))
        : oldest;
    }, 0);
    const queueAgeMs = !progressing && queue.state !== "idle" ? queue.ageMs : 0;
    return {
      state,
      progressing,
      runtimeBusy: queue.runtimeBusy,
      runningDispatchIds,
      assignedNotStartedDispatchIds,
      activeUnobservedDispatchIds,
      queuedDispatchIds,
      retainedDispatchIds,
      watcherOwnedDispatchIds,
      blockedByDispatchIds,
      remoteRecovery,
      ageMs: Math.max(attemptAgeMs, queueAgeMs),
    };
  }

  /** Publish the retained cause with current actions, or settle Cancel-only work. */
  async observeRetainedDispatch(spec: DispatchSpec, err?: DispatchSuspendedError): Promise<void> {
    const reason = err?.reason
      ?? this.store.turnAttempts.get(spec.id)?.stalledReason
      ?? RETAINED_WITHOUT_REASON;
    this.store.turnAttempts.markStalled(spec.id, reason);
    const stalled = this.store.turnAttempts.get(spec.id);
    if (stalled?.state !== "suspended" || !stalled.stalledUtc) return;
    await this.renderPersistedAttemptCard(stalled);
    // An ingest caller's refs can name an endpoint rather than a chat channel.
    const requester = [spec.returnTo, spec.originThreadRef].find(ref =>
      ref && (this.recordForChannel(ref) || isDiscordSnowflake(ref))) ?? spec.target;
    await this.notifyParkedTurn(stalled, requester,
      `⚠️ Dispatch \`${spec.id}\` to <#${spec.target}> is parked: ${reason}.`
    );
    this.logger.warn(
      { id: spec.id, target: spec.target, requester, reason },
      "dispatch: retained attempt quarantined as stalled"
    );
  }

  /** Detach the abandoned tail immediately. Old promises remain tracked by
   * #174's turn/continuation sets, but can no longer mutate this generation. */
  private advanceChannelQueueEpoch(channelRef: string): number {
    channelRef = this.queueChannelRef(channelRef);
    this.channelQueueEpochs ??= new Map<string, number>();
    this.channelQueueMeta ??= new Map<string, ChannelQueueMeta>();
    const next = this.queueEpoch(channelRef) + 1;
    this.channelQueueEpochs.set(channelRef, next);
    this.channelQueues.delete(channelRef);
    this.channelQueueMeta.delete(channelRef);
    this.channelGenerations.set(
      channelRef,
      (this.channelGenerations.get(channelRef) ?? 0) + 1
    );
    return next;
  }

  isRestartPending(): boolean {
    return this.restartPending;
  }

  private sentinelPoller: ReturnType<typeof setInterval> | null = null;

  /** Stop the sentinel file watcher (call on shutdown). */
  stopSentinelWatcher(): void {
    if (this.queueSweepTimer) {
      clearInterval(this.queueSweepTimer);
      this.queueSweepTimer = null;
    }
    if (this.sentinelPoller) {
      clearInterval(this.sentinelPoller);
      this.sentinelPoller = null;
    }
  }

  private sentinelPath(): string {
    return restartSentinelPath(this.config.DATA_DIR);
  }

  private queueSweepTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * Every channel worth inspecting for a wedge (#423).
   *
   * Three sources, and the two durable ones are what matter. `channelQueueMeta`
   * is in-memory, so it only knows about channels this process has queued for
   * since boot. The affected threads were blocked for 7 and 13 HOURS across
   * restarts, and were invisible to the hot set by then.
   *
   * The durable sources are the queued message itself
   * (`listInboundNonterminal`, which is the "card stuck at Working…" row) and
   * any non-terminal attempt's target. Both come from SQL and survive a
   * restart. An early version of this used only the hot set and the attempts,
   * and found nothing at all for a thread whose only trace was a pending
   * admission — which is the commonest shape of this bug.
   */
  private wedgeSweepCandidates(diagnostics: Map<string, QueueDiagnosticRows>): string[] {
    const refs = new Set<string>(this.channelQueueMeta?.keys() ?? []);
    for (const [ref, rows] of diagnostics) {
      if (rows.inbound.length || rows.attempts.some(attempt => attempt.state === "pending" || attempt.state === "suspended")) {
        refs.add(ref);
      }
    }
    return [...refs];
  }

  /** Report idle queued work; elapsed time never transfers or cancels ownership. */
  async sweepWedgedQueues(): Promise<string[]> {
    const detected: string[] = [];
    const diagnostics = this.readQueueDiagnostics();
    const candidates = this.wedgeSweepCandidates(diagnostics);
    for (let i = 0; i < candidates.length; i++) {
      if (i > 0 && i % QUEUE_INSPECTION_BATCH_SIZE === 0) await yieldToEventLoop();
      const channelRef = candidates[i]!;
      const rows = diagnostics.get(channelRef) ?? emptyQueueRows();
      let health: ChannelQueueHealth;
      try {
        health = this.inspectChannelQueue(channelRef, Date.now(), rows);
      } catch (err) {
        // One unreadable channel must never stop the sweep: the whole point is
        // that nobody is watching, so a throw here restores the silence.
        this.logger.warn({ err, channelRef }, "queue sweep: inspection failed");
        continue;
      }
      if (health.state !== "wedged") continue;
      detected.push(channelRef);
      this.logger.warn(
        { channelRef, queued: health.queued, ageMs: health.ageMs, epoch: health.epoch,
          stalledAttempts: this.stalledQueueAttempts(rows)
            .map(attempt => ({ id: attempt.id, reason: attempt.stalledReason })),
          unsettledDispatchIds: health.unsettledDispatchIds },
        "queue sweep: queued work has no observed active owner; operator inspection needed"
      );
    }
    return detected;
  }

  private watchQueueWedges(): void {
    // Optional-chained deliberately: `install()` runs in harnesses that build
    // an Orchestrator without a config, and an eager dereference here threw
    // during install rather than at the first sweep — turning a background
    // timer into a startup crash.
    const seconds = this.config?.CHANNEL_QUEUE_SWEEP_SECONDS ?? 60;
    if (seconds <= 0) return;
    this.queueSweepTimer = setInterval(() => {
      void this.sweepWedgedQueues().catch((err) =>
        this.logger.error({ err }, "queue sweep failed")
      );
    }, seconds * 1000);
    this.queueSweepTimer.unref?.();
  }

  private watchSentinel(): void {
    const checkSentinel = () => {
      if (this.restartPending) return;
      if (!fs.existsSync(this.sentinelPath())) return;
      this.logger.info("restart sentinel detected");
      void this.handleRestartSentinel();
    };

    // Poll every 2s — more reliable than fs.watch on Linux
    this.sentinelPoller = setInterval(checkSentinel, 2000);
    // Also check immediately in case sentinel was written before startup
    checkSentinel();

    // Clear out any stale staged attachments from prior runs (TTL backstop).
    void sweepStagedAttachments();
    void sweepExpiredSecrets(this.config.DATA_DIR);
  }

  private async handleRestartSentinel(): Promise<void> {
    this.restartPending = true;
    this.stopIntake();
    this.scheduledManager?.stop();
    this.logger.info(
      { activeTurns: this.activeTurns, inboundWork: this.inboundWork.size },
      "restart pending; signaling managed process"
    );
    try {
      await fsp.unlink(this.sentinelPath());
    } catch {
      // Ignore if already gone.
    }
    await this.restartProcess();
  }

  // --- message turn ---

  private async reportDefaultAgentRefusal(msg: IncomingMessage, error: unknown): Promise<never> {
    if (!(error instanceof DefaultAgentUnavailableError)) throw error;
    await this.adapter.sendMessage(msg.channel, `❌ Cannot start this session: ${error.message}`).catch((noticeError) => {
      this.logger.error({ err: noticeError, refusal: error.message }, "failed to send default-agent refusal");
    });
    throw error;
  }

  /** A refused input cannot supersede the thread's executing turn. */
  private async refuseDisabledGrokInput(msg: IncomingMessage): Promise<boolean> {
    if (this.config.GROK_ENABLED !== false) return false;
    const record = this.store.getByChannel(msg.channel.platform, msg.channel.id)
      ?? this.router.previewSessionRecord({ platform: msg.channel.platform, channelRef: msg.channel.id,
        ...(msg.channel.parentId ? { parentRef: msg.channel.parentId } : {}), cwd: msg.cwd ?? this.config.REPOS_ROOT });
    const described = this.router.describeConfig(record);
    if (!isGrokDisabled(described.agent.value, this.config.GROK_ENABLED)) return false;
    if (!msg.messageId) {
      await this.adapter.sendMessage(msg.channel, GROK_DISABLED_MESSAGE);
      return true;
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(msg.messageId)) throw new Error(`invalid ${msg.channel.platform} message id`);
    const now = new Date().toISOString();
    if (!this.store.get(record.id)) this.store.upsert(record);
    // Admission must not cancel earlier inbound work for a refused prompt.
    const admitted = this.store.admitInbound({ messageId: msg.messageId, platform: msg.channel.platform,
      channelRef: msg.channel.id, parentRef: msg.channel.parentId ?? null, sessionRecordId: record.id,
      authorId: msg.authorId, authorName: msg.authorName ?? null, text: msg.text, attachments: msg.attachments ?? [],
      preemptive: false, deliveryChannel: msg.deliveryChannel, createdUtc: now });
    msg.onAdmitted?.();
    if (!admitted) return true;
    const epoch = this.queueEpoch(this.queueChannelRef(msg.channel.id, msg.channel.platform));
    if (!this.store.claimInbound(msg.messageId, epoch, now)) return true;
    const { lastContextUsage: _usage, ...config } = this.store.readConfig(record);
    const identity = executionIdentity({ agent: described.agent.value, location: described.location.value,
      model: described.model.value, effort: described.effort.value, cwd: described.cwd.value, config });
    this.store.turnAttempts.registerOwner(this.attemptBoot);
    const attempt = this.store.turnAttempts.claim({ id: inboundAttemptId(msg.messageId), target: msg.channel.id,
      targetPlatform: msg.channel.platform, prompt: msg.text, session: "live", kind: "parked", createdUtc: now },
      identity, this.attemptBoot, "inbound");
    if (!this.store.turnAttempts.complete(attempt, { id: attempt.id, target: msg.channel.id,
      status: "failed", error: GROK_DISABLED_MESSAGE, output: "", finishedUtc: now })) return true;
    await this.sendTerminalAttemptDelivery(attempt.id, msg.channel, { kind: "message", text: GROK_DISABLED_MESSAGE });
    this.store.turnAttempts.markDeliveryDone(attempt.id);
    this.store.completeInbound(msg.messageId, epoch, new Date().toISOString());
    return true;
  }

  private readonly userAdmissionTails = new Map<string, Promise<void>>();

  messagesWhileBusy(channel: ChannelRef): "interrupt" | "queue" | "inbox" {
    const record = this.store.getByChannel(channel.platform, channel.id);
    const mode = record && this.store.readConfig(record).messagesWhileBusy;
    return mode ?? defaultMessagesWhileBusy(this.config.SEAM_MIDTURN_REPLY_MODE);
  }

  setMessagesWhileBusy(channel: ChannelRef, mode: "interrupt" | "queue"): void {
    const record = this.router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id,
      ...(channel.parentId ? { parentRef: channel.parentId } : {}), cwd: this.config.REPOS_ROOT });
    const cfg = this.store.readConfig(record);
    record.configJson = this.store.writeConfig({ ...cfg, messagesWhileBusy: mode });
    record.updatedUtc = new Date().toISOString();
    this.store.upsert(record);
  }

  /** Commands wait for admission, not for the agent's eventual completion. */
  async submitUserMessage(msg: IncomingMessage, batch?: Pick<ParkedPrompt, "id" | "revision">): Promise<void> {
    let admit!: () => void;
    let refuse!: (cause: unknown) => void;
    const admitted = new Promise<void>((resolve, reject) => { admit = resolve; refuse = reject; });
    void this.handleIncomingMessage({ ...msg, onAdmitted: () => { msg.onAdmitted?.(); admit(); } }, undefined, batch)
      .then(admit, refuse);
    await admitted;
  }

  private async handleIncomingMessage(msg: IncomingMessage, recovered?: InboundAdmission, batch?: Pick<ParkedPrompt, "id" | "revision">): Promise<void> {
    if (!msg.messageId) return this.handleAdmittedUserMessage(msg);
    const key = this.queueChannelRef(msg.channel.id, msg.channel.platform);
    const previous = this.userAdmissionTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => gate);
    this.userAdmissionTails.set(key, tail);
    await previous;
    try {
      if (!recovered && this.store.getInbound(msg.messageId)) { msg.onAdmitted?.(); return; }
      if (/^\d+$/.test(msg.messageId) && this.store.hasNewerInboundMessage(msg.channel.platform, msg.channel.id, msg.messageId)) {
        msg = { ...msg, preemptive: false };
      }
      const interrupt = msg.userMessageAction === "interrupt";
      await this.handleAdmittedUserMessage({ ...msg, onAdmitted: () => {
        msg.onAdmitted?.();
        // The durable response can be acknowledged before the replacement is placed.
        if (!interrupt) release();
      } }, recovered, interrupt ? release : undefined, batch);
    } finally {
      release();
      if (this.userAdmissionTails.get(key) === tail) this.userAdmissionTails.delete(key);
    }
  }

  private async handleAdmittedUserMessage(msg: IncomingMessage, recovered?: InboundAdmission,
    releaseInterruptAdmission?: () => void, batch?: Pick<ParkedPrompt, "id" | "revision">): Promise<void> {
    // Refuse before interrupt/queue admission can change existing work.
    if (!msg.userMessageAction && await this.tryConsumeConfigEditorRiderUpload(msg)) return;
    if (!recovered) {
      try {
        if (await this.refuseDisabledGrokInput(msg)) return;
      } catch (error) {
        return this.reportDefaultAgentRefusal(msg, error);
      }
    }
    const channelId = msg.channel.id;
    const preemptive = msg.preemptive !== false;
    let admissionId = recovered?.messageId;
    let record = recovered ? this.store.get(recovered.sessionRecordId) ?? undefined : undefined;
    if (recovered) msg.onAdmitted?.();
    if (msg.userMessageAction === "interrupt" && !recovered) {
      record = this.router.ensureSessionRecord({ platform: msg.channel.platform, channelRef: channelId,
        ...(msg.channel.parentId ? { parentRef: msg.channel.parentId } : {}), cwd: msg.cwd ?? this.config.REPOS_ROOT });
      const accepted = this.store.admitUserInterrupt({ messageId: msg.messageId!, platform: msg.channel.platform,
        channelRef: channelId, parentRef: msg.channel.parentId, sessionRecordId: record.id,
        authorId: msg.authorId, authorName: msg.authorName, text: msg.text,
        attachments: msg.attachments, deliveryChannel: msg.deliveryChannel, createdUtc: new Date().toISOString() }, batch);
      if (batch && !accepted) throw new Error("This batch changed or is no longer waiting. No running turn was interrupted.");
      msg.onAdmitted?.();
      if (!accepted) return;
      admissionId = msg.messageId;
      if (accepted.parked) {
        await this.editParkedNotice(accepted.parked, "🚫 Cancelled — an explicit interrupt is replacing this batch.");
        await this.cleanupParkedAttachments(accepted.parked).catch((err) =>
          this.logger.warn({ err, batch: accepted.parked!.id }, "interrupted batch file cleanup failed"));
      }
    }

    const parkedPrompt = this.store.getParkedByChannel(msg.channel.platform, channelId);
    const waiting = this.isChannelBusy(msg.channel) || !!parkedPrompt;
    const busyMode = !msg.userMessageAction && waiting ? this.messagesWhileBusy(msg.channel)
      : this.config.SEAM_MIDTURN_REPLY_MODE === "inbox" ? "inbox" : "interrupt";
    if (msg.userMessageAction === "queue" || (msg.userMessageAction !== "interrupt" &&
        // A turn waiting for a person is not something to queue behind.
        ((busyMode === "queue" && waiting && (!!parkedPrompt || this.hasWorkInProgress(msg.channel))) ||
          (!recovered && !preemptive && parkedPrompt && msg.messageId && /^\d+$/.test(msg.messageId) &&
            this.store.hasNewerInboundMessage(msg.channel.platform, channelId, msg.messageId))))) {
      await this.appendQueuedUserMessage(msg);
      // The running turn may be waiting for this very answer. Close its question so the turn can end.
      const asking = !msg.userMessageAction && preemptive && this.store.getByChannel(msg.channel.platform, channelId);
      if (asking) await this.elicitations.cancelForSession(asking.id, "superseded", "Answered in a new message, which runs next.");
      // Behind a turn that waits for a person the batch would never run.
      if (!msg.userMessageAction && preemptive && busyMode === "queue" && !this.hasWorkInProgress(msg.channel)) {
        await this.supersedeWaitingTurns(msg.channel);
      }
      return;
    }

    // Supersede the live ACP's request before admission; isolated permissions
    // keep their own owner. A typed answer is a new turn, not a form reply.
    let supersededElicitation = 0;
    if ((msg.raw || msg.messageId) && preemptive) {
      const existing = this.store.getByChannel(msg.channel.platform, channelId);
      if (existing) {
        supersededElicitation = await this.elicitations.cancelForSession(
          existing.id,
          "superseded",
          "A newer user message superseded this request."
        );
        supersededElicitation += await this.actionCards.cancelForSession(existing, "A newer user message superseded this request.");
      }
    }

    // Inbox mode routes replies before generation changes or aborts; the agent
    // reads them cooperatively. Abort mode continues through the interrupt path.
    if (
      busyMode === "inbox" && msg.userMessageAction !== "interrupt" &&
      preemptive &&
      this.channelQueues.has(this.queueChannelRef(channelId, msg.channel.platform)) &&
      supersededElicitation === 0
    ) {
      await this.routeMidTurnReplyToInbox(msg);
      return;
    }

    // A reconnect cannot repair an unavailable default. Refuse before parking.
    if (msg.messageId && this.config.defaultAgentDisabledReason && this.wouldParkForOfflineBridge(msg)
      && !this.store.getByChannel(msg.channel.platform, channelId)) {
      try {
        this.router.previewSessionRecord({ platform: msg.channel.platform, channelRef: channelId,
          ...(msg.channel.parentId ? { parentRef: msg.channel.parentId } : {}), cwd: msg.cwd ?? this.config.REPOS_ROOT });
      } catch (error) {
        return this.reportDefaultAgentRefusal(msg, error);
      }
    }

    // Clear superseded parked work before abort so turn-end cannot fire it.
    // Offline-bridge parking replaces the row instead.
    if ((msg.raw || msg.messageId) && preemptive && msg.userMessageAction !== "interrupt" && !this.wouldParkForOfflineBridge(msg)) {
      this.lastUserMessageAt.set(channelId, Date.now());
      this.store.cancelUnstartedUserBatches(msg.channel.platform, channelId);
      await this.clearParkedForChannel(
        channelId,
        "🚫 Cancelled — a newer message is running instead.", msg.channel.platform
      );
    }

    // Make a real Discord prompt durable BEFORE it waits on an in-memory tail.
    // Synthetic turns intentionally have no messageId and keep using their
    // existing durable owner (dispatch/wake/schedule/parked).
    if (!admissionId && msg.messageId) {
      // Also a file name (inbound-<id>.json); adapters emit a safe encoding.
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(msg.messageId)) {
        throw new Error(`invalid ${msg.channel.platform} message id`);
      }
      try {
        record = this.router.ensureSessionRecord({
          platform: msg.channel.platform,
          channelRef: channelId,
          ...(msg.channel.parentId ? { parentRef: msg.channel.parentId } : {}),
          cwd: msg.cwd ?? this.config.REPOS_ROOT,
        });
      } catch (error) {
        return this.reportDefaultAgentRefusal(msg, error);
      }
      const admitted = this.store.admitInbound({
        messageId: msg.messageId,
        platform: msg.channel.platform,
        channelRef: channelId,
        parentRef: msg.channel.parentId ?? null,
        sessionRecordId: record.id,
        authorId: msg.authorId,
        authorName: msg.authorName ?? null,
        text: msg.text,
        attachments: msg.attachments ?? [],
        preemptive,
        deliveryChannel: msg.deliveryChannel,
        createdUtc: new Date().toISOString(),
      });
      msg.onAdmitted?.();
      if (!admitted) {
        this.logger.info(
          { channelId, messageId: msg.messageId },
          "duplicate inbound message ignored"
        );
        return;
      }
      admissionId = msg.messageId;
    }

    if (!recovered && admissionId && preemptive) this.cancelWaitingBatchTurns(msg.channel);

    // Same-session continuations observe this generation to detect interrupts.
    const queueRef = this.queueChannelRef(channelId, msg.channel.platform);
    if (preemptive) this.channelGenerations.set(queueRef, (this.channelGenerations.get(queueRef) ?? 0) + 1);

    let interruptedDispatchFence: DispatchTargetFence | undefined;
    const resumeQueuedDispatches = async (): Promise<void> => {
      const fence = interruptedDispatchFence;
      if (!fence || !this.dispatchWatcher) return;
      interruptedDispatchFence = undefined;
      try {
        await this.dispatchWatcher.recoverTarget(fence);
      } catch (err) {
        this.logger.warn({ err, channelId }, "queued dispatch recovery after user interrupt failed");
      } finally {
        this.dispatchWatcher.releaseTargetFence(fence);
        void this.dispatchWatcher.tick().catch((err) =>
          this.logger.warn({ err, channelId }, "queued dispatch tick after user interrupt failed")
        );
      }
    };

    if (preemptive && this.channelQueues.has(this.queueChannelRef(channelId, msg.channel.platform))) {
      const channel = msg.channel;
      record ??= this.router.ensureSessionRecord({
        platform: channel.platform,
        channelRef: channel.id,
        ...(channel.parentId ? { parentRef: channel.parentId } : {}),
        cwd: msg.cwd ?? this.config.REPOS_ROOT,
      });
      // Queue links include finalization and delivery after the prompt ends.
      // Only cancel an active prompt; queue new messages behind its post-turn tail.
      const promptInFlight = this.router.isBusy(record.id);
      if (!promptInFlight) {
        this.logger.info(
          { channelId, sessionId: record.id },
          "new message arrived during the post-turn tail; queueing instead of aborting"
        );
      } else {
        this.logger.info({ channelId, sessionId: record.id }, "new message arrived while turn active; aborting running turn");
        interruptedDispatchFence = this.dispatchWatcher?.fenceTarget(this.queueChannelRef(channelId, msg.channel.platform));
        try {
          // Clear the superseded turn's marker before abort so a crash cannot replay it.
          await this.clearTurnMarkersForChannel(channelId, "cancelled", {
            cancelLiveOnly: true, platform: msg.channel.platform,
          });
          // Escalate to a force-kill if the turn ignores the graceful cancel, so
          // a hung turn can't block the new message behind it forever.
          await this.router.abortTurn(record.id, { force: true });
        } catch (err) {
          await resumeQueuedDispatches();
          throw err;
        }
      }
    }

    if (msg.userMessageAction === "interrupt" && admissionId) this.store.markInboundInterruptApplied(admissionId);

    // Park offline bridges after interruption, before runtime acquisition.
    // Recover fenced dispatches on exit so interrupted work is not stranded.
    let parked = false;
    try {
      parked = await this.tryParkForOfflineBridge(msg, admissionId);
    } catch (err) {
      await resumeQueuedDispatches();
      throw err;
    }
    if (parked) {
      releaseInterruptAdmission?.();
      await resumeQueuedDispatches();
      return;
    }

    const turn = this.queueOnChannel(this.queueChannelRef(channelId, msg.channel.platform), async (fence) => {
      if (this.restartCutoff) return;
      if (
        admissionId &&
        !this.store.claimInbound(admissionId, fence.epoch, new Date().toISOString())
      ) {
        return;
      }
      try {
        await this.handleIncomingMessageInner(msg, fence);
      } catch (err) {
        if (err instanceof DispatchSuspendedError &&
          (err.suspension === "shutdown" || err.suspension === "superseded")) {
          this.logger.info({ err, channelId, suspension: err.suspension, reason: err.reason },
            "inbound turn suspended");
        } else if (!(err instanceof ChannelQueueFencedError)) {
          this.logger.error({ err, channelId }, "error in handleIncomingMessageInner");
        }
      } finally {
        if (admissionId && this.queueFenceCurrent(fence) && this.inboundExecutionTerminal(admissionId)) {
          this.store.completeInbound(admissionId, fence.epoch, new Date().toISOString());
        }
      }
    });
    releaseInterruptAdmission?.();
    await resumeQueuedDispatches();
    await turn;
  }

  /**
   * Serialize channel turns: runtime.onEvent replaces a single handler, so
   * concurrent user and programmatic turns would steal each other's stream.
   * Programmatic work waits; user interruptions retain priority.
   *
   * Callers/watchers stop programmatic intake during shutdown; Discord ingress
   * closes admission before store access and tracks admitted handlers.
   */
  private queueOnChannel<T>(
    channelId: string,
    task: (fence: ChannelQueueFence) => Promise<T>,
    recovery?: { lastActivityAt: () => number; onWatchdog: (error: TurnWatchdogTimeoutError) => Promise<void> },
    prepare?: (fence: ChannelQueueFence) => Promise<void>,
    inboundMessageId?: string,
  ): Promise<T> {
    channelId = this.queueChannelRef(channelId);
    this.channelQueueMeta ??= new Map<string, ChannelQueueMeta>();
    const epoch = this.queueEpoch(channelId);
    const existingMeta = this.channelQueueMeta.get(channelId);
    if (inboundMessageId && existingMeta?.epoch === epoch && existingMeta.inboundMessageIds?.has(inboundMessageId)) return Promise.resolve(undefined as T);
    const existing =
      !existingMeta || existingMeta.epoch === epoch
        ? this.channelQueues.get(channelId) ?? Promise.resolve()
        : Promise.resolve();
    const meta: ChannelQueueMeta =
      existingMeta?.epoch === epoch
        ? existingMeta
        : { epoch, queued: 0 };
    meta.queued++;
    this.channelQueueMeta.set(channelId, meta);
    if (inboundMessageId) {
      meta.inboundMessageIds ??= new Set();
      meta.inboundMessageIds.add(inboundMessageId);
    }
    let releaseLink!: () => void;
    const released = new Promise<void>((resolve) => { releaseLink = resolve; });
    const fence: ChannelQueueFence = { channelId, epoch, release: () => releaseLink() };
    const result = existing.then(async () => {
      this.assertQueueFence(fence);
      meta.runtimeIdleSinceMs = undefined;
      // Tracked by the bounded shutdown barrier.
      const endTurn = this.beginTurn();
      meta.executing = (meta.executing ?? 0) + 1;
      let work!: Promise<T>;
      try {
        await prepare?.(fence);
        work = Promise.resolve().then(() => task(fence));
        const timeoutMs = turnWatchdogTimeoutMs(
          this.config.TURN_TIMEOUT_SECONDS ?? 900
        );
        let startedAt = Date.now();
        const sessionId = this.recordForChannel(channelId)?.id ?? makeSessionId(this.platformForChannel(channelId), channelId);
        const value = await settleWithTurnWatchdog(() => work, {
          timeoutMs,
          label: `channel turn ${channelId}`,
          // Same last-output mark as the prompt deadline. Before a runtime
          // exists, the clock is this task's start so a hung boot still ends.
          lastActivityAt: () => {
            if (recovery) return recovery.lastActivityAt();
            // An offline host is a reconnect wait, not a silent provider.
            for (const phase of this.dispatchAcquisitions) {
              const attempt = this.store.turnAttempts.get(phase.dispatchId);
              if (attempt && this.queueChannelRef(attempt.spec.target, attempt.spec.targetPlatform) === channelId
                && this.bridgeHub && !this.bridgeHub.isBridgeReady(
                  parseExecutionIdentity(attempt.identity)?.location ?? attempt.spec.location ?? LOCAL_LOCATION)) {
                return startedAt = Date.now();
              }
            }
            const at = this.router.getRuntime(sessionId)?.lastActivityAtMs;
            return typeof at === "number" && Number.isFinite(at) ? Math.max(startedAt, at) : startedAt;
          },
        });
        this.assertQueueFence(fence);
        return value;
      } catch (err) {
        if (err instanceof TurnWatchdogTimeoutError) {
          if (recovery) {
            try { await recovery.onWatchdog(err); }
            catch (noticeError) {
              this.logger.error({ err: noticeError, channelId }, "adopted turn recovery notice failed");
            }
            // An unknown outcome still owns the FIFO until a result or user action.
            const value = await work;
            this.assertQueueFence(fence);
            return value;
          } else {
            this.logger.error(
              { err, channelId, timeoutMs: err.timeoutMs },
              "channel turn watchdog expired"
            );
            if (this.queueFenceCurrent(fence)) this.abortWatchdogTurn(channelId);
          }
        }
        throw err;
      } finally {
        // Every handler in this epoch shares this object, even after FIFO release.
        meta.executing = (meta.executing ?? 1) - 1;
        meta.queued--;
        if (meta.executing === 0) meta.runtimeIdleSinceMs = Date.now();
        if (this.channelQueueMeta.get(channelId) === meta && meta.queued === 0 &&
            !this.channelQueues.has(channelId)) {
          this.channelQueueMeta.delete(channelId);
        }
        endTurn();
        if (inboundMessageId) meta.inboundMessageIds?.delete(inboundMessageId);
        // FIFO may release before finalization completes its inbound receipt.
        if (!this.channelQueues.has(channelId)) this.trackContinuation(this.tryFireParked(channelId));
      }
    });
    // Keep the stored link nonrejecting so later tasks run without unhandled
    // rejections; return this task's actual outcome to the caller.
    const link: Promise<void> = Promise.race([
      result.then(
        () => undefined,
        () => undefined
      ),
      released,
    ]);
    this.channelQueues.set(channelId, link);
    this.releaseChannelQueue(channelId, link);
    return result;
  }

  private inboundMessage(row: InboundAdmission): IncomingMessage {
    return {
      messageId: row.messageId,
      channel: {
        platform: row.platform,
        id: row.channelRef,
        ...(row.parentRef ? { parentId: row.parentRef } : {}),
      },
      authorId: row.authorId,
      ...(row.authorName ? { authorName: row.authorName } : {}),
      authorIsBot: false,
      text: row.text,
      ...(row.userMessageAction ? { userMessageAction: row.userMessageAction } : {}),
      ...(row.deliveryChannel ? { deliveryChannel: row.deliveryChannel } : {}),
      ...(!row.preemptive ? { preemptive: false } : {}),
      ...(row.attachments.length > 0 ? { attachments: row.attachments } : {}),
    };
  }

  private inboundExecutionTerminal(messageId: string): boolean {
    const a = this.store.turnAttempts.get(inboundAttemptId(messageId));
    return a?.state === "completed" || a?.state === "cancelled";
  }

  /** Render the durable winner with this attempt's saved observations. */
  private async renderPersistedAttemptCard(attempt: TurnAttempt): Promise<void> {
    const latest = this.store.turnAttempts.get(attempt.id);
    if (!latest?.statusCard) return;
    const projection = projectAttemptCard(latest, latest);
    if (!projection) return;
    try {
      const panel = this.attemptStatusPanels.get(latest.id) ?? this.attemptStatusPanel(latest);
      if (!panel) return;
      await panel.finalize(projection.state, projection.action,
        latest.outcome?.finishedUtc ? Date.parse(latest.outcome.finishedUtc) : Date.now());
    } catch (err) {
      this.logger.warn({ err, attempt: latest.id },
        "durable status-card render failed");
    }
  }

  private attemptTurnStatus(attempt: TurnAttempt): TurnStatus {
    const record = this.recordForChannel(attempt.spec.target, this.platformForAttempt(attempt));
    const described = record ? this.router.describeConfig(record) : undefined;
    const identity = parseExecutionIdentity(attempt.identity);
    const agentId = identity?.agent ?? described?.agent.value ?? record?.agentId ?? "";
    const profile = this.router.getProfile(agentId, identity?.location ?? described?.location.value);
    const saved = attempt.statusCardState?.status;
    const status = saved ? TurnStatus.restore(saved) : new TurnStatus({
      model: identity?.model ?? described?.model.value ?? attempt.spec.model ?? "",
      repoDisplay: this.repoDisplay(identity?.cwd ?? described?.cwd.value ?? record?.repoPath ?? ""),
      effort: identity?.effort ?? described?.effort?.value ?? undefined,
      ...(attempt.source === "dispatch" ? { titlePrefix: this.dispatchPanelTitle(attempt.spec.kind, !!attempt.spec.chainId) } : {}),
    });
    if (!saved) {
      status.startedUtc = Date.parse(attempt.remoteRecovery?.delegatedUtc ?? attempt.spec.createdUtc);
      const usage = record && this.store.readConfig(record).lastContextUsage;
      if (usage) {
        status.contextUsedHighWater = usage.used;
        status.contextWindowSize = usage.size;
        status.context = formatContextUsage(usage.used, usage.size);
      }
    }
    const visuals = this.plugins.statusCards.decorate({ state: status.state, agentId,
      provider: profile?.provider, profileBrand: profile?.brand, model: status.model, resolvedModel: status.resolvedModel,
      style: saved?.input.style ?? (described ? statusCardStyleForRender(described) : "full"), gifOn: false });
    status.style = visuals.style ?? "full";
    status.brandIconURL = visuals.icon;
    status.authorName = saved?.input.authorName ?? profile?.displayName ?? agentId;
    return status;
  }

  private attemptStatusPanel(attempt: TurnAttempt): DispatchStatusPanel<MessageRef> | undefined {
    if (!attempt.statusCard) return undefined;
    // The attempt's root owns the platform, not its native card destination.
    const ref: MessageRef = { channel: { platform: this.platformForAttempt(attempt),
      id: attempt.statusCard.channelId }, id: attempt.statusCard.messageId };
    const status = this.attemptTurnStatus(attempt);
    status.setState("Working");
    status.setAction("Reconnected to session");
    const panel = new DispatchStatusPanel(this.renderer, status, {
      post: async () => ref,
      edit: async (ref, rendered) => {
        const latest = this.store.turnAttempts.get(attempt.id);
        if (!latest || latest.generation !== attempt.generation) return false;
        if (this.adapter.editPanel) await this.adapter.editPanel(ref, rendered);
        else await this.adapter.editMessage(ref, serializePanelText(rendered));
        return true;
      },
    }, { debounceMs: STATUS_EDIT_DEBOUNCE_MS, heartbeatMs: STATUS_HEARTBEAT_MS,
      observe: status => {
        if (!terminalCardState(status.state)) this.store.turnAttempts.saveStatusCardState(attempt, status.snapshot());
        const latest = this.store.turnAttempts.get(attempt.id);
        if ((latest?.state === "completed" && latest.deliveryDone) || latest?.state === "cancelled") {
          const projection = projectAttemptCard(latest, attempt);
          if (projection) { status.setState(projection.state); status.setAction(projection.action); }
        }
      },
      onEdited: snapshot => {
        if (terminalCardState(snapshot.input.state)) this.store.turnAttempts.saveStatusCardState(attempt, snapshot);
      },
      onError: err => this.logger.warn({ err, attempt: attempt.id }, "adopted recovery status update failed") });
    void panel.start(ref).catch(err => this.logger.warn({ err, attempt: attempt.id }, "adopted recovery status bind failed"));
    const finalize = panel.finalize.bind(panel);
    panel.finalize = async (state, action, finishedAt) => {
      try { await finalize(state, action, finishedAt); }
      finally {
        const gifMessageId = this.store.turnAttempts.get(attempt.id)?.statusCardState?.gifMessageId;
        if (gifMessageId && isSimpleCardGifTerminal(state)) {
          await deleteSimpleCardGifMessage({ ref: { channel: ref.channel, id: gifMessageId },
            deleteMessage: this.adapter.deleteMessage ? ref => this.adapter.deleteMessage!(ref) : undefined });
        }
      }
    };
    return panel;
  }

  /** Enqueue an already-durable row without passing back through duplicate
   * admission. Used at boot and by localized recovery. */
  private startRecoveredInbound(row: InboundAdmission, operatorResume = false,
    queueFence?: ChannelQueueFence): Promise<void> {
    const msg = this.inboundMessage(row);
    if (row.userMessageAction === "interrupt" && !row.interruptApplied && !queueFence) {
      return this.handleIncomingMessage(msg, row);
    }
    const run = async (fence: ChannelQueueFence) => {
      if (this.restartCutoff) return;
      if (!this.store.claimInbound(row.messageId, fence.epoch, new Date().toISOString())) return;
      try {
        const current = this.store.get(row.sessionRecordId);
        if (!operatorResume && row.expectedAcpSessionId &&
            (!current || current.acpSessionId !== row.expectedAcpSessionId)) {
          this.logger.info(
            { sessionId: row.sessionRecordId, messageId: row.messageId },
            "async answer refused because the originating ACP session changed"
          );
          this.store.completeInbound(row.messageId, fence.epoch, new Date().toISOString());
          return;
        }
        await this.handleIncomingMessageInner(msg, fence, undefined, operatorResume);
      } finally {
        if (this.queueFenceCurrent(fence) && this.inboundExecutionTerminal(row.messageId)) {
          this.store.completeInbound(row.messageId, fence.epoch, new Date().toISOString());
        }
      }
    };
    return (queueFence ? run(queueFence) : this.queueOnChannel(this.queueChannelRef(row.channelRef, row.platform), run, undefined, undefined, row.messageId)).catch((err) => {
      if (err instanceof DispatchSuspendedError && err.suspension === "shutdown") {
        this.logger.info(
          { err, channelRef: row.channelRef, messageId: row.messageId, suspension: err.suspension, reason: err.reason },
          "recovered inbound turn suspended"
        );
      } else if (!(err instanceof ChannelQueueFencedError)) {
        this.logger.error(
          { err, channelRef: row.channelRef, messageId: row.messageId },
          "recovered inbound turn failed"
        );
      }
    });
  }

  /** Fence and repair exactly one thread at an operator's explicit request. */
  async recoverChannel(
    channelRef: string,
    mode: "force",
    actor?: { id: string; name: string }
  ): Promise<{
    ok: boolean;
    message: string;
    before: ChannelQueueHealth;
    epoch: number;
  }> {
    const before = this.inspectChannelQueue(channelRef);
    const currentEpoch = this.queueEpoch(channelRef);

    const record = this.recordForChannel(channelRef);
    if (!record) {
      return { ok: false, before, epoch: currentEpoch, message: "No session is bound to that thread." };
    }
    if (this.store.listInboundNonterminal(channelRef).some(row => row.state === "running" &&
      !this.store.turnAttempts.get(inboundAttemptId(row.messageId)))) {
      return { ok: false, before, epoch: currentEpoch,
        message: "Refused: a legacy running admission has no frozen execution identity. Recovery cannot safely replay it." };
    }

    this.noteSettledUnstartedAttempts(
      this.store.turnAttempts.settleSupersededUnstartedAttempts(channelRef),
    );

    // Fence SYNCHRONOUSLY before the first recovery await. Keep that fence
    // armed through filesystem reconciliation and runtime abort/invalidation,
    // so neither a claim in the read→rename window nor a recovered tick can
    // enter the old channel generation.
    const dispatchFence = this.dispatchWatcher?.fenceTarget(this.queueChannelRef(channelRef));
    let dispatches: string[] = [];
    let epoch: number;
    try {
      dispatches = dispatchFence
        ? await this.dispatchWatcher!.recoverTarget(dispatchFence)
        : [];
      epoch = this.advanceChannelQueueEpoch(channelRef);
      for (const row of this.store.listInboundNonterminal(channelRef)) {
        this.store.turnAttempts.suspend(inboundAttemptId(row.messageId), this.attemptBoot);
      }
      await this.clearTurnMarkersForChannel(channelRef, "cancelled", {
        preserveDispatch: true,
      });
      await this.router.abortTurn(record.id, { force: true });
      await this.router.invalidate(record.id, { clearAcpSession: false }).catch(() => {});
    } finally {
      if (dispatchFence) this.dispatchWatcher?.releaseTargetFence(dispatchFence);
    }
    const inbound = this.store.recoverInboundChannel(channelRef, new Date().toISOString());
    if (inbound) {
      const a = this.store.turnAttempts.get(inboundAttemptId(inbound.messageId));
      if (!a || a.state === "suspended" || a.state === "completed" || a.state === "cancelled") this.startRecoveredInbound(inbound);
    }
    void this.dispatchWatcher?.tick().catch((err) =>
      this.logger.warn({ err, channelRef }, "recovered dispatch tick failed")
    );

    const detail = {
      mode,
      channelRef,
      oldEpoch: currentEpoch,
      newEpoch: epoch,
      inboundMessageId: inbound?.messageId ?? null,
      dispatches,
      priorState: before.state,
    };
    const block = this.promptedAttemptBlock(channelRef);
    const drained = block === null;
    this.store.recordConfigMutation({
      id: `queue-recovery-${randomUUID()}`,
      tier: "operator",
      actorId: actor?.id ?? null,
      actorName: actor?.name ?? null,
      scope: `thread:${channelRef}`,
      summary: drained
        ? `Recovered channel queue (${mode})`
        : `Fenced channel queue (${mode}); prompted attempt still blocks it`,
      beforeJson: JSON.stringify(before),
      afterJson: JSON.stringify({ ...detail, ...(block ?? {}) }),
    });
    if (!drained) {
      this.logger.warn(
        { ...detail, suspendedId: block.suspendedId, pendingIds: block.pendingIds },
        "channel queue fenced; prompted attempt still blocks the target"
      );
      const pending = block.pendingIds.length;
      return {
        ok: false,
        before,
        epoch,
        message:
          `Fenced <#${channelRef}> at queue epoch ${epoch}. ` +
          `Attempt ${block.suspendedId} already started its prompt and is still suspended. ` +
          `${pending} pending handoff${pending === 1 ? "" : "s"} ` +
          `${pending === 1 ? "is" : "are"} still unclaimed. The sweep did not clear that pile.`,
      };
    }
    this.logger.warn(detail, "channel queue recovered by operator");
    return {
      ok: true,
      before,
      epoch,
      message: `Recovered <#${channelRef}> at queue epoch ${epoch}; ${inbound ? "restarted its durable message" : "no inbound message was pending"}; ${dispatches.length} dispatch artifact(s) re-queued.`,
    };
  }

  /**
   * A target whose suspended attempt already submitted a prompt. Pending
   * rows on that target are unclaimed handoffs, not dead owners — `admit`
   * leaves `owner_boot` empty, and that emptiness is not a reason to suspend
   * them. Read-only: this does not reclassify anything.
   */
  private promptedAttemptBlock(channelRef: string, includeInbound = false): { suspendedId: string; pendingIds: string[] } | null {
    const pendingIds: string[] = [];
    let suspendedId: string | undefined;
    for (const state of ["pending", "suspended"] as const) {
      for (const attempt of this.store.turnAttempts.list(state, () => {})) {
        if ((!includeInbound && attempt.source !== "dispatch") || attempt.spec?.target !== channelRef) continue;
        if (state === "pending" && !attempt.promptStarted) pendingIds.push(attempt.id);
        if (state === "suspended" && attempt.promptStarted && suspendedId === undefined) {
          suspendedId = attempt.id;
        }
      }
    }
    return suspendedId === undefined ? null : { suspendedId, pendingIds };
  }

  /** Best-effort cancellation after the watchdog has already settled the queue. */
  private abortWatchdogTurn(channelId: string): void {
    const maybeStore = this.store as SessionStore & {
      getByChannel?: (platform: string, channelRef: string) => SessionRecord | null;
    };
    const maybeRouter = this.router as SessionRouter & {
      abortTurn?: (
        sessionId: string,
        opts: { force: boolean }
      ) => Promise<"idle" | "cancelled" | "unacknowledged" | "killed">;
    };
    const record = maybeStore.getByChannel?.(PLATFORM, channelId);
    if (!record || !maybeRouter.abortTurn) return;
    void maybeRouter.abortTurn(record.id, { force: true }).catch((err) =>
      this.logger.warn(
        { err, channelId, sessionId: record.id },
        "channel turn watchdog abort failed"
      )
    );
  }

  /**
   * Fire parked work at turn-end as well as bridge readiness, only after the
   * last queue link releases.
   */
  private releaseChannelQueue(channelId: string, link: Promise<void>): void {
    // FIFO release can precede handler settlement; track these hooks separately.
    const settled = link.then(async () => {
      if (this.channelQueues.get(channelId) !== link) return;
      this.channelQueues.delete(channelId);
      this.channelQueueMeta ??= new Map<string, ChannelQueueMeta>();
      const meta = this.channelQueueMeta.get(channelId);
      if (meta && meta.epoch === this.queueEpoch(channelId) && meta.queued === 0 &&
          (meta.executing ?? 0) === 0) {
        this.channelQueueMeta.delete(channelId);
      }
      await this.voiceConsole
        ?.markBindingActivitySettled(channelId)
        .catch((err) =>
          this.logger.warn({ err, channelId }, "voice console post-turn settlement failed")
        );
      await this.tryFireParked(channelId).catch((err) =>
        this.logger.warn({ err, channelId }, "post-turn parked fire failed")
      );
      if (!this.restartCutoff && !this.promptedAttemptBlock(channelId, true)) {
        const pending = this.store.listInboundNonterminal(channelId).find(row => !row.preemptive && row.deliveryChannel && row.state === "pending");
        if (pending) void this.startRecoveredInbound(pending);
      }
    });
    this.trackContinuation(settled);
  }

  /**
   * Track post-turn work through shutdown; settled promises release references.
   * Continuations handle their own failures.
   */
  private trackContinuation(p: Promise<void>): void {
    const tracked = p.catch(() => undefined).finally(() => {
      this.pendingContinuations.delete(tracked);
    });
    this.pendingContinuations.add(tracked);
  }

  get pendingContinuationCount(): number {
    return this.pendingContinuations.size;
  }

  /**
   * Shutdown must await admitted gateway handlers even before they join a
   * channel queue, so the store stays open until those handlers settle.
   */
  private readonly inboundWork = new Set<Promise<void>>();

  get inboundWorkCount(): number {
    return this.inboundWork.size;
  }

  /**
   * Track admitted ingress until it settles. Untracked refusals must touch
   * only the transport; handler failures still reach the adapter's boundary.
   */
  private async runInbound(
    label: string,
    run: () => Promise<void>,
    refuse?: () => Promise<void> | void
  ): Promise<void> {
    if (this.admissionClosed) {
      this.logger.info({ ingress: label }, "inbound refused; shutting down");
      // Defer refusal into the chain so synchronous transport errors are
      // swallowed along with asynchronous refusal failures.
      await Promise.resolve()
        .then(() => refuse?.())
        .catch(() => {});
      return;
    }
    // Defer synchronous throws into the tracked promise.
    const running = Promise.resolve().then(run).then(() => this.identityEffects.flush());
    const tracked = running
      .catch((err) => {
        this.logger.warn({ err, ingress: label }, "inbound handler failed");
      })
      .finally(() => {
        this.inboundWork.delete(tracked);
      });
    this.inboundWork.add(tracked);
    // Wait on the swallowed copy so shutdown bookkeeping always completes,
    // then return the original result or failure to the adapter boundary.
    await tracked;
    return running;
  }

  /**
   * Stop new dispatches, parked prompts, preset openers, and preemptive steers.
   * Pending durable work remains available after restart.
   */
  stopIntake(): void {
    if (this.intakeStopped) return;
    this.intakeStopped = true;
    this.dispatchWatcher?.stop();
    this.logger.info(
      { activeTurns: this.activeTurns, inFlight: this.dispatchWatcher?.inFlightCount ?? 0 },
      "intake stopped; no new dispatch, parked fire, preset opener or preemptive steer will be admitted"
    );
  }

  /**
   * Close Discord ingress before shutdown can close the store. Implies
   * `stopIntake()`.
   */
  closeAdmission(): void {
    this.stopIntake();
    if (this.gatewayClosed) return;
    this.gatewayClosed = true;
    this.logger.info(
      { inboundWork: this.inboundWork.size },
      "gateway admission closed; Discord ingress refused"
    );
  }

  /** Transcribe a message's voice notes, post the Heard: line, and return
   *  the text block the prompt carries (a fail-visible note on error). */
  private async transcribeVoiceNotes(msg: IncomingMessage, channel: ChannelRef): Promise<string | undefined> {
    const speakerLabel = (msg.authorName && msg.authorName.trim()) || "user";
    try {
      const voiced = await applyVoiceNoteTranscriptions({
        prompt: "",
        attachments: msg.attachments ?? [],
        ...(channel.platform !== PLATFORM && this.adapter.downloadAttachment ? {
          downloadFn: (url: string, attachment: MessageAttachment) => attachment.platform
            ? this.adapter.downloadAttachment!(attachment) : this.downloadAttachmentBytes(url),
        } : {}),
        provider: this.config.SEAM_GEMINI_SPEECH_PROVIDER,
        apiKey: this.config.SEAM_GEMINI_API_KEY,
        vertexProjectId: this.config.SEAM_GEMINI_VERTEX_PROJECT_ID,
        vertexLocation: this.config.SEAM_GEMINI_VERTEX_LOCATION,
        model: this.config.SEAM_GEMINI_SPEECH_PROVIDER === "vertex"
          ? this.config.SEAM_GEMINI_VERTEX_STT_MODEL
          : this.config.SEAM_GEMINI_STT_MODEL,
        customVocabulary: this.config.SEAM_GEMINI_STT_CUSTOM_VOCABULARY,
        onFallback: (event) => {
          this.logger.warn(event, "voice-note STT fell back to general Gemini model");
        },
        speakerLabel,
      });
      const heard = formatHeardMessage(voiced.notes);
      if (heard) {
        await this.adapter.sendMessage(channel, heard).catch((err) => {
          this.logger.warn({ err }, "failed to post voice-note Heard: line");
        });
      }
      return voiced.prompt || undefined;
    } catch (err) {
      this.logger.warn({ err }, "voice-note STT threw; continuing with fail-visible note");
      await this.adapter.sendMessage(channel, `_Couldn't transcribe voice note:_ unexpected error`).catch(
        () => {}
      );
      return `_Voice note from ${speakerLabel} (transcription failed: unexpected error)._`;
    }
  }

  /**
   * Catch up after the adapter is ready, starting after the newest durable
   * inbound message to cover shutdown refusals and gateway downtime.
   */
  async catchUpAfterRestart(after: string | null = this.store.newestInboundMessageId(this.adapter.platform) ?? null): Promise<void> {
    if (!this.adapter.catchUpMessagesAfter) return;
    if (!after) return;
    await this.adapter.catchUpMessagesAfter(after);
  }

  /**
   * Check every ingress, including read-only commands, before awaits or store
   * access so no new handler enters while shutdown closes the store.
   */
  get admissionClosed(): boolean {
    return this.gatewayClosed;
  }

  /**
   * Drain while adapter/store completions can persist; report the bounded
   * outcome and leave unfinished work for boot-time reconciliation.
   */
  async quiesce(opts: { timeoutMs?: number; clock?: DeadlineClock } = {}): Promise<QuiesceOutcome> {
    return this.runBoundedDrain(
      "pre-dispose",
      opts.timeoutMs ?? QUIESCE_TIMEOUT_MS,
      (onErr) => this.settleAllWork(onErr),
      opts.clock,
    );
  }

  /** Join all callbacks released by controller transport detach before closing resources. */
  async drainAfterDispose(opts: { timeoutMs?: number; clock?: DeadlineClock } = {}): Promise<QuiesceOutcome> {
    return this.runBoundedDrain(
      "post-dispose",
      opts.timeoutMs ?? QUIESCE_TIMEOUT_MS,
      (onErr) => this.settleAllWork(onErr),
      opts.clock,
    );
  }

  /**
   * Both shutdown phases await dispatches, channel queues, registered turns,
   * admitted ingress, post-turn continuations and card jobs.
   * Completions can create work, so settle to a fixpoint within the caller's
   * deadline after intake closes.
   */
  private async settleAllWork(onStageError: (err: unknown) => void): Promise<void> {
    for (;;) {
      // Catch each stage separately so a failure cannot skip the remaining waits.
      let stageFailed = false;
      const stage = async (run: () => Promise<unknown>): Promise<void> => {
        try {
          await run();
        } catch (err) {
          stageFailed = true;
          onStageError(err);
        }
      };
      await stage(async () => this.dispatchWatcher?.drain());
      await stage(() => Promise.allSettled([...this.channelQueues.values()]));
      await stage(() => Promise.allSettled([...this.activeTurnSettles]));
      await stage(() => Promise.allSettled([...this.inboundWork]));
      await stage(() => this.settleTrackedContinuations());
      // Card jobs outlive their click handlers and are neither turns nor continuations.
      await stage(() => this.settleCardJobs());

      // Stop after all stages run: a failed stage cannot prove quiescence,
      // and retrying it here would spin until the deadline. Report barrierFailed.
      if (stageFailed) return;
      // Yield once so work those settlements just registered is visible before
      // we decide we are finished.
      await new Promise((resolve) => setImmediate(resolve));
      // Queue promises settle above; map deletion is continuation bookkeeping.
      // Late turns re-arm the loop through registration, not map size.
      if (
        this.activeTurnSettles.size === 0 &&
        this.pendingContinuations.size === 0 &&
        this.inboundWork.size === 0 &&
        this.cardJobs.size === 0 &&
        (this.dispatchWatcher?.inFlightCount ?? 0) === 0
      ) {
        return;
      }
    }
  }

  /**
   * Settling a continuation can register more; await the fixpoint.
   * The caller's deadline bounds the wait without an internal cap.
   */
  private async settleTrackedContinuations(): Promise<void> {
    while (this.pendingContinuations.size > 0) {
      await Promise.allSettled([...this.pendingContinuations]);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /**
   * Bound the fixpoint barrier with a deadline; distinguish completed work,
   * stage failures and timeouts in the outcome.
   */
  private async runBoundedDrain(
    phase: "pre-dispose" | "post-dispose",
    timeoutMs: number,
    barrier: (onStageError: (err: unknown) => void) => Promise<void>,
    clock?: DeadlineClock,
  ): Promise<QuiesceOutcome> {
    // Close admission before the drain snapshots work, so no new handler can
    // enter while the store is closing.
    this.closeAdmission();
    let barrierFailed = false;

    // A stage failure is recorded, never fatal, and never silently successful.
    const noteFailure = (err: unknown) => {
      barrierFailed = true;
      this.logger.warn({ err, phase }, "quiesce barrier stage failed");
    };
    // Record barrier-level rejection as failure too; swallowing it alone
    // would report a clean drain.
    const running = barrier(noteFailure).catch(noteFailure);

    const deadline = await raceDeadline(running, timeoutMs, clock);
    const timedOut = deadline.timedOut;

    const state: QuiesceOutcome = {
      phase,
      timedOut,
      barrierFailed,
      drained: !timedOut && !barrierFailed,
      activeTurns: this.activeTurns,
      inFlight: this.dispatchWatcher?.inFlightCount ?? 0,
      continuations: this.pendingContinuations.size,
    };
    if (timedOut) {
      this.logger.warn(
        { ...state, timeoutMs },
        "quiesce timed out; proceeding — outstanding completions reconcile at boot"
      );
    } else if (barrierFailed) {
      this.logger.warn(
        { ...state, timeoutMs },
        "quiesce barrier failed; proceeding — outstanding completions reconcile at boot"
      );
    } else {
      this.logger.info(state, "quiesce phase complete");
    }
    return state;
  }

  private async handleIncomingMessageInner(
    msg: IncomingMessage,
    queueFence?: ChannelQueueFence,
    scheduledAttempt?: TurnAttempt,
    operatorResume = false
  ): Promise<void> {
    try {
      await this.executeIncomingMessage(msg, queueFence, scheduledAttempt, operatorResume);
    } catch (err) {
      let a = scheduledAttempt ? this.store.turnAttempts.get(scheduledAttempt.id)
        : msg.messageId ? this.store.turnAttempts.get(inboundAttemptId(msg.messageId)) : null;
      // A refused resume needs a person; unmarked, it would read as work still coming.
      if (!scheduledAttempt && a?.state === "suspended" && !a.remoteRecovery
        && (!a.stalledReason || a.stalledReason.startsWith(REAUTH_COMPLETED_PREFIX))
        && err instanceof DispatchSuspendedError && err.suspension === "defect") {
        this.store.turnAttempts.markStalled(a.id, err.reason);
        a = this.store.turnAttempts.get(a.id);
      }
      if (a?.state === "suspended" && a.stalledUtc && !isAwaitingReauth(a.stalledReason)) {
        await this.notifyParkedTurn(a).catch(noticeErr => this.logger.warn({ err: noticeErr, attempt: a.id }, "parked-turn notice failed"));
      }
      // Only this current invocation can prove setup failed before an execution claim.
      // Missing attempt metadata alone is neither terminal-result nor replay proof.
      if (!a && !scheduledAttempt && msg.messageId && queueFence && this.queueFenceCurrent(queueFence)) {
        if (this.store.releaseUnstartedInbound(msg.messageId, queueFence.epoch, new Date().toISOString())) {
          this.failedSetups?.add(msg.messageId);
          // A batch queued behind it runs now; replaying this one after a restart would run it out of order.
          if (this.store.getParkedByChannel(msg.channel.platform, msg.channel.id)?.kind === "user_queue"
            && !this.restartCutoff && !(err instanceof DispatchSuspendedError)) {
            this.store.supersedeInbound(msg.messageId);
            // Nothing else reports this failure. A Google Chat message is answered in its own topic.
            await this.adapter.sendMessage(msg.deliveryChannel ?? msg.channel,
              `⚠️ A message couldn't start: ${err instanceof Error ? err.message : String(err)}\n` +
              "The messages queued after it run instead. Send it again if you still want it.")
              .catch(noticeErr => this.logger.warn({ err: noticeErr, channel: msg.channel.id }, "replaced-message notice failed"));
          }
        }
      }
      // Setup can fail before the streaming finalizer; persist genuine unsubmitted
      // failures while leaving shutdown and strict-resume refusals nonterminal.
      if (a && a.ownerBoot === this.attemptBoot && a.state === "active" && !a.promptStarted &&
        !this.restartCutoff && !(err instanceof DispatchSuspendedError)) {
        this.store.turnAttempts.complete(a, { id: a.id, target: a.spec.target,
          status: "failed", error: "turn setup failed", finishedUtc: new Date().toISOString() });
      }
      throw err;
    }
  }

  private async executeIncomingMessage(
    msg: IncomingMessage,
    queueFence?: ChannelQueueFence,
    scheduledAttempt?: TurnAttempt,
    operatorResume = false
  ): Promise<void> {
    this.assertQueueFence(queueFence);
    // Wrap-up after the answer is timed step by step; a step still running
    // after 30 s is named in the log while it runs.
    const wrapUpMs: Record<string, number> = {};
    let wrapUpStartedAt: number | undefined;
    let queueReleased = false;
    const wrapUpStep = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
      wrapUpStartedAt ??= Date.now();
      const started = Date.now();
      const slow = setTimeout(() => this.logger.warn(
        { channel: msg.channel.id, step, ms: Date.now() - started }, "turn wrap-up step still running"), 30_000);
      try {
        return await run();
      } finally {
        clearTimeout(slow);
        wrapUpMs[step] = (wrapUpMs[step] ?? 0) + Date.now() - started;
      }
    };
    if (scheduledAttempt) {
      if (this.restartCutoff) {
        throw DispatchSuspendedError.shutdown(scheduledAttempt.id,
          "restart cutoff reached before the scheduled turn started");
      }
      if (!this.store.turnAttempts.isCurrent(scheduledAttempt)) {
        throw DispatchSuspendedError.superseded(scheduledAttempt.id,
          "a newer attempt generation owns this scheduled occurrence");
      }
    }
    // Detach gates handleMessage; synthetic schedules, wakes, watches and
    // dispatches still enter here and run in detached threads.
    const channel = msg.channel;
    const record = await this.bindThreadRecord(channel, msg.cwd ?? this.config.REPOS_ROOT);
    const admission = msg.messageId ? this.store.getInbound(msg.messageId) : null;
    let humanAttempt: TurnAttempt | undefined = scheduledAttempt;
    let humanOutcomeOwned = false;
    let humanDelivered = false;
    let humanPromptSubmitted = false;
    let humanActivitySubmitted = false;
    let humanOutput = "";
    const priorHuman = scheduledAttempt ?? (admission ? this.store.turnAttempts.get(inboundAttemptId(admission.messageId)) : null);
    const humanResume = priorHuman?.promptStarted === true;
    // Claim clears stalled_reason. A waiting re-auth must not be claimed, or
    // the next boot sends a billable continue before anyone has authenticated.
    if (priorHuman && isAwaitingReauth(priorHuman.stalledReason)) {
      throw DispatchSuspendedError.defect(priorHuman.id, priorHuman.stalledReason);
    }
    if (admission || scheduledAttempt) {
      if (this.restartCutoff) {
        throw DispatchSuspendedError.shutdown(scheduledAttempt?.id ?? inboundAttemptId(admission!.messageId),
          "restart cutoff reached before the prompt was submitted");
      }
      if (priorHuman?.state === "completed" || priorHuman?.state === "cancelled") {
        await this.renderPersistedAttemptCard(priorHuman);
        return;
      }
      if (!operatorResume && priorHuman?.acpSessionId && record.acpSessionId && priorHuman.acpSessionId !== record.acpSessionId) {
        throw DispatchSuspendedError.defect(priorHuman.id,
          "the thread moved to a different ACP session since this turn was recorded");
      }
      const d = this.router.describeConfig(record);
      const p = this.router.getProfile(d.agent.value, d.location.value);
      // ACP loadSession advertises adapter reattachment support; the provider checks
      // session existence. Submitted attempts reattach rather than replay the prompt.
      const { lastContextUsage: _usage, ...identityConfig } = this.store.readConfig(record);
      // claim compares source separately; credential-driven providerScope/runtime
      // changes do not change where the work belongs.
      const identity = executionIdentity({ agent: d.agent.value,
        location: d.location.value, model: d.model.value, effort: d.effort.value,
        cwd: d.cwd.value, config: identityConfig });
      if (scheduledAttempt) {
        const drift = compareExecutionIdentity(scheduledAttempt.identity, identity, {
          promptStarted: scheduledAttempt.promptStarted,
          acpSessionId: scheduledAttempt.acpSessionId,
        });
        if (!operatorResume && !drift.match) throw DispatchSuspendedError.defect(scheduledAttempt.id, drift.reason);
      } else if (admission) {
        this.store.turnAttempts.registerOwner(this.attemptBoot);
        humanAttempt = this.store.turnAttempts.claim({
        id: inboundAttemptId(admission.messageId), target: admission.channelRef,
        prompt: admission.text, session: "live", kind: "parked",
        createdUtc: admission.createdUtc,
        }, identity, this.attemptBoot, "inbound", operatorResume);
      }
      // Resume from saved data without redoing attachments, transcription or the brief.
      // The pre-claim snapshot preserves the stall reason for the continuation.
      if (humanResume && priorHuman) {
        const staged = this.stagedRecovery.get(channel.id);
        this.stagedRecovery.delete(channel.id);
        const render = staged ?? await this.processRestartRender({ ...priorHuman, attachments: admission?.attachments });
        if (!staged && !priorHuman.stalledReason?.startsWith(REAUTH_CHECKING_TEXT)) {
          await this.postResumeNotice(channel.id, render.note, admission?.deliveryChannel);
        }
        msg = { ...msg, text: render.prompt, attachments: undefined };
      } else {
        this.stagedRecovery.delete(channel.id);
      }
    }
    const humanCurrent = () => !humanAttempt || (!this.restartCutoff && this.store.turnAttempts.isCurrent(humanAttempt));
    /** Preserve distinct shutdown and supersession reasons when humanCurrent is false. */
    const humanRefusal = (): DispatchSuspendedError | null => {
      if (!humanAttempt) return null;
      if (this.restartCutoff) {
        return DispatchSuspendedError.shutdown(humanAttempt.id,
          "restart cutoff reached before this turn finished");
      }
      if (!this.store.turnAttempts.isCurrent(humanAttempt)) {
        return DispatchSuspendedError.superseded(humanAttempt.id,
          "a newer attempt generation owns this turn");
      }
      return null;
    };
    const completeHuman = (error?: string, cancelled = false, stopReason?: string): void => {
      if (!humanAttempt || humanOutcomeOwned) return;
      const refusal = humanRefusal();
      if (refusal) throw refusal;
      if (humanResume && !humanPromptSubmitted) {
        const reason = error ?? "strict resume stopped before the continuation prompt was submitted";
        this.store.turnAttempts.markStalled(humanAttempt.id, reason);
        throw DispatchSuspendedError.defect(humanAttempt.id, reason);
      }
      if (cancelled) {
        this.store.turnAttempts.cancel(humanAttempt.id);
        throw DispatchSuspendedError.superseded(humanAttempt.id, "the turn was cancelled");
      }
      humanOutcomeOwned = this.store.turnAttempts.complete(humanAttempt, {
        id: humanAttempt.id, target: channel.id, status: error ? "failed" : "completed",
        output: humanOutput, error, stopReason, finishedUtc: new Date().toISOString(),
      });
      if (!humanOutcomeOwned) {
        throw DispatchSuspendedError.superseded(humanAttempt.id,
          "another attempt generation already recorded this turn's outcome");
      }
      if (scheduledAttempt) this.scheduledActivity?.phase(scheduledAttempt.id, "output");
    };

    const voiceConsoleBound = this.voiceConsole?.hasActiveBinding(channel.id) ?? false;
    let voiceConsoleSpeech: VoiceConsoleVisibleTurnHandle | null = null;
    let voiceConsoleEventOrdinal = 0;

    // Markers keep the inventory and ledger truthful even when resume is disabled.
    // Only terminal owners clear them; detach/dispose/onDead/SIGTERM leave them.
    const reuseMarker = this.pendingLiveResume.get(channel.id);
    this.pendingLiveResume.delete(channel.id);
    const liveMarkerId = humanAttempt?.id ?? reuseMarker?.id ?? `live-${randomUUID()}`;
    if (!reuseMarker) {
      await writeLiveMarker(this.config.DATA_DIR, {
        id: liveMarkerId,
        kind: "live",
        channelRef: channel.id,
        ...(channel.parentId ? { parentRef: channel.parentId } : {}),
        sessionRecordId: record.id,
        ...(admission ? { inboundMessageId: admission.messageId, promptStarted: humanAttempt?.promptStarted ?? false } : {}),
        ...(scheduledAttempt ? { scheduleOccurrenceId: scheduledAttempt.id, promptStarted: scheduledAttempt.promptStarted } : {}),
        ...(record.acpSessionId ? { acpSessionId: record.acpSessionId } : {}),
        ...(msg.authorId ? { authorId: msg.authorId } : {}),
        startedUtc: new Date().toISOString(),
        location: this.router.describeConfig(record).location.value,
      }).catch((err) =>
        this.logger.warn({ err, channel: channel.id }, "live-turn marker write failed")
      );
    }
    this.liveTurnByChannel.set(channel.id, liveMarkerId);
    voiceConsoleSpeech = this.voiceConsole?.beginVisibleTurn(channel.id, liveMarkerId) ?? null;
    if (voiceConsoleSpeech) this.voiceConsoleSpeechByChannel.set(channel.id, voiceConsoleSpeech);

    // Resumed generative output after finalization returns the card to Working;
    // trailing in-turn backlog belongs to the idle() drain.
    const BG_SETTLE_MS = 10_000;
    let turnFinalized = false;
    // Each callback owns its captured card, including after the next turn starts.
    let bgSettleTimer: NodeJS.Timeout | undefined;

    const cfg = this.store.readConfig(record);
    const described = this.router.describeConfig(record);
    const effectiveCwd = described.cwd.value;
    const repoDisplay = this.repoDisplay(effectiveCwd);
    const turnProfile = this.router.getProfile(described.agent.value, described.location.value);
    const visuals = this.plugins.statusCards.decorate({ state: "Working", agentId: described.agent.value, provider: turnProfile?.provider, profileBrand: turnProfile?.brand,
      model: described.model.value, style: statusCardStyleForRender(described), gifOn: simpleCardGifForRender(described) });
    const gifUrl = visuals.thumbnail;
    const status = humanAttempt?.statusCardState?.status
      ? TurnStatus.restore(humanAttempt.statusCardState.status) : new TurnStatus({
      model: described.model.value,
      repoDisplay,
      // Carry catalog provenance onto the status card the operator watches.
      ...(described.catalog?.model?.description
        ? { modelDescription: described.catalog.model.description }
        : {}),
      ...(described.catalog?.model?.evidence?.length
        ? { modelEvidence: renderCatalogEvidenceLines(described.catalog.model.evidence) }
        : {}),
      ...(described.effort.value ? { effort: described.effort.value } : {}),
      style: visuals.style,
      brandIconURL: visuals.icon,
      authorName: turnProfile?.displayName ?? described.agent.value,
    });
    status.setState("Working");
    status.style = visuals.style ?? "full";
    status.brandIconURL = visuals.icon;

    // Seed only a matching execution's observation, not legacy bare-model usage.
    const cachedUsage = cfg.lastContextUsage;
    let contextIdentity = this.contextBudgetIdentity(record);
    let observedContextBudget: ContextBudgetObservation | undefined;
    let acpUsageReceived = false;
    const activeModel = described.model.value;
    // Catalog capacity is a display estimate only until telemetry arrives.
    const modelContextFloor = this.modelCatalog.model(
      { agentId: described.agent.value, location: described.location.value },
      activeModel
    )?.context.effective ?? 0;
    if (
      cachedUsage &&
      contextIdentity && matchesContextBudget(cachedUsage.budget, contextIdentity) &&
      cachedUsage.size > 0 &&
      cachedUsage.used >= 0
    ) {
      status.contextUsedHighWater = Math.max(status.contextUsedHighWater, cachedUsage.used);
      observedContextBudget = cachedUsage.budget;
      status.contextWindowSize ||= cachedUsage.size;
      status.context = formatContextUsage(status.contextUsedHighWater, status.contextWindowSize);
    }
    if (!status.contextWindowSize && modelContextFloor > 0) {
      status.contextWindowSize = modelContextFloor;
      status.context = formatContextUsage(status.contextUsedHighWater, modelContextFloor);
    }

    const openedAt = Date.now();
    const statusCard = new StatusSnapshotCard();
    const openedView = observationFromTurn(status);
    statusCard.publish(openedView.observation, openedView.contextWindow, openedAt);
    const initialRendered = renderStatusPanel(
      this.renderer,
      status.toInput(),
      status.startedUtc + (statusCard.current()?.elapsedSeconds ?? 0) * 1000,
    );
    this.assertQueueFence(queueFence);
    const persistedStatusCard = humanAttempt?.statusCard;
    // Chat may continue elsewhere while this attempt keeps its immutable status message.
    if (persistedStatusCard && persistedStatusCard.channelId !== channel.id && channel.platform !== "google-chat") {
      throw DispatchSuspendedError.defect(humanAttempt!.id,
        "persisted status card belongs to a different channel");
    }
    const postStatus = async () => this.adapter.sendPanel
        ? await this.adapter.sendPanel(channel, initialRendered)
        : await this.adapter.sendMessage(channel, serializePanelText(initialRendered));
    const statusMsg = persistedStatusCard
      ? await (async () => {
          const ref: MessageRef = {
            channel: { platform: channel.platform, id: persistedStatusCard.channelId },
            id: persistedStatusCard.messageId,
          };
          try {
            if (this.adapter.editPanel) await this.adapter.editPanel(ref, initialRendered);
            else await this.adapter.editMessage(ref, serializePanelText(initialRendered));
            return ref;
          } catch (err) {
            this.logger.warn({ err, attempt: humanAttempt!.id }, "resumed status card unavailable; replacing it");
            return postStatus();
          }
        })()
      : await postStatus();
    if (humanAttempt) {
      this.store.turnAttempts.bindStatusCard(humanAttempt, {
        channelId: statusMsg.channel.id,
        messageId: statusMsg.id,
      }, persistedStatusCard ?? undefined);
    }
    if (humanAttempt) this.store.turnAttempts.saveStatusCardState(humanAttempt, status.snapshot());
    this.assertQueueFence(queueFence);
    // Standalone GIF: posted once, never edited (embed edits restart the
    // animation). Its durable reference survives controller adoption.
    let gifMsg: MessageRef | undefined;
    const savedGifId = humanAttempt?.statusCardState?.gifMessageId;
    if (savedGifId) gifMsg = { channel: statusMsg.channel, id: savedGifId };
    else if (gifUrl) {
      gifMsg = await postSimpleCardGifMessage({
        url: gifUrl,
        sendPanel: this.adapter.sendPanel
          ? (panel) => this.adapter.sendPanel!(channel, panel)
          : undefined,
        sendMessage: (text) => this.adapter.sendMessage(channel, text),
      });
      if (humanAttempt) this.store.turnAttempts.saveStatusCardState(humanAttempt, status.snapshot(), gifMsg?.id);
    }

    statusCard.bind();
    let lastEdit = 0;
    let lastRendered = JSON.stringify(initialRendered);
    let pendingRefresh: NodeJS.Timeout | undefined;
    const statusEditQueue = new SerialQueue();
    let statusCardSettled = false;
    // Keep live edits current; freeze terminal projections before later output arrives.
    // Status I/O must never hold the ACP answer-processing queue.
    const editStatusSnapshot = (settlement = false): void => {
      const settledStatus = settlement ? TurnStatus.restore(status.snapshot()) : undefined;
      void statusEditQueue.run(async () => {
        const renderedStatus = settledStatus ?? status;
        if (statusCardSettled && !settlement) return;
        if (humanAttempt) this.store.turnAttempts.saveStatusCardState(humanAttempt, renderedStatus.snapshot());
        const now = Date.now();
        const viewed = observationFromTurn(renderedStatus);
        statusCard.publish(viewed.observation, viewed.contextWindow, now);
        if (statusCard.plan().action === "skip") return;
        const stamped = renderedStatus.startedUtc + (statusCard.current()?.elapsedSeconds ?? 0) * 1000;
        const panel = renderStatusPanel(this.renderer, renderedStatus.toInput(), stamped);
        const fingerprint = JSON.stringify(panel);
        if (fingerprint === lastRendered) {
          statusCard.acknowledge();
          return;
        }
        if (this.adapter.editPanel) {
          await this.adapter.editPanel(statusMsg, panel);
        } else {
          await this.adapter.editMessage(statusMsg, serializePanelText(panel));
        }
        lastRendered = fingerprint;
        lastEdit = now;
        statusCard.acknowledge();
      }).catch((err) => this.logger.warn({ err }, "status edit failed"));
    };
    const refresh = async (force = false) => {
      if (statusCardSettled) return;
      if (!this.queueFenceCurrent(queueFence)) return;
      if (!humanOutcomeOwned && !humanCurrent()) return;
      const now = Date.now();
      if (!force && now - lastEdit < STATUS_EDIT_DEBOUNCE_MS) {
        if (!pendingRefresh) {
          const remaining = STATUS_EDIT_DEBOUNCE_MS - (now - lastEdit);
          pendingRefresh = setTimeout(() => {
            pendingRefresh = undefined;
            void refresh(false);
          }, remaining);
        }
        return;
      }
      if (pendingRefresh) {
        clearTimeout(pendingRefresh);
        pendingRefresh = undefined;
      }
      editStatusSnapshot();
    };
    const freezeStatusCard = (): void => {
      statusCardSettled = true;
      if (pendingRefresh) {
        clearTimeout(pendingRefresh);
        pendingRefresh = undefined;
      }
      editStatusSnapshot(true);
    };
    const settleAttemptCard = async (): Promise<void> => {
      if (!humanAttempt) return;
      const projection = projectAttemptCard(
        this.store.turnAttempts.get(humanAttempt.id),
        humanAttempt
      );
      if (!projection) return;
      // Final settlement grants no execution ownership; it edits only this captured card.
      status.setState(projection.state);
      status.setAction(projection.action);
      freezeStatusCard();
    };

    // Heartbeat: tick the elapsed clock while nothing else changes, so a long
    // quiet model request still visibly counts. Discord rate-limits edits to
    // one message (~5 per 5s), so keep this conservative.
    const heartbeat = setInterval(() => {
      void refresh();
    }, STATUS_HEARTBEAT_MS);
    heartbeat.unref?.();

    // Discord typing expires after ~10s; refresh every 8s on real agent activity
    // until we start posting messages.
    const TYPING_INTERVAL_MS = 8_000;
    let lastTypingSentAt = 0;
    let typingDone = false;
    const refreshTyping = (): void => {
      if (!this.queueFenceCurrent(queueFence)) return;
      if (typingDone) return;
      const now = Date.now();
      if (now - lastTypingSentAt < TYPING_INTERVAL_MS) return;
      lastTypingSentAt = now;
      if (this.adapter.sendTyping) {
        void this.adapter.sendTyping(channel).catch(() => {});
      }
    };

    let textBuffer = "";
    const outputLogger = this.logger.child({ thread: channel.id, turn: humanAttempt?.id ?? liveMarkerId });
    let textSent = false;
    let spokenProse = "";
    let spokenAfterLastTool = "";
    let sawTool = false;
    let agentAudioSent = false;
    let totalAgentChars = 0;
    // Latest usage/window decides end-of-turn compaction; metadata may correct size.
    let agyAutoCompactNeeded = false;
    // Preserve fence/prose ordering; render fences by size and resolve bare
    // filename fences as host-file uploads.
    const fenceStream = new FenceStream();
    let fenceCounter = 0;
    // On each chunk, flush and close fences open past 60s so later bytes flow as prose.
    const FENCE_MAX_OPEN_MS = 60_000;
    let fenceWatchdogTripped = false;
    // Log prompt-to-first-chunk and total turn latency at info level.
    let turnStartedAt = 0;
    let firstChunkAt: number | undefined;
    // Soft-flush substantial text at paragraph boundaries to avoid Discord rate
    // limits from tiny messages; otherwise defer until a forced flush.
    const HARD_MAX = 1800;
    const SOFT_MIN = 800;
    let humanStreamIndex = humanAttempt?.deliveryPayload?.kind === "messages"
      ? humanAttempt.deliveryPayload.texts.length : 0;
    const drainBufferInner = async (
      force: boolean,
      allowUnsafeCut = false,
      terminalProof = false
    ) => {
      this.assertQueueFence(queueFence);
      while (textBuffer) {
        if (!humanOutcomeOwned && !humanCurrent()) {
          outputLogger.warn({ chars: textBuffer.length, reason: humanRefusal()?.message }, "assistant text skipped");
          return;
        }
        const buffered = textBuffer;
        const split = splitForFlush(buffered, {
          maxLen: HARD_MAX,
          softMin: SOFT_MIN,
          force,
          allowUnsafeCut,
        });
        if (!split) return;
        if (split.send) {
          this.assertQueueFence(queueFence);
          try {
            if (humanAttempt && !turnFinalized) {
              await this.sendStreamAttemptText(humanAttempt, channel, split.send, humanStreamIndex);
              humanStreamIndex += 1;
            } else if (terminalProof && split.keep.length === 0 && humanAttempt && humanOutcomeOwned) {
              await this.sendTerminalAttemptDelivery(humanAttempt.id, channel, {
                kind: "message",
                text: split.send,
              });
            } else {
              await this.adapter.sendMessage(channel, split.send);
            }
          } catch (err) {
            outputLogger.warn({ err, chars: split.send.length }, "assistant text send failed");
            if (isInvalidMessagePayloadError(err)) {
              textBuffer = split.keep + textBuffer.slice(buffered.length);
              if (!force) return;
              continue;
            }
            throw err;
          }
          textBuffer = split.keep + textBuffer.slice(buffered.length);
          this.assertQueueFence(queueFence);
          spokenProse += split.send;
          spokenAfterLastTool += split.send;
          textSent = true;
          typingDone = true;
        } else textBuffer = split.keep + textBuffer.slice(buffered.length);
        if (!force) return;
      }
    };
    // Serialize drains and their sends in call order; each drain mutates textBuffer.
    const flushQueue = new SerialQueue();
    const drainBuffer = (
      force: boolean,
      allowUnsafeCut = false,
      terminalProof = false
    ): Promise<void> => flushQueue.run(() => drainBufferInner(force, allowUnsafeCut, terminalProof));
    const flushChunks = async (terminalProof = false) => {
      // Drain all buffered prose, allowing cuts through open links.
      await drainBuffer(true, true, terminalProof);
    };
    // Flush idle prose even below the normal size and paragraph thresholds.
    const IDLE_FLUSH_MS = 4000;
    const FENCE_BUFFER_CEILING = 16000;
    let idleTimer: NodeJS.Timeout | undefined;
    const cancelFlushTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const armIdleFlush = () => {
      cancelFlushTimer();
      if (!textBuffer) return;
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        // Idle flushes may cut open links so buffered prose can be delivered.
        if (textBuffer) void drainBuffer(true, true);
      }, IDLE_FLUSH_MS);
    };
    const maybeFlush = () => {
      if (textBuffer.length >= HARD_MAX) {
        void drainBuffer(true);
        return;
      }
      void drainBuffer(false);
    };

    const RETRY_MARKER = "— 🔁 retried — output above may repeat —";
    const RETRY_REGEX = /response was interrupted.*retrying/i;
    let postedRetryNotice = false;
    // Repeated long chunks are a stronger loop signal than short tokens.
    const LOOP_THRESHOLD_SHORT = 12; // for chunks <= 40 chars
    const LOOP_THRESHOLD_LONG = 4; // for longer chunks
    const LOOP_SHORT_MAX = 40;
    let loopChunk: string | null = null;
    let loopCount = 0;
    let loopAborted = false;
    // Blank chunks bypass the trimmed-text repeat counter; track them separately.
    const WHITESPACE_RUN_THRESHOLD = 30;
    let whitespaceRun = 0;
    const noteRetry = async () => {
      this.assertQueueFence(queueFence);
      if (postedRetryNotice) return;
      postedRetryNotice = true;
      // Flush whatever we already buffered from the failed attempt first.
      await flushChunks();
      try {
        await this.adapter.sendMessage(channel, RETRY_MARKER);
      } catch (err) {
        this.logger.warn({ err }, "retry notice send failed");
      }
    };

    const isSessionGoneError = (e: unknown): boolean => {
      const message = e instanceof Error ? e.message : String(e);
      const details = String((e as any)?.data?.details ?? "");
      return (
        message.toLowerCase().includes("session not found") ||
        details.toLowerCase().includes("session not found")
      );
    };

    // Non-human rejections clear the ACP ID to avoid replaying bad content,
    // unless a content-repair path keeps it.
    const isAgentRejectionError = (e: unknown): boolean => {
      return (e as any)?.code === 400;
    };

    // Dimension errors can use repairSession when the session manager supports it.
    const isImageDimensionError = (msg: string): boolean =>
      /dimension limit for many-image|exceeds the dimension limit/i.test(msg);

    // Non-human reconnect retries keep the ACP ID so the saved session can resume.
    const isConnectionClosedError = (e: unknown): boolean => {
      const msg = e instanceof Error ? e.message : String(e);
      return msg.includes("ACP connection closed");
    };

    // Available during session/new as well as session/prompt so request-scoped
    // elicitation during agent setup can still be safely attributed. The
    // existing finally below clears it even if runtime startup fails.
    if (msg.authorId) this.currentAuthorIds.set(record.channelRef, msg.authorId);
    const waitForHost = async (): Promise<void> => {
      const action = status.action;
      await this.waitForTurnHost(liveMarkerId, described.location.value, undefined, async () => {
        status.setState("Waiting");
        status.setAction("Reconnecting to session…");
        await refresh(true);
      }, undefined, described.agent.value);
      this.assertQueueFence(queueFence);
      const refusal = humanRefusal();
      if (refusal) throw refusal;
      if (status.action === "Reconnecting to session…") {
        status.setState("Working");
        status.setAction(action);
        await refresh(true);
      }
    };
    try {
      await waitForHost();
      if (this.store.needsAgyIdentityRebuild(record.id)) {
        const binding = this.router.describeConfig(record);
        await rebuildMigratedAgySession(this.store, record,
          { agent: binding.agent.value, location: binding.location.value },
          () => this.rebuildThreadInQueue(record));
        this.assertQueueFence(queueFence);
        Object.assign(record, this.store.get(record.id));
      }
      if (!priorHuman?.acpSessionId) {
        await this.ensureOwnSession(record, channel);
        this.assertQueueFence(queueFence);
      }
      const resumeSessionId = priorHuman?.acpSessionId || record.acpSessionId;
      let activeRuntime = resumeSessionId
        ? await this.acquireRecordedRuntime(record, priorHuman?.id ?? liveMarkerId, priorHuman?.acpSessionId ?? undefined)
        : await this.router.getOrStartRuntime(record, undefined, () => {
            const refusal = humanRefusal();
            if (refusal) throw refusal;
          });
      contextIdentity = this.contextBudgetIdentity(record, activeRuntime.getSessionInfo()?.sessionId);
      if (!contextIdentity || !matchesContextBudget(observedContextBudget, contextIdentity)) observedContextBudget = undefined;
      this.assertQueueFence(queueFence);
      if (humanAttempt) {
        const refusal = humanRefusal();
        if (refusal) throw refusal;
        this.store.turnAttempts.bindRuntime(humanAttempt, activeRuntime.getProcessId(), activeRuntime.getProviderIdentity());
        this.store.turnAttempts.bind(humanAttempt, activeRuntime.getSessionInfo()?.sessionId ?? record.acpSessionId);
      }
      // #37: report what the LIVE session resolved Fast to, never what was
      // requested — the runtime only records `on` once the session accepted it.
      const fastState = describeFastModeOutcome(activeRuntime.getFastModeOutcome());
      if (fastState) status.fastMode = fastState;
      if (record.acpSessionId) {
        await patchLiveMarker(this.config.DATA_DIR, liveMarkerId, {
          acpSessionId: record.acpSessionId,
        }).catch(() => {});
      }
      const eventHandler = async (event: Parameters<Parameters<typeof activeRuntime.onEvent>[0]>[0]) => {
        if (!this.queueFenceCurrent(queueFence)) {
          if (event.kind === "agent-text") outputLogger.warn({ chars: event.text.length,
            reason: "the channel queue was fenced to a newer epoch" }, "assistant text skipped");
          return;
        }
        if (!humanOutcomeOwned && !humanCurrent()) {
          if (event.kind === "agent-text") outputLogger.warn({ chars: event.text.length,
            reason: humanRefusal()?.message }, "assistant text skipped");
          return;
        }
        if (event.kind === "submission-evidence") {
          if (humanAttempt) this.recordSubmissionEvidence(humanAttempt, event.evidence);
          return; // Evidence is not progress, model output, or timeout activity.
        }
        if (event.kind === "agy-stdout-fallback" && humanAttempt) {
          this.recordStdoutFallback(humanAttempt, event.code);
        }
        if (!humanOutcomeOwned && event.kind === "agent-text") humanOutput += event.text;
        // Once the main turn has finalized, further generative activity is
        // output that actually resumed. Flip the card back to Working and,
        // after it goes quiet, back to Done. Display-only — no session state
        // touched. A tool title is not evidence of pending work.
        if (
          turnFinalized && !statusCardSettled &&
          (event.kind === "agent-text" ||
            event.kind === "agent-thought" ||
            event.kind === "tool-start")
        ) {
          if (status.state !== "Working") {
            status.setState("Working");
            status.setAction("Resumed — background activity");
            void refresh();
          }
          if (bgSettleTimer) clearTimeout(bgSettleTimer);
          bgSettleTimer = setTimeout(() => {
            bgSettleTimer = undefined;
            status.setState("Done");
            status.setAction("Resumed — output complete");
            void refresh(true);
          }, BG_SETTLE_MS);
        }
        switch (event.kind) {
          case "notice":
            if (event.severity === "warning") {
              status.notice = formatAgentNotice(event);
              void refresh();
            } else if (event.severity === "error") {
              await this.adapter.sendMessage(channel, `❗ ${formatAgentNotice(event)}`);
            }
            return;
          case "cwd-fallback": {
            status.setRepo(`${this.repoDisplay(event.used)} · fallback from ${event.requested}`);
            await refresh(true);
            return;
          }
          case "recovery": {
            await this.adapter.sendMessage(msg.channel, event.message);
            return;
          }
          case "agent-text": {
            refreshTyping();
            // Recognize retry sentinels from any agent for the notice below.
            const isRetrySentinel = RETRY_REGEX.test(event.text);
            if (isRetrySentinel) {
              await noteRetry();
              postedRetryNotice = false; // allow future retries to notify again
            }
            // Runaway-loop check (cheap; runs before buffering).
            if (!loopAborted) {
              const trimmed = event.text.trim();
              if (trimmed) {
                whitespaceRun = 0;
                if (trimmed === loopChunk) {
                  loopCount += 1;
                } else {
                  loopChunk = trimmed;
                  loopCount = 1;
                }
              } else {
                // pure-whitespace chunk: track separately so a runaway
                // newline loop still trips the canary.
                whitespaceRun += 1;
              }
              const repeatThreshold =
                loopChunk && loopChunk.length <= LOOP_SHORT_MAX
                  ? LOOP_THRESHOLD_SHORT
                  : LOOP_THRESHOLD_LONG;
              const repeatTripped =
                loopChunk !== null && loopCount >= repeatThreshold;
              const whitespaceTripped =
                whitespaceRun >= WHITESPACE_RUN_THRESHOLD;
              if (repeatTripped || whitespaceTripped) {
                loopAborted = true;
                const reason = whitespaceTripped
                  ? "whitespace"
                  : "repeated chunk";
                this.logger.warn(
                  {
                    session: record.id,
                    reason,
                    chunkLen: loopChunk?.length ?? 0,
                    chunkPreview: loopChunk?.slice(0, 80),
                    repeats: loopCount,
                    whitespaceRun,
                  },
                  "runaway agent output detected; cancelling turn"
                );
                try {
                  await activeRuntime.cancel();
                } catch (err) {
                  this.logger.warn({ err }, "cancel after loop failed");
                }
                try {
                  await flushChunks();
                  const notice = whitespaceTripped
                    ? "⚠️ Agent got stuck emitting blank output — turn cancelled. Try rephrasing."
                    : (() => {
                        const c = loopChunk ?? "";
                        const preview =
                          c.length > 80 ? `${c.slice(0, 77)}...` : c;
                        return `⚠️ Agent got stuck repeating the same output (\`${preview}\`) — turn cancelled. Try rephrasing.`;
                      })();
                  await this.adapter.sendMessage(channel, notice);
                  textSent = true;
                } catch (err) {
                  this.logger.warn({ err }, "loop notice send failed");
                }
                return;
              }
            }
            totalAgentChars += event.text.length;
            if (voiceConsoleSpeech) {
              this.voiceConsole?.acceptVisibleAgentText(
                voiceConsoleSpeech,
                ++voiceConsoleEventOrdinal,
                event.text
              );
            }
            // Keep prose and fence output in segment order.
            const fenceResult = fenceStream.feed(event.text);
            for (const seg of fenceResult.segments) {
              if (seg.kind === "prose") {
                if (seg.text) {
                  textBuffer += seg.text;
                  maybeFlush();
                  armIdleFlush();
                }
              } else if (seg.kind === "fence-open") {
                // Await the prose drain to preserve stream order.
                cancelFlushTimer();
                await drainBuffer(true);
              } else {
                // fence-close: emit as inline message or attachment.
                fenceCounter += 1;
                await this.emitClosedFence(channel, seg.fence, fenceCounter, {
                  preferredRoot: effectiveCwd,
                });
                textSent = true;
                typingDone = true;
              }
            }
            // On incoming text, force-close overdue fences with a notice so later
            // chunks flow as prose.
            if (
              !fenceWatchdogTripped &&
              fenceStream.inFence &&
              fenceStream.openSinceMs() > FENCE_MAX_OPEN_MS
            ) {
              fenceWatchdogTripped = true;
              this.logger.warn(
                { session: record.id },
                "open fence exceeded watchdog timeout; emitting partial content"
              );
              const snap = fenceStream.forceClose();
              if (snap) {
                fenceCounter += 1;
                await this.emitClosedFence(channel, snap, fenceCounter, {
                  preferredRoot: effectiveCwd,
                  notice:
                    "_(fence exceeded the watchdog timeout and was closed early)_",
                });
                textSent = true;
                typingDone = true;
              }
            }
            if (firstChunkAt === undefined) {
              firstChunkAt = Date.now();
              this.logger.info(
                {
                  ttftMs: firstChunkAt - turnStartedAt,
                  session: record.id,
                },
                "agent first text chunk"
              );
            }
            return;
          }
          case "tool-start": {
            refreshTyping();
            // Commit any "I'll look that up" narration so it is not mixed into
            // the post-tool summary we later speak.
            await drainBuffer(true);
            sawTool = true;
            spokenAfterLastTool = "";
            const label = event.title ?? event.kindLabel ?? "…";
            status.setAction(`Tool: ${label}`);
            status.pushActivity(label);
            await refresh();
            return;
          }
          case "tool-update":
            refreshTyping();
            if (event.status === "completed" || event.status === "failed") {
              status.setAction("Working…");
            } else if (event.title) {
              status.setAction(`Tool: ${event.title}`);
              status.pushActivity(event.title);
            }
            await refresh();
            return;
          case "model-changed":
            if (contextIdentity) contextIdentity = this.contextIdentityForModel(contextIdentity, event.modelId);
            status.setModel(event.modelId);
            await refresh();
            return;
          case "agent-file": {
            // Flush pending text first so the file shows up after the
            // assistant's narration in the thread.
            await flushChunks();
            try {
              await this.sendAgentFile(channel, event);
              textSent = true;
              if ((event.mimeType ?? "").toLowerCase().startsWith("audio/")) agentAudioSent = true;
            } catch (err) {
              this.logger.warn(
                { err, filename: event.filename },
                "sendFile failed; falling back to text notice"
              );
              await this.adapter.sendMessage(
                channel,
                `_Agent produced a file (\`${event.filename}\`) but it couldn't be uploaded._`
              );
            }
            return;
          }
          case "agent-thought":
            refreshTyping();
            status.pushThinkingChunk(event.text);
            void refresh();
            return;
          case "agent-state":
            refreshTyping();
            status.setAction(event.state);
            void refresh();
            return;
          case "usage-update": {
            if (!validContextUsage(event.used, event.size)) return;
            acpUsageReceived = true;
            if (contextIdentity) {
              observedContextBudget = this.recordContextBudget(contextIdentity, event.used, event.size, record);
            }
            // Display usage may hold its high-water mark; persistence keeps the raw sample.
            const used = Math.max(event.used, status.contextUsedHighWater);
            status.contextUsedHighWater = used;
            // Served prompt limits can shrink; neither catalog nor earlier telemetry is a floor.
            const size = event.size;
            status.contextWindowSize = size;
            status.context = formatContextUsage(used, size);
            // A corrected window can clear an earlier conservative estimate.
            agyAutoCompactNeeded =
              this.config.AGY_AUTO_COMPACT_THRESHOLD > 0 &&
              (described.agent.value.startsWith("agy") || this.router.getProfile(described.agent.value, described.location.value)?.harness === "agy") &&
              used / size >= this.config.AGY_AUTO_COMPACT_THRESHOLD;
            void refresh();
            return;
          }
          case "config-options":
          case "error":
            return;
        }
      };
      activeRuntime.onEvent(eventHandler);

      // Voice notes are transcribed before the first card post so the Heard:
      // line lands above the status card, in the order the user reads them.
      const voiceNoteText = msg.attachments?.length
        ? await this.transcribeVoiceNotes(msg, msg.deliveryChannel ?? channel)
        : undefined;
      let downloadRejected: RejectedAttachment[] = [];
      if (msg.attachments?.length && this.adapter.downloadAttachment) {
        const materialized = await this.materializeAttachments(withoutVoiceNotes(msg.attachments));
        downloadRejected = materialized.rejected;
        msg = { ...msg, attachments: materialized.attachments };
      }

      status.setAction("Thinking…");
      await refresh(true);
      refreshTyping();

      turnStartedAt = Date.now();
      const timeoutMs = this.config.TURN_TIMEOUT_SECONDS * 1000;

      // Channel and thread riders add to the standing harness conventions.
      const { riders } = resolveChannelPreset(
        this.config,
        record.parentRef ?? record.channelRef,
        record.channelRef
      );
      // Supply optional speaker identity to the harness preamble.
      const speaker =
        this.config.SPEAKER_IDENTITY_ENABLED && msg.authorId
          ? { id: msg.authorId, name: msg.authorName ?? "" }
          : undefined;
      // The config gate uses this optional speaker ID, not author attribution.
      if (speaker) this.currentSpeakerIds.set(record.channelRef, speaker.id);
      if (msg.authorId) this.currentAuthorIds.set(record.channelRef, msg.authorId);
      const secretFiles = await listThreadSecrets(this.config.DATA_DIR, channel.id).catch(() => []);
      const extraRules = [...riders, ...secretHarnessRules(secretFiles)];
      // Give the preamble current identity instead of stale conversation history.
      extraRules.push(
        `Runtime identity for this thread: agent=${described.agent.value}; ` +
          `model=${described.model.value}; effort=${described.effort.value ?? "auto"}. ` +
          `Treat this stamp as authoritative for the current turn.`
      );
      const seamMcp = sessionHasSeamMcp(this.router.reuseMcpServers(record.id));
      const seamFences = true; // live user-turn loop runs emitClosedFence
      const canAuthorChoice =
        Boolean(msg.authorId) &&
        !isRestrictedParticipant(
          msg.authorId,
          this.config.SEAM_PARTICIPANT_USER_IDS,
          this.config.SEAM_CONFIG_ADMIN_USER_IDS
        );
      extraRules.push(
        ...choiceAuthoringRules({ fence: seamFences && canAuthorChoice, mcp: seamMcp && canAuthorChoice })
      );
      // Add local time and a valid gap from the last update to the new preamble.
      // Resume prompts bypass it; gaps of one second or less are omitted.
      const nowMs = Date.now();
      const lastTurnMs = Date.parse(record.updatedUtc ?? "");
      let promptText = humanResume ? msg.text : withHarnessPreamble(msg.text, extraRules, speaker, {
        inboxAwareness: this.config.SEAM_INBOX_PREAMBLE_ENABLED,
        seamMcp,
        hostTools: areHostToolsEnabled(this.config, record.parentRef ?? undefined),
        seamFences,
        fenceInstructions: this.fences.instructions,
        pluginToolInstructions: this.plugins.mcp.list({ threadId: record.channelRef, parentId: record.parentRef ?? undefined, platform: record.platform }).map(tool => tool.instruction),
        localTime: formatLocalTime(nowMs),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(Number.isFinite(lastTurnMs) && nowMs - lastTurnMs > 1000
          ? { sinceLastTurn: formatCoarseDuration(nowMs - lastTurnMs) }
          : {}),
      });
      let promptAttachments = msg.attachments;
      const activeProfile = this.router.getProfile(described.agent.value, described.location.value);
      if (
        activeProfile?.restrictDiscordAccess &&
        msg.attachments &&
        msg.attachments.length > 0
      ) {
        const cwd = effectiveCwd;
        const pathLines: string[] = [];
        for (const a of msg.attachments) {
          if (isVoiceNoteAttachment(a)) continue;
          try {
            const res = await fetch(a.url);
            if (!res.ok) throw new Error(`download ${res.status} ${res.statusText}`);
            const buf = Buffer.from(await res.arrayBuffer());
            const { path: written } = await this.writeAttachmentToHost(
              described.location.value,
              cwd,
              a.filename,
              buf
            );
            pathLines.push(`- \`${a.filename}\` → \`${written}\``);
          } catch (err) {
            this.logger.warn(
              { err, filename: a.filename },
              "failed to write attachment to restricted agent; falling back to skipping"
            );
            pathLines.push(`- \`${a.filename}\` — could not be transferred to the agent host`);
          }
        }
        if (pathLines.length > 0) {
          const hint =
            `\n\n_The following file${pathLines.length === 1 ? " was" : "s were"} ` +
            `uploaded and saved to the agent's filesystem:_\n${pathLines.join("\n")}`;
          promptText = promptText ? `${promptText}${hint}` : hint.trimStart();
        }
        promptAttachments = undefined; // already on disk; no ACP attachment blocks
      } else if (
        !activeProfile?.restrictDiscordAccess &&
        msg.attachments &&
        msg.attachments.length > 0
      ) {
        // Model vision mode and advertised transport support govern inline images.
        // Stage non-inline files on the agent host, including images in tool/none modes.
        const selectedModel = described.model.value;
        const visionMode = this.modelCatalog.model(
          { agentId: described.agent.value, location: described.location.value },
          selectedModel
        )?.visionMode;
        const promptCapabilities = activeRuntime.getPromptCapabilities();
        const visionRouting = resolveModelVisionRouting(
          promptCapabilities?.image,
          visionMode
        );
        const { inline, hint } = await this.partitionAndStageAttachments(
          msg.attachments,
          visionRouting.agentHasVision,
          visionRouting.viaTool,
          record.id,
          (filename, bytes) => this.writeAttachmentToHost(
                described.location.value,
                effectiveCwd,
                filename,
                bytes
              ).then((result) => result.path),
          promptCapabilities?.embeddedContext
        );
        if (hint) promptText = promptText ? `${promptText}${hint}` : hint.trimStart();
        promptAttachments = inline.length > 0 ? withoutVoiceNotes(inline) : undefined;
        if (promptAttachments && promptAttachments.length === 0) promptAttachments = undefined;
      }

      if (promptAttachments && promptAttachments.length > 0) {
        promptAttachments = withoutVoiceNotes(promptAttachments);
        if (promptAttachments.length === 0) promptAttachments = undefined;
      }

      if (voiceNoteText) promptText = promptText ? `${promptText}\n\n${voiceNoteText}` : voiceNoteText;

      // Owned attempts use recorded-session recovery or rethrow.
      // The fallback resets lost sessions and keeps session IDs on connection loss.
      let result: PromptOutcome | "timeout";
      let submissionEvidence: SubmissionEvidence | undefined;
      try {
        await waitForHost();
        this.assertQueueFence(queueFence);
        if (humanAttempt) {
          const beforePromptRefusal = humanRefusal();
          if (beforePromptRefusal) throw beforePromptRefusal;
          this.store.turnAttempts.startPrompt(humanAttempt);
          submissionEvidence = this.beginSubmissionEvidence(humanAttempt);
          if (scheduledAttempt) this.scheduledActivity?.phase(scheduledAttempt.id, "provider");
          humanPromptSubmitted = true;
          // SQL owns this phase. The file is a recoverable inventory projection.
          await patchLiveMarker(this.config.DATA_DIR, liveMarkerId, { promptStarted: true });
          const afterPromptRefusal = humanRefusal();
          if (afterPromptRefusal) throw afterPromptRefusal;
        }
        humanActivitySubmitted = true;
        if (!humanResume) this.plugins.turnActivity.emit({ type: "turn-started", turnId: liveMarkerId, timestampMs: Date.now(),
          binding: { agentId: described.agent.value, location: described.location.value, account: described.agent.value, sessionId: record.id } });
        result = await raceWithTimeout(
          activeRuntime.prompt(promptText, promptAttachments, {
            submissionEvidence,
            ...(humanAttempt ? {
              onRemoteRecovery: (binding: import("../../agents/agent-runtime.js").RemoteRecoveryDelegation) => {
                if (!this.store.turnAttempts.recordRemoteRecovery(humanAttempt!, {
                  ...binding,
                  location: described.location.value,
                })) {
                  throw DispatchSuspendedError.superseded(humanAttempt!.id,
                    "remote recovery binding lost inbound ownership before prompt submission");
                }
              },
              onRemoteRecoveryReleased: (binding: import("../../agents/agent-runtime.js").RemoteRecoveryDelegation) => {
                if (!this.store.turnAttempts.releaseRemoteRecovery(humanAttempt!, {
                  ...binding,
                  location: described.location.value,
                })) {
                  throw DispatchSuspendedError.superseded(humanAttempt!.id,
                    "remote recovery handback lost inbound ownership after a pre-write failure");
                }
              },
            } : {}),
          }),
          timeoutMs,
          () => activeRuntime.lastActivityAtMs,
        );
        this.assertQueueFence(queueFence);
      } catch (promptErr) {
        const resolution = resolveError(
          readErrorClassification(promptErr) ?? unclassified(described.agent.value), DEFAULT_ERROR_RULES);
        this.logger.warn({ session: record.id, resolution }, "turn recovery resolved");
        // A lost owned child uses adoption's recorded-session continuation,
        // never the unowned path below that replays the original input.
        if (humanAttempt && this.recoverActiveRemoteTurn(humanAttempt, promptErr)) return;
        if (humanAttempt) throw promptErr;
        this.assertQueueFence(queueFence);
        if (isSessionGoneError(promptErr)) {
          this.logger.warn({ session: record.id }, "session-gone on prompt; invalidating and retrying with new session");
          await this.router.invalidate(record.id, { clearAcpSession: true,
            bindingChange: { source: "Orchestrator.handleIncomingMessageInner", cause: promptErr instanceof Error ? promptErr.message : String(promptErr) } });
          this.assertQueueFence(queueFence);
          activeRuntime = await this.router.getOrStartRuntime(record);
          contextIdentity = this.contextBudgetIdentity(record, activeRuntime.getSessionInfo()?.sessionId);
          observedContextBudget = undefined;
          acpUsageReceived = false;
          activeRuntime.onEvent(eventHandler);
          result = await raceWithTimeout(
          activeRuntime.prompt(promptText, promptAttachments),
          timeoutMs,
          () => activeRuntime.lastActivityAtMs,
        );
        } else if (isConnectionClosedError(promptErr)) {
          this.logger.warn({ session: record.id }, "connection closed mid-turn; waiting for reconnect and retrying");
          await this.router.invalidate(record.id, { clearAcpSession: false });
          this.assertQueueFence(queueFence);
          activeRuntime = await this.router.getOrStartRuntime(record);
          contextIdentity = this.contextBudgetIdentity(record, activeRuntime.getSessionInfo()?.sessionId);
          observedContextBudget = undefined;
          acpUsageReceived = false;
          activeRuntime.onEvent(eventHandler);
          result = await raceWithTimeout(
          activeRuntime.prompt(promptText, promptAttachments),
          timeoutMs,
          () => activeRuntime.lastActivityAtMs,
        );
        } else {
          // Propagate other errors without multiplying the runtime's recovery budget.
          throw promptErr;
        }
      }

      // Let the ACP reader enqueue preceding notifications, then drain them
      // before completing or releasing ownership. Status writes are independent.
      if (result !== "timeout") {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await activeRuntime.idle();
      }

      completeHuman(result === "timeout" ? "turn timed out" : undefined,
        result !== "timeout" && result.cancelled === true,
        result === "timeout" ? undefined : result.stopReason);

      this.assertQueueFence(queueFence);
      cancelFlushTimer();
      // Drain the fence extractor: any final segments enter the chat
      // pipeline; an unclosed fence is emitted with a notice rather
      // than dropped.
      const tail = fenceStream.flush();
      for (const seg of tail.segments) {
        if (seg.kind === "prose") {
          if (seg.text) {
            textBuffer += seg.text;
          }
        } else if (seg.kind === "fence-open") {
          // Shouldn't appear in flush output, but handle defensively.
          await drainBuffer(true, true);
        } else {
          fenceCounter += 1;
          await this.emitClosedFence(channel, seg.fence, fenceCounter, {
            preferredRoot: effectiveCwd,
          });
          textSent = true;
        }
      }
      if (tail.unclosed && !fenceWatchdogTripped) {
        this.logger.warn(
          {
            session: record.id,
            lang: tail.unclosed.lang,
            chars: tail.unclosed.content.length,
          },
          "agent ended turn with an unclosed code fence; emitting partial"
        );
        // Drain any prose preceding the unclosed fence first.
        await drainBuffer(true, true);
        fenceCounter += 1;
        await this.emitClosedFence(channel, tail.unclosed, fenceCounter, {
          preferredRoot: effectiveCwd,
          notice: "_(fence was not closed by the agent)_",
        });
        textSent = true;
      }
      await flushChunks(true);

      const turnOk =
        result !== "timeout" && !(result as { cancelled?: boolean }).cancelled;
      if (turnOk && humanAttempt && this.preparedReplyAudio(humanAttempt.id)) {
        const recorded = this.store.turnAttempts.get(humanAttempt.id)?.deliveryPayload;
        await this.sendTerminalAttemptDelivery(humanAttempt.id, channel, recorded ?? { kind: "message", text: "" });
        textSent = true;
      }
      if (turnOk && shouldAttachCompletedTurnVoice(voiceConsoleBound)) {
        await this.maybeSpeakTurn({
          channel,
          threadId: channel.id,
          prose: selectSpokenProse({
            all: spokenProse,
            afterLastTool: spokenAfterLastTool,
            sawTool,
          }),
          alreadyHadAudio: agentAudioSent || Boolean(humanAttempt && this.preparedReplyAudio(humanAttempt.id)),
        });
      }

      this.logger.info(
        {
          session: record.id,
          totalMs: Date.now() - turnStartedAt,
          ttftMs:
            firstChunkAt !== undefined ? firstChunkAt - turnStartedAt : null,
          chars: totalAgentChars,
          fenceFiles: fenceCounter,
        },
        "turn timing"
      );

      const rejectedAttachments = [
        ...downloadRejected,
        ...(result !== "timeout" ? result.rejectedAttachments ?? [] : []),
      ];
      if (rejectedAttachments.length > 0) {
        const lines = rejectedAttachments
          .map((r) => `• \`${r.filename}\` — ${r.reason}`)
          .join("\n");
        await wrapUpStep("rejected-attachments", () => this.adapter.sendMessage(
          channel,
          `_Some attachments were not sent to the agent:_\n${lines}`
        ));
      }

      if (!textSent && result !== "timeout" && !(result as { cancelled?: boolean }).cancelled) {
        // Turn completed but the agent produced no visible text (e.g. tools ran
        // but emitted no assistant message). Make it visible so the user isn't
        // left wondering if their message was received.
        const empty = "_Agent completed with no text response._";
        await wrapUpStep("empty-response-notice", async () => {
          if (humanAttempt && humanOutcomeOwned) {
            await this.sendTerminalAttemptDelivery(humanAttempt.id, channel, {
              kind: "message",
              text: empty,
            });
          } else {
            await this.adapter.sendMessage(channel, empty);
          }
        });
      }
      humanDelivered = result !== "timeout";

      if (result === "timeout") {
        // Guard against cancel() hanging when the agent connection is broken
        // (e.g. remote bridge restarted while a turn was in progress). Without
        // a timeout here, cancel() can await a response that never arrives and
        // the channel queue stays locked indefinitely.
        await Promise.race([
          activeRuntime.cancel(),
          new Promise<void>((r) => setTimeout(r, 5_000)),
        ]);
        await this.router.invalidate(record.id, { clearAcpSession: false });
        status.setState("Timed out");
        status.setAction(`No output for ${this.config.TURN_TIMEOUT_SECONDS}s`);
      } else if (result.cancelled) {
        status.setState("Failed");
        status.setAction("Cancelled");
      } else {
        status.setState("Done");
        status.setAction(result.stopReason);
      }

      // Read available usage on the execution host.
      // Fall back to /context for Copilot if the side channel emits no usage.
      if (result !== "timeout" && !result.cancelled) {
        const location = described.location.value;
        // Every transcript belongs to its execution host.
        const hub = this.bridgeHub;
        let sideChannelEmitted = false;
        if (hub) {
          try {
            const cwd = effectiveCwd;
            const usage = await wrapUpStep("usage", async () =>
              await hub.rpc(location, "getUsage", {
                cwd, sessionId: record.acpSessionId || undefined,
                newerThanMs: turnStartedAt || undefined,
              }, described.agent.value, { timeoutMs: 15_000 }) as import("@seam/adapters").ContextUsage | null);
            // JSONL supplies model and occupancy, not context capacity.
            const selectedModel = described.model.value;
            const modelEntry = this.modelCatalog.model(
              { agentId: described.agent.value, location: described.location.value },
              selectedModel
            );
            const computedSize = modelEntry?.context.effective ?? 0;
            // Inferred transcript limits cannot override live ACP observations.
            // Only an explicitly measured side-channel limit is persisted.
            if (!acpUsageReceived && usage?.contextLimitSource === "observed" && contextIdentity &&
                usage.contextLimit !== undefined &&
                validContextUsage(usage.totalUsed, usage.contextLimit)) {
              observedContextBudget = this.recordContextBudget(
                this.contextIdentityForModel(contextIdentity, usage.model ?? contextIdentity.model),
                usage.totalUsed, usage.contextLimit, record, "session-usage"
              );
            }
            const size = observedContextBudget?.promptBudget ?? computedSize;
            if (usage && usage.totalUsed > 0) {
              status.contextUsedHighWater = usage.totalUsed;
              status.contextWindowSize = size;
              status.context = formatContextUsage(usage.totalUsed, size);
              // Keep the usage-reported model alongside the selected alias.
              if (usage.model) {
                status.resolvedModel = usage.model;
              }
              void refresh();
              sideChannelEmitted = true;
            }
          } catch (err) {
            this.logger.debug({ err }, "getUsage side-channel unavailable");
          }
        }
        if (!sideChannelEmitted && described.agent.value.startsWith("copilot")) {
          await wrapUpStep("copilot-context-probe", () => this.probeCopilotContext(activeRuntime, eventHandler, refresh));
        }

        // Observations are persisted on receipt, including interrupted turns.
        // Never persist a catalog estimate merely because it was rendered.
      }

      // agy has no native auto-compaction. If usage crossed the threshold
      // mid-turn, run the same /compact flow now before the next prompt.
      if (agyAutoCompactNeeded && result !== "timeout" && !result.cancelled) {
        try {
          await wrapUpStep("agy-auto-compact", () =>
            this.runAgyAutoCompact(record, channel, status, refresh, status.contextUsedHighWater, described));
        } catch (err) {
          this.logger.warn({ err, session: record.id }, "agy auto-compact failed");
        }
      }

      // The answer is delivered and nothing below touches the runtime, so the
      // next message starts now while the card and bookkeeping finish (#661).
      // Channel-keyed turn state is cleared first so it can't clobber the next turn's.
      if (result !== "timeout" && !result.cancelled && this.queueFenceCurrent(queueFence)) {
        this.currentSpeakerIds.delete(record.channelRef);
        this.currentAuthorIds.delete(record.channelRef);
        queueReleased = true;
        queueFence?.release?.();
      }
    } catch (err) {
      if (!this.queueFenceCurrent(queueFence)) {
        this.logger.info(
          { channel: channel.id, epoch: queueFence?.epoch },
          "discarding late work from fenced channel queue"
        );
        return;
      }
      if (humanAttempt) {
        const refusal = humanOutcomeOwned ? null : humanRefusal();
        if (refusal) throw refusal;
        if (err instanceof ReauthParked) {
          const parked = parkReauthAttempt(this.store.turnAttempts, humanAttempt.id, err.park, humanResume);
          if (parked) {
            status.setState("Waiting");
            status.setAction("provider authentication");
            await refresh(true).catch((noticeErr) => {
              this.logger.warn({ err: noticeErr, session: record.id }, "reauth status refresh failed");
            });
            await this.postReauthCard(channel.id, humanAttempt.id, err.park, err.message);
            this.logger.warn({ session: record.id, attempt: humanAttempt.id }, "turn parked for provider authentication");
            return;
          }
        }
        if (err instanceof DispatchSuspendedError) {
          if (err.suspension === "defect") this.store.turnAttempts.markStalled(humanAttempt.id, err.reason);
          throw err;
        }
        completeHuman(err instanceof Error ? err.message : String(err));
      }
      this.logger.error({ err, session: record.id }, "turn failed");
      cancelFlushTimer();
      await flushChunks();
      // Evict missing sessions so the next message opens a fresh session.
      const errMsg = err instanceof Error ? err.message : String(err);
      if (isSessionGoneError(err) && !humanAttempt) {
        this.logger.warn({ session: record.id }, "session not found on agent; invalidating runtime");
        await this.router.invalidate(record.id, { clearAcpSession: true,
          bindingChange: { source: "Orchestrator.handleIncomingMessageInner", cause: errMsg } });
      } else if (!humanAttempt && (isAgentRejectionError(err) || errMsg.includes("Prompt is too long") || isImageDimensionError(errMsg))) {
        const isPromptTooLong = errMsg.includes("Prompt is too long");
        const isImageDimension = isImageDimensionError(errMsg);
        // Preserve the ACP session ID so retries resume image-stripped history.
        const needsRepair = isPromptTooLong || isImageDimension;
        this.logger.warn(
          { session: record.id, isPromptTooLong, isImageDimension },
          "agent rejected prompt; invalidating session runtime"
        );
        await this.router.invalidate(record.id, needsRepair ? { clearAcpSession: false } : {
          clearAcpSession: true,
          bindingChange: { source: "Orchestrator.handleIncomingMessageInner", cause: errMsg },
        });

        if (needsRepair) {
          const location = described.location.value;
          const profile = this.router.getProfile(described.agent.value, location);
          const manager = profile
            ? this.sessionManagerFor(profile, described.agent.value, location)
            : undefined;
          const cwd = effectiveCwd;
          let repaired = false;

          if (manager && typeof manager.repairSession === "function" && record.acpSessionId) {
            try {
              this.logger.info(
                { session: record.id, acpSessionId: record.acpSessionId, reason: isImageDimension ? "image-dimension" : "context-size" },
                "auto-repairing session"
              );
              await manager.repairSession(cwd, record.acpSessionId);
              repaired = true;
            } catch (repairErr) {
              this.logger.error({ err: repairErr, session: record.id }, "failed to auto-repair session");
            }
          }

          if (repaired && isImageDimension) {
            await this.adapter.sendMessage(
              channel,
              "⚠️ **An image in the conversation exceeded the 2000px many-image limit.** The session was automatically repaired by stripping image payloads from the history (testing screenshots are the usual cause). You can safely retry your message now!"
            );
          } else if (repaired) {
            await this.adapter.sendMessage(
              channel,
              "⚠️ **Claude hit its context limit before auto-compacting.** The session was automatically repaired by stripping heavy base64 image payloads and rolling back the last incomplete message. You can safely retry your message now!"
            );
          } else {
            await this.adapter.sendMessage(
              channel,
              "⚠️ **Claude hit its context limit before auto-compacting.** The context grew too large in a single turn. Try running `/compact` to free up space!"
            );
          }
        }
      }
      status.setState("Failed");
      status.setAction(this.renderer.trimShort(isSessionGoneError(err) ? "Session lost — please resend your message." : errMsg, 120));
      if (humanAttempt && humanOutcomeOwned && !humanDelivered) {
        await this.adapter.sendMessage(channel, isGrokDisabled(described.agent.value, this.config.GROK_ENABLED)
          ? GROK_DISABLED_MESSAGE : `The turn failed before its response was delivered.${
          readErrorClassification(err)?.errorKind === "output_overflow" ? ` ${errMsg}` : ""
        }`);
        // A captured successful output must remain deliverable even if a
        // later Discord/status operation failed.
        humanDelivered = this.store.turnAttempts.get(humanAttempt.id)?.outcome?.status === "failed";
      }
    } finally {
      if (scheduledAttempt) this.scheduledActivity?.phase(scheduledAttempt.id, "cleanup");
      if (!this.queueFenceCurrent(queueFence) || (humanAttempt && !humanOutcomeOwned)) {
        turnFinalized = true;
        clearInterval(heartbeat);
        cancelFlushTimer();
        if (pendingRefresh) clearTimeout(pendingRefresh);
        await settleAttemptCard();
        this.currentSpeakerIds.delete(record.channelRef);
        this.currentAuthorIds.delete(record.channelRef);
        if (voiceConsoleSpeech) {
          await this.voiceConsole?.cancelVisibleTurn(voiceConsoleSpeech).catch(() => {});
          if (this.voiceConsoleSpeechByChannel.get(channel.id) === voiceConsoleSpeech) {
            this.voiceConsoleSpeechByChannel.delete(channel.id);
          }
        }
      } else {
        if (voiceConsoleSpeech) {
          await wrapUpStep("voice-console-settle", () => this.voiceConsole?.finishVisibleTurn(voiceConsoleSpeech!).catch((err) =>
            this.logger.warn(
              { err, bindingId: voiceConsoleSpeech?.bindingId, turnId: voiceConsoleSpeech?.turnId },
              "voice console visible speech settlement failed"
            )
          ) ?? Promise.resolve());
          if (this.voiceConsoleSpeechByChannel.get(channel.id) === voiceConsoleSpeech) {
            this.voiceConsoleSpeechByChannel.delete(channel.id);
          }
        }
        // The main turn is fully finalized: any further generative activity on
        // this runtime is an agent-initiated woken turn (handled in eventHandler),
        // not the in-turn backlog already drained above.
        turnFinalized = true;
        clearInterval(heartbeat);
        if (pendingRefresh) {
          clearTimeout(pendingRefresh);
          pendingRefresh = undefined;
        }
        // #71: drop the current-turn speaker id so it can never authorize a
        // config_propose on a later dispatched/scheduled turn (no human speaker).
        // Once released, the next turn may already own these channel keys.
        if (!queueReleased) {
          this.currentSpeakerIds.delete(record.channelRef);
          this.currentAuthorIds.delete(record.channelRef);
        }
        if (status.state === "Failed" && humanAttempt) freezeStatusCard();
        else void refresh(true);
        if (isSimpleCardGifTerminal(status.state)) {
          await wrapUpStep("status-gif-delete", () => deleteSimpleCardGifMessage({
            ref: gifMsg,
            deleteMessage: this.adapter.deleteMessage
              ? (ref) => this.adapter.deleteMessage!(ref)
              : undefined,
          }));
          gifMsg = undefined;
        }
        // #76: write the terminal state BEFORE removing the marker (writeDone
        // ordering). Skip if the command layer already finalized it as cancelled.
        await wrapUpStep("live-marker-finish", () => finishLiveTurn(this.config.DATA_DIR, {
          id: liveMarkerId,
          status: "completed",
          channelRef: channel.id,
          finishedUtc: new Date().toISOString(),
        }).catch((err) =>
          this.logger.warn({ err, id: liveMarkerId }, "live-turn marker finish failed")
        ));
        if (humanAttempt && humanOutcomeOwned && humanDelivered) this.store.turnAttempts.markDeliveryDone(humanAttempt.id);
        if (this.liveTurnByChannel.get(channel.id) === liveMarkerId) {
          this.liveTurnByChannel.delete(channel.id);
        }
        if (humanActivitySubmitted && (!humanAttempt || humanOutcomeOwned || this.store.turnAttempts.get(humanAttempt.id)?.state === "cancelled")) {
          this.plugins.turnActivity.emit({ type: "turn-completed", turnId: liveMarkerId, timestampMs: Date.now(),
            binding: { agentId: described.agent.value, location: described.location.value, account: described.agent.value, sessionId: record.id } });
        }
        if (wrapUpStartedAt !== undefined) {
          this.logger.info(
            { session: record.id, totalMs: Date.now() - wrapUpStartedAt, released: queueReleased, steps: wrapUpMs },
            "turn wrap-up"
          );
        }
      }
    }
  }

  /**
   * The harness-stamped speaker id (#57 D4 trust anchor) of the human turn
   * CURRENTLY processing on `channelRef`, or undefined when there is none
   * (speaker identity off, or a dispatched/scheduled turn with no human author).
   * Read by the seam-MCP config_propose lock gate (#71) — it is an id, never a
   * user-editable display name, and must be the ONLY speaker signal that gate
   * trusts.
   */
  currentSpeaker(channelRef: string): string | undefined {
    return this.currentSpeakerIds.get(channelRef);
  }

  // --- slash commands ---

  static slashGateOptions(interaction: ChatInputCommandInteraction): SlashGateOptions {
    const commandName = interaction.commandName ?? "seam";
    const group = interaction.options.getSubcommandGroup(false);
    return {
      commandName,
      group,
      scope: interaction.options.getString("scope"),
      access: getSlashCommandAccess(
        commandName,
        group,
        interaction.options.getSubcommand(true),
        (name) => interaction.options.getString(name)
      ),
    };
  }

  private static slashAccess(sub: string, options?: SlashGateOptions): SlashCommandAccess {
    return options?.access ?? getSlashCommandAccess(
      options?.commandName ?? "seam",
      options?.group ?? null,
      sub,
      (name) => name === "scope" ? options?.scope : null
    ) ?? { kind: "mutating" };
  }

  /** Read-only leaves pass; listed admins retain lock immunity. */
  static isLockedSlashRefused(
    config: Config,
    scopeChannelId: string | undefined,
    sub: string,
    invokerUserId: string,
    options?: SlashGateOptions
  ): boolean {
    if (!isChannelLocked(config, scopeChannelId)) return false;
    const access = Orchestrator.slashAccess(sub, options);
    if (access.kind === "read-only" || access.lockExempt) return false;
    return !config.SEAM_CONFIG_ADMIN_USER_IDS?.has(invokerUserId);
  }

  /**
   * Channel-preset writes from the visual editor. More privileged than a
   * thread overlay: restricted participants never; when
   * `SEAM_CONFIG_ADMIN_USER_IDS` is set, only those admins; a locked channel
   * refuses everyone except a listed config admin (same as slash).
   */
  static canEditChannelPreset(
    config: Pick<
      Config,
      "channelPresets" | "SEAM_CONFIG_ADMIN_USER_IDS" | "SEAM_PARTICIPANT_USER_IDS"
    >,
    userId: string,
    channelId: string | undefined
  ): boolean {
    if (!channelId) return false;
    if (
      isRestrictedParticipant(
        userId,
        config.SEAM_PARTICIPANT_USER_IDS,
        config.SEAM_CONFIG_ADMIN_USER_IDS
      )
    ) {
      return false;
    }
    const admins = config.SEAM_CONFIG_ADMIN_USER_IDS;
    if (admins && admins.size > 0 && !admins.has(userId)) return false;
    if (isChannelLocked(config, channelId) && !admins?.has(userId)) return false;
    return true;
  }

  /** Participants may read and control their own turn, but not configure. */
  static isParticipantSlashRefused(
    config: Pick<Config, "SEAM_PARTICIPANT_USER_IDS" | "SEAM_CONFIG_ADMIN_USER_IDS">,
    sub: string,
    invokerUserId: string,
    options?: SlashGateOptions
  ): boolean {
    if (
      !isRestrictedParticipant(
        invokerUserId,
        config.SEAM_PARTICIPANT_USER_IDS,
        config.SEAM_CONFIG_ADMIN_USER_IDS
      )
    ) {
      return false;
    }
    const access = Orchestrator.slashAccess(sub, options);
    return access.kind === "mutating" && !access.participantAllowed;
  }

  private slashAccessRefusal(
    interaction: ChatInputCommandInteraction | MessageComponentInteraction | ModalSubmitInteraction,
    access: SlashCommandAccess
  ): string | undefined {
    const channel = interaction.channel;
    const scope = channel?.isThread() ? channel.parentId ?? undefined : interaction.channelId ?? undefined;
    const options = { access };
    if (Orchestrator.isParticipantSlashRefused(this.config, "", interaction.user.id, options)) {
      return PARTICIPANT_CONFIG_REFUSAL;
    }
    if (Orchestrator.isLockedSlashRefused(this.config, scope, "", interaction.user.id, options)) {
      return "🔒 This channel is locked — its configuration can't be changed.";
    }
    return undefined;
  }

  /**
   * `/seam config init` must refuse while the thread is detached (#80 D8).
   * Do not silently clear the flag or bind. Extracted so tests can assert
   * the gate without standing up the slash handler.
   */
  static isInitRefusedWhileDetached(
    config: Pick<Config, "threadPresets">,
    threadId: string | undefined
  ): boolean {
    return isThreadDetached(config, threadId);
  }

  /**
   * #174: gate + track. Refusing keeps NEW commands out; tracking is what
   * covers the one admitted a millisecond earlier, which is otherwise in no
   * queue, no turn and no continuation — invisible to the barrier, and free to
   * be mid-await over the store when it closes.
   */
  async handleSlashInteraction(interaction: ChatInputCommandInteraction): Promise<void> {
    const group = interaction.options.getSubcommandGroup(false);
    const leaf = interaction.options.getSubcommand(true);
    const mode = this.plugins.slash.get(interaction.commandName ?? "seam", group, leaf)?.acknowledgement
      ?? getSlashAcknowledgement(interaction.commandName ?? "seam", group, leaf) ?? "ephemeral";
    return runAcknowledged(acknowledgeInteraction(interaction, mode), () => this.runInbound(
      "slash",
      () => this.handleSlashInteractionInner(interaction),
      async () => {
        await replyToInteraction(interaction, {
            content: "♻️ Restarting — that command was not run. Try again in a moment.",
            flags: MessageFlags.Ephemeral,
          })
          .catch(() => {});
      }
    ));
  }

  private async handleSlashInteractionInner(
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    const sub = interaction.options.getSubcommand(true);
    const slashGroup = interaction.options.getSubcommandGroup(false);
    const slashOpts = Orchestrator.slashGateOptions(interaction);
    await this.loadPlugins();
    const contribution = this.plugins.slash.get(interaction.commandName ?? "seam", slashGroup, sub);
    if (contribution) slashOpts.access = typeof contribution.access === "function"
      ? contribution.access(name => interaction.options.getString(name)) : contribution.access;
    // Mutation checks precede handlers; read-only access does not bypass admin checks.
    const refusal = this.slashAccessRefusal(interaction, slashOpts.access ?? { kind: "mutating" });
    if (refusal) {
      await replyToInteraction(interaction, { content: refusal, flags: MessageFlags.Ephemeral });
      return;
    }
    if (contribution) {
      const admins = this.config.SEAM_CONFIG_ADMIN_USER_IDS;
      if (contribution.authorization === "config-admin" && admins && !admins.has(interaction.user.id)) {
        await replyToInteraction(interaction, { content: "This command requires a config admin.", flags: MessageFlags.Ephemeral });
        return;
      }
      const invocation: SlashDispatchInvocation = {
        cardReply: browserReplyFromInteraction(interaction),
        threadId: interaction.channelId ?? "",
        parentId: this.channelRefFromInteraction(interaction)?.parentId,
        actor: Object.freeze({ id: interaction.user.id, name: interaction.user.displayName ?? interaction.user.username }),
        string: name => interaction.options.getString(name),
        boolean: name => interaction.options.getBoolean(name),
        acknowledge: mode => acknowledgeInteraction(interaction, mode),
        reply: view => replyToInteraction(interaction, view as Parameters<typeof replyToInteraction>[1]),
      };
      if (slashGroup === "schedule") this.scheduleUi.bind(invocation, interaction);
      if (slashGroup === "config") this.configUi.bind(invocation, interaction);
      if (slashGroup === "preset") this.presetsUi.bind(invocation, interaction);
      if (await this.plugins.slash.dispatch(interaction.commandName ?? "seam", slashGroup, sub, Object.freeze(invocation))) return;
    }
    if (interaction.options.getSubcommandGroup(false) === "upload") {
      const admins = this.config.SEAM_CONFIG_ADMIN_USER_IDS;
      if (!admins?.has(interaction.user.id)) {
        await replyToInteraction(interaction, {
          content: "🔒 `/seamadmin upload` is admin-only.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
    }
    if (slashGroup === "bridge" || slashGroup === "debug") {
      if (isBridgeAdminRefused(this.config, interaction.user.id)) {
        this.logger.warn(
          { speakerId: interaction.user.id, group: slashGroup, sub },
          "bridge/debug refused"
        );
        await replyToInteraction(interaction, {
          content: BRIDGE_ADMIN_REFUSAL,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
    }
    if (slashGroup === "voice") {
      if (isThreadVoiceAdminRefused(this.config, interaction.user.id)) {
        await replyToInteraction(interaction, {
          content: THREAD_VOICE_ADMIN_REFUSAL,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      return this.cmdThreadVoice(interaction);
    }
    if (slashGroup === "catalog") {
      return this.cmdCatalogRefresh(interaction);
    }
    if (slashGroup === "models") return this.cmdModels(interaction);
    if (slashGroup === "restrictions") {
      return this.cmdAgentChannelRestrictions(interaction);
    }
    if (interaction.options.getSubcommandGroup(false) === "project") {
      return this.cmdProject(interaction);
    }
    if (interaction.options.getSubcommandGroup(false) === "upload") {
      switch (interaction.options.getSubcommand(true)) {
        case "pull":
          return this.cmdUploadPull(interaction);
        case "push":
          return this.cmdUploadPush(interaction);
        case "secret":
          return this.cmdUploadSecret(interaction);
      }
    }
    if (interaction.options.getSubcommandGroup(false) === "bridge") {
      if (sub === "restart") return this.cmdBridgeRestart(interaction);
      return handleBridgeSlash(interaction, {
        config: this.config,
        mutation: this.configMutation,
        hub: this.bridgeHub,
        logger: this.logger,
        publicWsUrl:
          this.bridgeHub?.publicWsUrl() ?? `ws://127.0.0.1:${this.config.HEALTH_PORT}/bridge`,
      });
    }
    if (interaction.options.getSubcommandGroup(false) === "debug") {
      if (sub === "work") return this.cmdScheduledWork(interaction);
      return handleDebugSlash(interaction, {
        hub: this.bridgeHub,
        logger: this.logger,
        playSpikeOgg: async () => {
          const a = this.adapter as DiscordAdapter;
          if (typeof a.playSpikeOgg !== "function") {
            return "Voice spike is not available on this adapter.";
          }
          return a.playSpikeOgg();
        },
        playSpikeCapture: async (userId, hooks) => {
          const a = this.adapter as DiscordAdapter;
          if (typeof a.playSpikeCapture !== "function") {
            return { text: "Voice capture is not available on this adapter." };
          }
          return a.playSpikeCapture(userId, hooks);
        },
        playSpikeLiveRoundTrip: async (userId, hooks) => {
          const a = this.adapter as DiscordAdapter;
          if (typeof a.playSpikeLiveRoundTrip !== "function") {
            return { text: "Voice live round-trip is not available on this adapter." };
          }
          return a.playSpikeLiveRoundTrip(userId, hooks);
        },
      });
    }
    if (interaction.options.getSubcommandGroup(false) === "info") {
      switch (interaction.options.getSubcommand(true)) {
        case "whoami":
          return this.cmdWhoami(interaction);
        case "avatar":
          return this.cmdAvatar(interaction);
        case "help":
          return this.cmdHelp(interaction);
        case "repos":
          return this.cmdRepos(interaction);
      }
    }
    if (interaction.options.getSubcommandGroup(false) === "config") {
      switch (interaction.options.getSubcommand(true)) {
        case "model":
          return this.cmdModel(interaction);
        case "effort":
          return this.cmdEffort(interaction);
        case "agent":
          return this.cmdAgent(interaction);
        case "role":
          return this.cmdRole(interaction);
        case "mode":
          return this.cmdMode(interaction);
        case "repo":
          return this.cmdRepo(interaction);
        case "tools":
          return this.cmdTools(interaction);
        case "approve":
          return this.cmdApprove(interaction);
        case "reset":
          return this.cmdReset(interaction);
        case "init":
          return this.cmdInit(interaction);
        case "detach":
          return this.cmdDetach(interaction);
        case "tts":
          return this.cmdTts(interaction);
      }
    }
    switch (sub) {
      case "new":
        return this.cmdNew(interaction);
      case "cancel":
        return this.cmdCancel(interaction);
      case "steer":
        return this.cmdSteer(interaction);
      case "queue":
        return this.cmdQueue(interaction);
      case "interrupt":
        return this.cmdInterrupt(interaction);
      case "workflows":
        return this.cmdWorkflows(interaction);
      case "rebuild":
        return this.cmdRebuild(interaction);
      case "compact-thread":
        return this.cmdCompactThread(interaction);
      case "recover":
        return this.cmdRecover(interaction);
      case "canary":
        return this.cmdCanary(interaction);
      default:
        await replyToInteraction(interaction, {
          content: `Unknown subcommand: ${sub}`,
          flags: MessageFlags.Ephemeral,
        });
    }
  }

  private async probeCopilotContext(
    runtime: AgentRuntime,
    realHandler: AgentEventHandler,
    refresh: () => void
  ): Promise<void> {
    let captured = "";
    runtime.onEvent(async (event) => {
      if (event.kind === "submission-evidence") return;
      if (event.kind === "agent-text") {
        captured += event.text;
        return;
      }
      await realHandler(event);
    });
    try {
      await Promise.race([
        runtime.prompt("/context"),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("/context probe timed out")), 5_000)
        ),
      ]);
      const m = captured.match(
        /(\d+(?:\.\d+)?)k\s*\/\s*(\d+(?:\.\d+)?)k\s*tokens/i
      );
      if (m) {
        const used = Math.round(parseFloat(m[1]!) * 1000);
        const size = Math.round(parseFloat(m[2]!) * 1000);
        if (size > 0) {
          await realHandler({ kind: "usage-update", used, size });
          refresh();
        }
      }
    } catch (err) {
      this.logger.warn({ err }, "copilot /context probe failed");
    } finally {
      runtime.onEvent(realHandler);
    }
  }

  private sessionManagerFor(
    profile: AgentAdapter,
    agentId: string,
    location: string
  ): ISessionManager {
    return remoteSessionManager(this.bridgeHub, location, agentId, {
      history: !!profile.sessionManager?.getHistory || !!profile.sessionManager?.getHistoryPath,
      repair: !!profile.sessionManager?.repairSession,
    });
  }

  /** Generic compaction policy over the operational catalog: use the available
   *  model with the largest effective context, preferring the declared default
   *  on ties. Provider ids and model slugs never enter the decision. */
  private compactionModelFor(agentId: string, location: string): string {
    let selected: ReturnType<ModelCatalogService["model"]> = null;
    let selectedWindow = -1;
    for (const model of this.modelCatalog.models({ agentId, location }, { includeHidden: true })) {
      if (model.availability !== "available" || model.lifecycle === "retired") continue;
      const window = model.context.effective ?? model.context.maximum ?? model.context.native ?? 0;
      if (
        !selected ||
        window > selectedWindow ||
        (window === selectedWindow && model.default && !selected.default)
      ) {
        selected = model;
        selectedWindow = window;
      }
    }
    return selected?.id ?? "";
  }

  private compactionWindowFor(agentId: string, location: string, modelId: string): number {
    const model = this.modelCatalog.model({ agentId, location }, modelId);
    return model?.context.effective ?? model?.context.maximum ?? model?.context.native ?? 200_000;
  }

  /** End-of-turn auto-compaction for agy. Mirrors the manual /compact flow
   *  (read transcript → summarize → seed the summary into a NEW session and bind
   *  the thread to it) but runs unattended when usage crosses
   *  AGY_AUTO_COMPACT_THRESHOLD. The original session is preserved. */
  private async runAgyAutoCompact(
    record: SessionRecord,
    channel: ChannelRef,
    status: TurnStatus,
    refresh: (force?: boolean) => Promise<void>,
    tokensBefore: number,
    described = this.router.describeConfig(record)
  ): Promise<void> {
    const { value: agentId } = described.agent;
    const location = described.location.value;
    const profile = this.router.getProfile(agentId, location);
    const manager = profile
      ? this.sessionManagerFor(profile, agentId, location)
      : undefined;
    if (!profile || !manager?.getTranscript) {
      this.logger.debug({ agent: agentId }, "auto-compact skipped: missing manager methods");
      return;
    }
    // #308: protects unattended auto-compaction from reusing a barred agent;
    // deleting it lets an internal follow-up run outside the channel rule.
    this.router.assertAgentAllowedForRecord(record, profile.id);

    status.setState("Working");
    status.setAction("Auto-compacting context…");
    await refresh(true);

    const compactStartedAt = Date.now();
    const thresholdPct = Math.round(this.config.AGY_AUTO_COMPACT_THRESHOLD * 100);

    // Status card so a queued follow-up message has context for why it's waiting.
    const inProgressPanel: StructuredPanel = {
      color: 0xe67e22,
      title: "🗜️ Auto-Compacting Context",
      fields: [
        { name: "Trigger", value: `≥ ${thresholdPct}% used`, inline: true },
        { name: "Before", value: fmtTokens(tokensBefore), inline: true },
        { name: "Status", value: "Generating summary…", inline: true },
      ],
    };
    let cardRef: MessageRef | undefined;
    try {
      if (this.adapter.sendPanel) {
        cardRef = await this.adapter.sendPanel(channel, inProgressPanel);
      } else {
        cardRef = await this.adapter.sendMessage(channel, serializePanelText(inProgressPanel));
      }
    } catch { /* best-effort — don't block compaction on a failed card send */ }

    const cwd = described.cwd.value;
    if (!this.compactionModelFor(agentId, location)) {
      this.logger.warn({ agent: agentId }, "auto-compact: no compaction model configured");
      return;
    }

    let built: { seed: string; keptTurns: number; summarizedTurns: number; pinnedCount: number } | null = null;
    try {
      built = await this.buildDefaultCompactionSeed({
        bindingThread: channel,
        profile,
        manager,
        agentId,
        location,
        cwd,
        sessionId: record.acpSessionId,
        restrictionChannelId: record.parentRef ?? record.channelRef,
      });
    } catch (err) {
      this.logger.warn({ err, session: record.id }, "auto-compact: seed build failed");
      return;
    }
    if (!built) {
      this.logger.warn({ session: record.id }, "auto-compact: nothing to compact");
      return;
    }

    // Non-destructive: seed a new resumable session and bind the thread to it
    // (the original session is preserved on disk).
    const acNewId = await this.seedNewSession({
      profile, restrictionChannelId: record.parentRef ?? record.channelRef, cwd,
      location,
      sessionId: record.id,
      model: described.model.value,
      ...(described.effort.value ? { effort: described.effort.value } : {}),
      summary: built.seed,
    });
    record.acpSessionId = acNewId; // keep the in-memory record in sync (see getOrStartRuntime)
    this.store.upsert({ ...record, updatedUtc: new Date().toISOString() }, {
      source: "Orchestrator.runAgyAutoCompact", cause: "attach auto-compacted provider session",
    });
    await this.router.invalidate(record.id, { clearAcpSession: false });

    const elapsedSec = Math.round((Date.now() - compactStartedAt) / 1000);
    const summaryText = built.seed;
    // Rough estimate — 4 chars per token. The next real turn will replace this
    // with an authoritative usage_update reading.
    const tokensAfterEst = Math.ceil(summaryText.length / 4);
    const completedPanel: StructuredPanel = {
      color: 0x57f287,
      title: "✅ Compaction Complete",
      fields: [
        { name: "Before", value: fmtTokens(tokensBefore), inline: true },
        { name: "After (~)", value: fmtTokens(tokensAfterEst), inline: true },
        { name: "Duration", value: `${elapsedSec}s`, inline: true },
      ],
    };
    try {
      if (cardRef && this.adapter.editPanel) {
        await this.adapter.editPanel(cardRef, completedPanel);
      } else if (cardRef && this.adapter.editMessage) {
        await this.adapter.editMessage(cardRef, serializePanelText(completedPanel));
      } else {
        await this.adapter.sendMessage(channel, serializePanelText(completedPanel));
      }
    } catch { /* best-effort */ }
  }

  private recordStdoutFallback(attempt: TurnAttempt, code: string): void {
    try {
      if (!this.store.turnAttempts.recordStdoutFallback(attempt, code)) {
        this.logger.warn({ attemptId: attempt.id, code }, "stdout fallback evidence not recorded: attempt no longer current");
      }
    } catch (err) {
      // Refuse only the evidence write on storage failure, never the successful
      // fallback answer (#545). Report uncertainty rather than claiming a save.
      this.logger.warn({ err, attemptId: attempt.id, code }, "stdout fallback evidence could not be persisted");
    }
  }

  private beginSubmissionEvidence(attempt: TurnAttempt): SubmissionEvidence {
    const evidence = newSubmissionEvidence(attempt.acpSessionId);
    this.recordSubmissionEvidence(attempt, evidence);
    return evidence;
  }

  private recordSubmissionEvidence(attempt: TurnAttempt, evidence: SubmissionEvidence): void {
    try {
      if (!this.store.turnAttempts.recordSubmission(attempt, evidence)) {
        this.logger.warn({ attemptId: attempt.id, submissionId: evidence.id }, "submission evidence not recorded: obsolete snapshot or owner");
      }
    } catch {
      // Refuse only this evidence write. No provider content in diagnostics;
      // a telemetry outage must not create a failed turn or an extra retry.
      this.logger.warn({ attemptId: attempt.id, submissionId: evidence.id }, "submission evidence could not be persisted");
    }
  }

  /**
   * Run one agent turn **programmatically** — no Discord user message behind
   * it. The single primitive every non-user-initiated turn goes through.
   *
   * `target` is the thread or session the turn belongs to. It may be `null`
   * for profile-driven isolated runs that have no thread at all (the
   * compaction fan-out), in which case `opts.profile` is required.
   *
   * Never throws for turn-level failures: start/session/prompt errors come
   * back as `{ error, cause }` with whatever text was captured before the
   * failure. Callers that need the *original* error (compaction stages do)
   * rethrow `result.cause`.
   *
   * ⚠️ `session: "live"` reuses the target's persistent runtime and calls
   * `runtime.onEvent()`, which **replaces** the single handler an in-flight
   * live turn installed. It is safe only when no user turn is running on that
   * thread. Nothing calls it yet; report-back correlation (#20) is what will,
   * and multiplexing the handler is that issue's problem to solve.
   */
  async injectTurn(
    target: InjectTarget | null,
    prompt: string,
    opts: InjectTurnOptions
  ): Promise<InjectTurnResult> {
    const correlation = opts.correlationId
      ? { correlationId: opts.correlationId }
      : {};
    const logger = this.logger.child({ ...(opts.logContext ?? {}), ...correlation });
    const settlementId = typeof opts.logContext?.dispatch === "string"
      ? opts.logContext.dispatch
      : opts.correlationId ?? (target && isSessionRecord(target) ? target.channelRef : "inject-turn");

    // Agent-emitted files go to the explicit route, else to the target when
    // it's a chat thread. No route ⇒ files are dropped.
    const outputTo: ChannelRef | undefined =
      opts.outputTo ?? (target && !isSessionRecord(target) ? target : undefined);

    let text = "";
    let audioSent = false;
    let budgetIdentity: ContextBudgetIdentity | undefined;
    let budgetRecord: SessionRecord | undefined;
    const handler: AgentEventHandler = async (event) => {
      if (opts.lifecycle && !opts.lifecycle.isCurrent()) return;
      if (event.kind === "submission-evidence") {
        opts.lifecycle?.onSubmissionEvidence?.(event.evidence);
        return;
      }
      if (event.kind === "agy-stdout-fallback") opts.lifecycle?.onStdoutFallback?.(event.code);
      if (event.kind === "model-changed" && budgetIdentity) {
        budgetIdentity = this.contextIdentityForModel(budgetIdentity, event.modelId);
      }
      if (event.kind === "usage-update" && budgetIdentity && validContextUsage(event.used, event.size)) {
        this.recordContextBudget(budgetIdentity, event.used, event.size, budgetRecord);
      }
      opts.noteActivity?.();
      if (event.kind === "notice" && event.severity === "error" && outputTo) {
        await this.adapter.sendMessage(outputTo, `❗ ${formatAgentNotice(event)}`);
      }
      if (event.kind === "agent-text") {
        text += event.text;
      } else if (event.kind === "agent-file") {
        try {
          if (outputTo && this.adapter.sendFile) {
            const data = event.base64
              ? Buffer.from(event.data, "base64")
              : Buffer.from(event.data, "utf8");
            await this.adapter.sendFile(outputTo, {
              data,
              filename: event.filename,
              mimeType: event.mimeType,
            });
            if (event.mimeType.toLowerCase().startsWith("audio/")) audioSent = true;
          }
        } catch (err) {
          logger.warn({ err }, "injectTurn: forward agent file failed");
        }
      }
      await opts.onEvent?.(event);
    };

    const attachments =
      opts.attachments && opts.attachments.length > 0 ? opts.attachments : undefined;
    const activityTurnId = typeof opts.logContext?.dispatch === "string" ? opts.logContext.dispatch : randomUUID();
    let activityBinding: TurnBinding | undefined;
    let activitySubmitted = false;
    const settle = (result: InjectTurnResult): InjectTurnResult => {
      if (audioSent) result.audioSent = true;
      if (activitySubmitted && activityBinding) this.plugins.turnActivity.emit({ type: "turn-completed", turnId: activityTurnId, timestampMs: Date.now(), binding: activityBinding });
      activitySubmitted = false;
      opts.lifecycle?.onOutcome(result);
      return result;
    };
    const acquire = <T>(operation: () => Promise<T>): Promise<T> =>
      opts.lifecycle?.acquire ? opts.lifecycle.acquire(operation) : operation();
    const waitForHost = (location: string, agentId = activityBinding?.agentId): Promise<void> => this.waitForTurnHost(
      typeof opts.logContext?.dispatch === "string" ? opts.logContext.dispatch
        : opts.correlationId ?? (target && isSessionRecord(target) ? target.id : activityTurnId),
      location, undefined, outputTo
        ? async () => { await this.adapter.sendMessage(outputTo, "Reconnecting to session…"); }
        : undefined,
      undefined, agentId,
    );
    const runPrompt = async (rt: AgentRuntime): Promise<PromptOutcome | "timeout"> => {
      if (activityBinding) await waitForHost(activityBinding.location);
      const submissionEvidence = opts.lifecycle?.beforePrompt();
      activitySubmitted = true;
      if (activityBinding && !opts.resumeSessionId) this.plugins.turnActivity.emit({ type: "turn-started", turnId: activityTurnId, timestampMs: Date.now(), binding: activityBinding });
      // Provider-generated ACP ids do not encode isolation; retain its scope
      // in the recovery directive. Rung 1 continues the same live session.
      const promptOptions = { ...(opts.jsonSchema ? { jsonSchema: opts.jsonSchema } : {}),
        ...(submissionEvidence ? { submissionEvidence } : {}),
        ...(opts.lifecycle?.onRemoteRecovery
          ? {
              onRemoteRecovery: opts.lifecycle.onRemoteRecovery,
              ...(opts.lifecycle.onRemoteRecoveryReleased
                ? { onRemoteRecoveryReleased: opts.lifecycle.onRemoteRecoveryReleased }
                : {}),
            }
          : {}),
        recoveryScope: opts.session === "isolated" ? "ephemeral" as const : "conversation" as const };
      opts.noteActivity?.();
      return opts.timeoutMs === undefined
        ? await rt.prompt(prompt, attachments, promptOptions)
        : await raceWithTimeout(
            rt.prompt(prompt, attachments, promptOptions),
            opts.timeoutMs,
            () => rt.lastActivityAtMs,
          );
    };

    if (opts.session === "isolated") {
      const profile = opts.profile ?? this.profileForTarget(target);
      if (!profile) {
        return { text, error: "injectTurn: no agent profile for target", ...correlation };
      }
      const restrictionChannelId = target
        ? isSessionRecord(target)
          ? target.parentRef ?? target.channelRef
          : target.parentId ?? target.id
        : opts.restrictionChannelId;
      // #308: protects target-less isolated runs (ingest/compaction) as well as
      // session targets; deleting it lets an explicit profile bypass the router.
      try {
        this.router.assertAgentAllowedForChannel(profile.id, restrictionChannelId);
      } catch (err) {
        return settle({
          text,
          error: err instanceof Error ? err.message : String(err),
          cause: err,
          ...correlation,
        });
      }
      const cwd =
        opts.cwd ??
        (target && isSessionRecord(target) ? this.effectiveCwd(target) : undefined) ??
        this.config.REPOS_ROOT;
      const location = opts.location
        ?? (target && isSessionRecord(target)
          ? this.router.describeConfig(target).location?.value
            ?? resolveThreadLocation(this.config, target.channelRef)
          : LOCAL_LOCATION);
      const binding = { agentId: profile.id, location };
      activityBinding = { ...binding, account: profile.id };
      const requestedModel = opts.model
        ?? this.modelCatalog.model(binding, "default")?.id
        ?? "default";
      const selection = this.modelCatalog.resolve(binding, {
        model: requestedModel,
        effort: opts.effort,
      });
      let rt: AgentRuntime | undefined;
      let sessionId: string | undefined;
      // Location selects both catalog and execution bridge. Callers that
      // already passed a spawn plan keep it; otherwise this shared planner
      // routes local and remote alike; direct profile.spawn is not a fallback.
      let spawnFn = opts.spawnFn;
      let mcpServers = opts.mcpServers ?? [];
      try {
        await waitForHost(location);
        if (!spawnFn) {
          const launch = this.launchForLocation({
            profile,
            location,
            cwd,
            startupRecovery: opts.lifecycle?.startupRecovery,
            model: selection.raw.model,
            ...(selection.raw.effort ? { effort: selection.raw.effort } : {}),
            mcpServers,
            sessionId: (target && isSessionRecord(target) ? target.id : undefined)
              ?? restrictionChannelId
              ?? `isolated:${profile.id}`,
            thread: target ? (isSessionRecord(target)
              ? { platform: target.platform, id: target.channelRef, parentId: target.parentRef ?? undefined }
              : target) : opts.bindingThread,
          });
          spawnFn = launch.spawnFn;
          mcpServers = launch.mcpServers;
        }
      } catch (err) {
        if (err instanceof DispatchSuspendedError) throw err;
        return settle({ text, error: err instanceof Error ? err.message : String(err), cause: err, ...correlation });
      }
      try {
        rt = new AgentRuntime({
          profile,
          logger,
          ...this.router.permissionOptions(target
            ? isSessionRecord(target) ? target : this.store.getByChannel(target.platform, target.id)
              ?? this.store.get(makeSessionId(target.platform, target.id)) ?? undefined
            : undefined),
          mcpServers,
          // #487: isolated schedules/dispatches bypass SessionRouter's runtime
          // construction, but must consult the same child-owning bridge too.
          bridgeHealth: this.bridgeHub?.get(location)?.mux,
          ...(selection.model ? { effortDescriptor: selection.model.effort } : {}),
          spawnFn,
        });
        await acquire(() => rt!.start());
        opts.lifecycle?.onRuntime?.(rt.getProcessId?.(), rt.getProviderIdentity?.());
        if (opts.resumeSessionId) {
          const recordedSessionId = opts.resumeSessionId;
          if (opts.lifecycle && !rt.supportsSessionLoad?.()) {
            throw DispatchSuspendedError.defect(opts.logContext?.dispatch as string ?? "unknown",
              "the provider does not support session/load, so this turn cannot be reattached");
          }
          // #76: resume against the recorded session, never newSession().
          await acquire(() => this.retireUnownedSessionSlots(location,
            recordedSessionId, profile.id, () => {
              if (opts.lifecycle?.isCurrent && !opts.lifecycle.isCurrent()) {
                throw DispatchSuspendedError.superseded(opts.logContext?.dispatch as string ?? recordedSessionId,
                  "another attempt owns this acquisition");
              }
            }));
          await acquire(() => rt!.loadSession({
            sessionId: recordedSessionId,
            cwd,
            model: selection.raw.model,
            ...(selection.raw.effort ? { effort: selection.raw.effort } : {}),
            ...((opts.strictModel || opts.lifecycle) ? { strictModel: true } : {}),
          }));
          sessionId = opts.resumeSessionId;
        } else {
          const info = await acquire(() => rt!.newSession({
            cwd,
            model: selection.raw.model,
            ...(selection.raw.effort ? { effort: selection.raw.effort } : {}),
            ...(opts.strictModel ? { strictModel: true } : {}),
          }));
          sessionId = info.sessionId;
        }
        // Persist the id BEFORE prompt() so a crash mid-turn is still
        // recoverable. Dispatch writes this onto the ledger at `running`.
        if (sessionId) {
          try {
            await opts.onSession?.(sessionId);
          } catch (err) {
            if (opts.lifecycle) throw err;
            logger.warn({ err, sessionId }, "injectTurn: onSession failed");
          }
        }
        // Registered after newSession: the session-creation handshake emits no
        // events we want, and this matches the order the callers used.
        budgetIdentity = { ...binding, acpSessionId: sessionId, model: selection.normalized.model,
          requestedTier: profile.requestedContextTier ?? null };
        rt.onEvent(handler);
        const outcome = await runPrompt(rt);
        if (outcome === "timeout") {
          return settle({
            text,
            timedOut: true,
            error: `timed out after ${opts.timeoutMs! / 1000}s`,
            ...(sessionId ? { sessionId } : {}),
            ...correlation,
          });
        }
        if (opts.awaitIdle) {
          await this.runDispatchSettlementStep(settlementId, "agent-output-drain", () => rt!.idle());
        }
        return settle({
          text,
          stopReason: outcome.stopReason,
          cancelled: outcome.cancelled,
          ...(sessionId ? { sessionId } : {}),
          ...correlation,
        });
      } catch (err) {
        if (err instanceof DispatchSuspendedError) throw err;
        if (err instanceof ReauthParked && opts.lifecycle) throw err;
        return settle({
          text,
          error: (err as Error).message,
          cause: err,
          ...(sessionId ? { sessionId } : {}),
          ...correlation,
        });
      } finally {
        // Isolated runs guarantee teardown: kill the child, then drop the
        // throwaway session so it never clutters `/seam sessions`.
        if (rt) {
          // An observability callback must never prevent runtime disposal.
          try { opts.lifecycle?.onCleanup?.(); } catch { logger.warn("injectTurn cleanup attribution failed"); }
          const sid = rt.getSessionInfo()?.sessionId;
          const teardown = () => this.runDispatchSettlementStep(
            settlementId,
            "runtime-teardown",
            async () => {
              const detailed = rt as AgentRuntime & {
                disposeWithOutcome?: () => Promise<"clean" | "sigterm" | "sigkill">;
              };
              const outcome = typeof detailed.disposeWithOutcome === "function"
                ? await detailed.disposeWithOutcome().catch(() => "sigkill" as const)
                : await rt!.dispose().then(() => "clean" as const, () => "sigkill" as const);
              if (sid && (!opts.lifecycle || opts.lifecycle.mayDeleteSession())) {
                // #466/#575: the execution host owns the session for every
                // location. Never delete a same-named controller-side session.
                await this.bridgeHub?.rpc(
                  location,
                  "deleteSession",
                  { cwd, sessionId: sid },
                  profile.id,
                ).catch(() => {});
              }
              return outcome;
            },
            (outcome) => outcome
          );
          await teardown();
        }
      }
    }

    // --- live: reuse the thread's persistent session; no teardown. ---
    if (!target) {
      return { text, error: "injectTurn: live mode requires a target", ...correlation };
    }
    const record = isSessionRecord(target)
      ? target
      : this.router.ensureSessionRecord({
          platform: target.platform,
          channelRef: target.id,
          ...(target.parentId ? { parentRef: target.parentId } : {}),
          cwd: opts.cwd ?? this.config.REPOS_ROOT,
        });
    try {
      const binding = this.router.describeConfig(record);
      await waitForHost(binding.location.value, binding.agent.value);
      if (!opts.resumeSessionId) await this.ensureOwnSession(record, target);
      const liveConfig = this.router.describeConfig(record);
      const resumeSessionId = opts.resumeSessionId || record.acpSessionId;
      const rt = await acquire(() => resumeSessionId
        // The same owner serves human and live-dispatch continuations. The
        // enclosing phase sees its exhausted outcome, never a fresh budget.
        ? this.acquireRecordedRuntime(record, opts.logContext?.dispatch as string ?? record.id, opts.resumeSessionId)
        : this.router.getOrStartRuntime(record, undefined,
            this.runtimeAcquisitionFence(opts.logContext?.dispatch as string ?? record.id)));
      opts.lifecycle?.onRuntime?.(rt.getProcessId?.(), rt.getProviderIdentity?.());
      const liveSessionId = record.acpSessionId || rt.getSessionInfo()?.sessionId;
      budgetRecord = record;
      activityBinding = { agentId: liveConfig.agent.value, location: liveConfig.location.value, account: liveConfig.agent.value, sessionId: record.id };
      budgetIdentity = this.contextBudgetIdentity(record, rt.getSessionInfo()?.sessionId ?? liveSessionId);
      if (liveSessionId) {
        try {
          await opts.onSession?.(liveSessionId);
        } catch (err) {
          if (opts.lifecycle) throw err;
          logger.warn({ err, sessionId: liveSessionId }, "injectTurn: onSession failed");
        }
      }
      rt.onEvent(handler);
      if (opts.stageFiles) {
        const host = this.router.runtimeLocation(record.id) ?? liveConfig.location.value;
        await waitForHost(host);
        prompt += await opts.stageFiles(host, () => waitForHost(host));
      }
      const outcome = await runPrompt(rt);
      if (outcome === "timeout") {
        return settle({
          text,
          timedOut: true,
          error: `timed out after ${opts.timeoutMs! / 1000}s`,
          sessionId: record.acpSessionId,
          ...correlation,
        });
      }
      if (opts.awaitIdle) {
        await this.runDispatchSettlementStep(settlementId, "agent-output-drain", () => rt.idle());
      }
      this.logger.info(
        { dispatch: settlementId, step: "runtime-teardown", durationMs: 0, outcome: "retained" },
        "dispatch: settlement step"
      );
      return settle({
        text,
        stopReason: outcome.stopReason,
        cancelled: outcome.cancelled,
        sessionId: record.acpSessionId,
        ...correlation,
      });
    } catch (err) {
      if (err instanceof DispatchSuspendedError) throw err;
      if (err instanceof ReauthParked && opts.lifecycle) throw err;
      return settle({
        text,
        error: (err as Error).message,
        cause: err,
        sessionId: record.acpSessionId,
        ...correlation,
      });
    }
  }

  private contextBudgetIdentity(record: SessionRecord, sessionId = record.acpSessionId): ContextBudgetIdentity | undefined {
    const described = this.router.describeConfig(record);
    const agentId = described.agent?.value;
    const location = described.location?.value;
    const model = described.model?.value;
    // Missing execution attribution must fail closed, never fall back to a bare model.
    if (!agentId || !location || !model || !sessionId) return undefined;
    return this.contextIdentityForModel({ agentId, location, model, acpSessionId: sessionId,
      requestedTier: this.router.getProfile(agentId, location)?.requestedContextTier ?? null }, model);
  }

  private contextIdentityForModel(identity: ContextBudgetIdentity, model: string): ContextBudgetIdentity {
    // Alias resolution is scoped to this operational binding, never the cross-provider metadata reader.
    return { ...identity, model: this.modelCatalog.model(identity, model)?.id ?? model };
  }

  private recordContextBudget(
    identity: ContextBudgetIdentity, used: number, promptBudget: number,
    record?: SessionRecord, source: ContextBudgetObservation["source"] = "acp-usage"
  ): ContextBudgetObservation {
    let observation: ContextBudgetObservation = {
      ...identity, used, promptBudget, source, atUtc: new Date().toISOString(),
      totalWindow: null, outputAllocation: null, observedTier: null, previousPromptBudget: null,
    };
    try {
      observation = this.store.contextBudgets.record(observation);
      if (observation.previousPromptBudget !== null && promptBudget < observation.previousPromptBudget) {
        this.logger.warn({ agentId: identity.agentId, model: identity.model,
          previousPromptBudget: observation.previousPromptBudget, promptBudget }, "served context budget decreased");
      }
      // Isolated runs retain their own observation, never overwrite their authoring thread.
      // A reset/reconfiguration must not receive a late old-session cache write.
      const current = record && this.store.get(record.id);
      const currentIdentity = current && this.contextBudgetIdentity(current);
      if (current && currentIdentity && matchesContextBudget(identity, currentIdentity)) {
        const cfg = this.store.readConfig(current);
        cfg.lastContextUsage = { used, size: promptBudget, model: identity.model,
          atUtc: observation.atUtc, budget: observation };
        this.persistConfig(current, cfg);
      }
      return observation;
    } catch (err) {
      this.logger.warn({ err }, "context budget persistence failed");
      // Storage failure is not permission to inflate this turn's observed display limit.
      return observation;
    }
  }

  /** Resolve the agent profile bound to an inject target, if any. */
  private profileForTarget(target: InjectTarget | null): AgentAdapter | undefined {
    if (!target) return undefined;
    const record = isSessionRecord(target)
      ? target
      : this.store.getByChannel(target.platform, target.id) ?? this.store.get(makeSessionId(target.platform, target.id));
    if (!record) return undefined;
    const described = this.router.describeConfig(record);
    // #308: protects injectTurn's target profile resolution; deleting it lets
    // an explicit isolated target bypass the channel allowlist.
    return this.router.resolveProfileForChannel(
      described.agent?.value ?? record.agentId,
      record.parentRef ?? record.channelRef,
      described.location?.value ?? resolveThreadLocation(this.config, record.channelRef)
    );
  }

  /** Build a premium-compaction `runAgent`: each call spawns a FRESH throwaway
   *  AgentRuntime (model "default" → real Opus @ 1M) in cwd /tmp so the
   *  analysis sessions never pollute the real
   *  project's session list, collects the agent's text, and tears down +
   *  deletes the temp session. Fresh-per-call is required: the pipeline fans out
   *  ~16 concurrent calls, and a shared session would accumulate context and
   *  mis-attribute interleaved text. */
  private makeCompactionRunAgent(
    profile: AgentAdapter,
    manager: ISessionManager,
    opts?: {
      model?: string;
      cwd?: string;
      effort?: string;
      strictModel?: boolean;
      location?: string;
      restrictionChannelId?: string;
      bindingThread?: ChannelRef;
    }
  ): RunAgent {
    const model = opts?.model ?? "default";
    const cwd = opts?.cwd ?? "/tmp";
    // Effort MUST be passed as `opts.effort` so newSessionMeta folds it into
    // `_meta.claudeCode.options.effort` (Claude) or applyConfigOptionEffort sets
    // `reasoning_effort` (Copilot) — the paths the wrappers actually honor. (A
    // prior `meta: { reasoningEffort }` was a silent no-op.) Undefined ⇒ no knob
    // for this agent (agy is modelBaked; remote has none) — left at its default.
    const effort = opts?.effort;
    const strictModel = opts?.strictModel === true;
    // The AGY CLI (Gemini) silently truncates stdin prompts larger than ~150KB.
    // For large prompts, write the content to a temp file and reference it.
    const LARGE_PROMPT_THRESHOLD = 100 * 1024; // 100 KB
    return async (prompt: string, label: string, runOpts?: { jsonSchema?: Record<string, unknown> }): Promise<string> => {
      let tempFile: string | undefined;
      const location = opts?.location ?? "local";
      const hub = this.bridgeHub;
      const stageContext = { compaction: label, analysisAgent: profile.id, analysisModel: model,
        analysisHost: location, promptChars: prompt.length, structured: Boolean(runOpts?.jsonSchema) };
      this.logger.info(stageContext, "compaction analysis stage started");
      try {
        let actualPrompt = prompt;
        if (prompt.length > LARGE_PROMPT_THRESHOLD) {
          if (!hub) throw new Error("bridge hub is not ready");
          await this.waitForTurnHost(`compaction-${randomUUID()}`, location);
          const staged = await hub.writeAttachment(location, cwd, `compaction-prompt-${randomUUID()}.txt`,
            Buffer.from(prompt, "utf8"), { temporary: true });
          tempFile = staged.path;
          actualPrompt =
            `Your full instructions and content have been saved to the file: ${tempFile}\n` +
            `Read that file NOW and follow all instructions in it. ` +
            `The file is ${Math.round(prompt.length / 1024)} KB. ` +
            `You MUST read the ENTIRE file before producing your response.`;
        }

        // No output target: collect analysis text without posting agent files.
        // The binding thread still supplies its process identity. A fan-out
        // stage runs as long as it needs. `awaitIdle` drains trailing chunks
        // before the text is handed to the pipeline.
        const result = await this.injectTurn(null, actualPrompt, {
          session: "isolated",
          bindingThread: opts?.bindingThread,
          profile,
          ...(opts?.restrictionChannelId ? { restrictionChannelId: opts.restrictionChannelId } : {}),
          sessionManager: manager,
          cwd,
          model,
          ...(opts?.location ? { location: opts.location } : {}),
          ...(strictModel ? { strictModel: true } : {}),
          ...(effort ? { effort } : {}),
          ...(runOpts?.jsonSchema ? { jsonSchema: runOpts.jsonSchema } : {}),
          awaitIdle: true,
          logContext: stageContext,
        });
        // The pipeline treats a rejected stage as a recoverable per-chunk
        // failure, so propagate the ORIGINAL error, not a re-wrapped one.
        if (result.error) throw result.cause ?? new Error(result.error);
        return result.text;
      } finally {
        if (tempFile && hub) {
          try { await hub.removeTemporaryAttachment(location, tempFile); }
          catch (error) {
            this.logger.warn({ err: error, compaction: label, location, stagedPath: tempFile }, "compaction input cleanup failed");
          }
        }
      }
    };
  }

  /** Resolve the reasoning-effort level for a compaction tier against the
   *  AGENT'S OWN scale — effort levels are not portable across agents. Claude
   *  (low→max) deliberately uses xhigh for premium (not max) and high for cheap.
   *  A generic scale like Copilot's (low/medium/high) tops out lower, so premium
   *  takes the top level and cheap one below it. agy (modelBaked — effort IS the
   *  model choice) and the remote Mac (no effort mechanism) return undefined:
   *  there is no separate knob to set, so the runner leaves the agent's default. */
  private compactionEffortFor(
    profile: AgentAdapter,
    model: string,
    tier: "premium" | "cheap",
    location = LOCAL_LOCATION
  ): string | undefined {
    const entry = this.modelCatalog.model({ agentId: profile.id, location }, model);
    const levels = entry?.effort.choices
      .map((choice) => choice.id)
      .filter((choice) => choice !== "default") ?? [];
    if (levels.length === 0) return undefined;
    if (levels.includes("xhigh")) return tier === "premium" ? "xhigh" : "high";
    return tier === "premium"
      ? levels[levels.length - 1]
      : levels[levels.length - 2] ?? levels[levels.length - 1];
  }

  /** Render flagged Discord ranges to plain text for the deep-dive of any span
   *  where the session store is summary-only/absent (gap-detector's call). */
  private renderDiscordRanges(
    msgs: Array<{ ts: number; authorIsBot: boolean; text: string; authorName?: string }>,
    ranges: TimeRange[]
  ): string {
    const inAny = (ts: number) =>
      ranges.some((r) => {
        const from = r.fromTs ? Date.parse(r.fromTs) : -Infinity;
        const to = r.toTs ? Date.parse(r.toTs) : Infinity;
        return ts >= from && ts <= to;
      });
    return msgs
      .filter((m) => m.text && inAny(m.ts))
      .map((m) => {
        // Attribute human turns by name where the refetch surfaced it (#57 M3).
        const role = m.authorIsBot ? "ASSISTANT" : "USER";
        const label = !m.authorIsBot && m.authorName ? `${role} (${m.authorName})` : role;
        return `[${new Date(m.ts).toISOString()}] ${label}: ${m.text}`;
      })
      .join("\n\n");
  }

  /** Run the premium multi-agent compaction pipeline for a session, READ-ONLY
   *  w.r.t. the real session (analysis runs in temp /tmp runtimes). Resolves the
   *  raw JSONL, runs mandatory gap-detection, pulls Discord only for flagged
   *  ranges, then fans out the pipeline. Returns the full result; the caller
   *  seeds the assembled summary into a new session. */
  private async runPremiumCompactionForSession(args: {
    profile: AgentAdapter;
    manager: ISessionManager;
    sessionId: string;
    cwd: string;
    channel?: ChannelRef;
    restrictionChannelId?: string;
    /** Execution host. Omitted stays local, which is only correct for a local thread. */
    location?: string;
    onProgress?: (msg: string) => void;
  }): Promise<PremiumCompactionResult> {
    const { profile, manager, sessionId, cwd, channel, onProgress } = args;
    const log = (m: string) => { onProgress?.(m); this.logger.debug({ compaction: sessionId }, m); };

    if (!manager.getHistory) {
      throw new Error(`Premium compaction needs a raw-history reader; agent \`${profile.id}\` has none.`);
    }
    const history = await manager.getHistory(cwd, sessionId);
    if (!history) throw new Error("Could not locate the session's raw history file.");

    log("reading session history…");
    const richHistory = parseRichHistory(history);

    // Mandatory gap-detection. Pull the thread's messages (with timestamps) when
    // the adapter supports it, both to anchor threadFirstTs and to enrich any
    // flagged ranges where Discord out-fidelities the session store.
    const coverage = parseSessionCoverage(history);
    let threadMsgs: Array<{ ts: number; authorIsBot: boolean; text: string }> = [];
    if (channel && typeof this.adapter.fetchThreadMessagesTimed === "function") {
      try { threadMsgs = await this.adapter.fetchThreadMessagesTimed(channel); }
      catch (err) { this.logger.warn({ err }, "premium-compact: thread fetch failed"); }
    }
    const threadFirstTs = threadMsgs[0]?.ts ? new Date(threadMsgs[0]!.ts).toISOString() : undefined;
    const gapReport = detectGaps({ coverage, ...(threadFirstTs ? { threadFirstTs } : {}) });

    let discordText: string | undefined;
    if (gapReport.needDiscord && threadMsgs.length > 0) {
      discordText = this.renderDiscordRanges(threadMsgs, gapReport.discordRanges);
      log(`gap-detection: ${gapReport.signals.map((s) => s.kind).join(", ")} → ${gapReport.discordRanges.length} Discord range(s)`);
    } else if (gapReport.needDiscord) {
      log(`gap-detection flagged ${gapReport.signals.length} gap(s) but Discord history is unavailable`);
    }

    // Premium tier runs every stage at the agent's top reasoning level (Claude
    // xhigh, Copilot high; agy/remote have no separate knob) — fidelity is the
    // whole point of this tier.
    const runAgent = this.makeCompactionRunAgent(profile, manager, {
      bindingThread: channel,
      effort: this.compactionEffortFor(profile, "default", "premium", args.location ?? LOCAL_LOCATION),
      ...(args.location ? { location: args.location } : {}),
      ...(args.restrictionChannelId ? { restrictionChannelId: args.restrictionChannelId } : {}),
    });
    return runPremiumCompaction({
      richHistory,
      gapReport,
      ...(discordText ? { discordText } : {}),
      runAgent,
      analysisExecutor: {
        id: profile.id,
        displayName: profile.displayName,
        model: "default",
      },
      log,
    });
  }

  /** Run the premium multi-agent compaction pipeline reconstructed from the full
   *  Discord thread history. Bulk analysis is fail-closed on AGY at the exact
   *  Discord compaction model; the destination profile is not used here. */
  private async runPremiumCompactionForDiscord(args: {
    profile: AgentAdapter;
    manager: ISessionManager;
    sessionId: string;
    cwd: string;
    channel?: ChannelRef;
    restrictionChannelId?: string;
    location?: string;
    onProgress?: (msg: string) => void;
  }): Promise<PremiumCompactionResult> {
    const { sessionId, channel, onProgress } = args;
    const cloud = args.profile.harness === "agy" && args.profile.provider === "google-cloud";
    const analysisExecutor = cloud
      ? { id: args.profile.id, displayName: args.profile.displayName, model: DISCORD_COMPACTION_MODEL }
      : discordCompactionExecutor();
    const location = cloud ? args.location ?? "local" : "local";
    const log = (m: string) => {
      onProgress?.(m);
      this.logger.debug(
        {
          compaction: `discord-${sessionId}`,
          analysisAgent: analysisExecutor.id,
          analysisModel: analysisExecutor.model,
        },
        m
      );
    };

    const { profile: analysisProfile, manager: analysisManager } = cloud
      ? { profile: args.profile, manager: args.manager }
      : resolveDiscordCompactionProfile((id) => this.router.getProfile(id));
    const catalog = this.modelCatalog.models({
      agentId: analysisProfile.id,
      location,
    }, { includeHidden: true }).map((model) => ({
      modelId: model.id,
      name: model.displayName,
      ...(model.context.effective ? { contextLimit: model.context.effective } : {}),
    }));
    const analysisModel = selectDiscordCompactionModel(catalog);
    analysisExecutor.model = analysisModel;
    log(`analysis executor: ${analysisExecutor.displayName} · ${analysisModel}`);

    if (!channel) {
      throw new Error("Discord compaction requires an active channel context.");
    }
    if (typeof this.adapter.fetchThreadMessagesTimed !== "function") {
      throw new Error("Chat adapter does not support fetching timed thread messages.");
    }

    log("fetching thread history from Discord…");
    const threadMsgs = await this.adapter.fetchThreadMessagesTimed(channel);
    if (threadMsgs.length === 0) {
      throw new Error("No messages found in this Discord thread to compact.");
    }

    log(`fetched ${threadMsgs.length} message(s) from Discord, mapping to rich history…`);

    const events: HistoryEvent[] = threadMsgs.map((m) => ({
      kind: m.authorIsBot ? "assistant" : "user",
      ts: m.ts,
      text: m.text,
    }));

    const userTurns = events.filter((e) => e.kind === "user").length;
    const assistantTurns = events.filter((e) => e.kind === "assistant").length;
    const firstEvent = events[0];
    const lastEvent = events[events.length - 1];
    const firstTs = firstEvent?.ts ? new Date(firstEvent.ts).toISOString() : undefined;
    const lastTs = lastEvent?.ts ? new Date(lastEvent.ts).toISOString() : undefined;
    const estimatedTokens = Math.ceil(renderHistory(events).length / 4);

    const richHistory: RichHistory = {
      events,
      stats: {
        totalEvents: events.length,
        userTurns,
        assistantTurns,
        thinkingKept: 0,
        thinkingRedactedSkipped: 0,
        toolEvents: 0,
        ...(firstTs ? { firstTs } : {}),
        ...(lastTs ? { lastTs } : {}),
        estimatedTokens,
        thinkingAvailable: false,
      },
    };

    const gapReport: GapReport = {
      signals: [],
      discordRanges: [],
      needDiscord: false,
    };

    const runAgent = this.makeCompactionRunAgent(analysisProfile, analysisManager, {
      bindingThread: channel,
      location,
      model: analysisModel,
      strictModel: true,
      effort: this.compactionEffortFor(analysisProfile, analysisModel, "premium", location),
      ...(args.restrictionChannelId ? { restrictionChannelId: args.restrictionChannelId } : {}),
    });
    return runPremiumCompaction({
      richHistory,
      gapReport,
      runAgent,
      analysisExecutor,
      failClosed: true,
      log,
    });
  }

  /** Split a `getTranscript` rendering ("### User\n…\n\n### Assistant\n…") into
   *  its turn blocks, preserving order and the role headers. */
  private splitTranscriptTurns(transcript: string): string[] {
    return transcript
      .split(/\n\n(?=### (?:User|Assistant)\n)/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
  }

  /** Default-tier ("cheap") compaction seed, with the three shared wins backported
   *  (design §1): a verbatim recent window (last turns kept word-for-word), a
   *  verbatim pinned-facts block, and a visible drop-note so loss is recoverable.
   *  Returns null when there's nothing to compact or no summarizer model — the
   *  caller then keeps the legacy behavior. Works for any agent with a transcript
   *  reader; analysis runs in throwaway runtimes. */
  private async buildDefaultCompactionSeed(args: {
    bindingThread?: ChannelRef;
    profile: AgentAdapter;
    manager: ISessionManager;
    agentId: string;
    location: string;
    cwd: string;
    sessionId: string;
    restrictionChannelId?: string;
    recentWindowTokens?: number;
    log?: (msg: string) => void;
  }): Promise<{ seed: string; keptTurns: number; summarizedTurns: number; pinnedCount: number } | null> {
    const { profile, manager, agentId, location, cwd, sessionId } = args;
    const log = args.log ?? (() => {});
    const recentWindowTokens = args.recentWindowTokens ?? 12_000;

    const transcript = await manager.getTranscript(cwd, sessionId);
    if (!transcript.trim()) return null;
    const compactionModel = this.compactionModelFor(agentId, location);
    if (!compactionModel) return null;

    // Split into the verbatim recent window (kept word-for-word) and the older
    // prefix (summarized). Budget by chars (~4/token).
    const turns = this.splitTranscriptTurns(transcript);
    const budgetChars = recentWindowTokens * 4;
    const recent: string[] = [];
    let chars = 0;
    for (let i = turns.length - 1; i >= 0; i--) {
      const len = turns[i]!.length + 2;
      if (chars + len > budgetChars && recent.length > 0) break;
      recent.unshift(turns[i]!);
      chars += len;
    }
    const olderTurns = turns.slice(0, turns.length - recent.length);
    const recentVerbatim = recent.join("\n\n");
    const window = this.compactionWindowFor(agentId, location, compactionModel);
    // Cheap tier (single-pass summary): a notch below premium on each agent's
    // own scale (Claude high, Copilot medium).
    const runAgent = this.makeCompactionRunAgent(profile, manager, {
      bindingThread: args.bindingThread,
      model: compactionModel,
      cwd,
      effort: this.compactionEffortFor(profile, compactionModel, "cheap", location),
      location,
      ...(args.restrictionChannelId ? { restrictionChannelId: args.restrictionChannelId } : {}),
    });

    // Summary of the older prefix via the existing single-pass template.
    let summaryMarkdown = "_(No older history beyond the recent window.)_";
    if (olderTurns.length > 0) {
      log("summarizing older history…");
      const olderText = olderTurns.join("\n\n");
      const template = await fsp.readFile(path.join(this.config.REPOS_ROOT, "compact.md"), "utf8");
      const overhead = template.length + "\n\nConversation Transcript:\n".length;
      const fitted = fitTranscriptToWindow(olderText, overhead, window);
      summaryMarkdown = (await runAgent(`${template}\n\nConversation Transcript:\n${fitted}`, "summary")).trim();
      if (!summaryMarkdown) throw new Error("Summarizer returned empty output.");
    }

    // Verbatim pinned-facts (one pass on the fit-to-window transcript). A parse
    // failure degrades to an empty block rather than failing the whole compaction.
    log("extracting pinned facts…");
    let pinnedFacts: PinnedFacts = { corrections: [], constraints: [], decisions: [], openTodos: [], activePaths: [], rules: [] };
    try {
      const fittedAll = fitTranscriptToWindow(transcript, 0, window);
      const raw = await runAgent(
        pinnedFactsPrompt({ text: fittedAll, thinkingAvailable: false }),
        "pinned",
        { jsonSchema: PINNED_FACTS_JSON_SCHEMA }
      );
      pinnedFacts = mergePinnedFacts([coercePinnedFacts(parseJsonOutput(raw))]);
    } catch (err) {
      this.logger.warn({ err, sessionId }, "default-compact: pinned-facts extraction failed; continuing without it");
    }

    const pinnedCount =
      pinnedFacts.corrections.length + pinnedFacts.constraints.length + pinnedFacts.rules.length +
      pinnedFacts.openTodos.length + pinnedFacts.activePaths.length;
    const dropNote =
      `## Compaction note\n` +
      `- Summarized ${olderTurns.length} older turn(s); kept the last ${recent.length} verbatim below.\n` +
      `- Pinned ${pinnedCount} verbatim constraint(s)/correction(s)/rule(s)/path(s).\n` +
      `- If something important seems missing, the full prior transcript is recoverable from the Discord thread (and the session's pre-compaction history).`;

    const seed = assembleNewSession({ summaryMarkdown, pinnedFacts, recentVerbatim, dropNote });
    return { seed, keptTurns: recent.length, summarizedTurns: olderTurns.length, pinnedCount };
  }

  /** Full human-readable report of a premium-compaction run (critic verdicts,
   *  recovery requests, pinned facts, the assembled seed) so the detail is
   *  reviewable beyond the Discord summary card. */
  private formatPremiumReport(result: PremiumCompactionResult, sessionId: string): string {
    const executor = result.analysisExecutor;
    return [
      `# Premium compaction report — ${sessionId}`,
      ``,
      `- Stats: ${JSON.stringify(result.stats)}`,
      `- Analysis: ${executor.displayName} · ${executor.model}`,
      ``,
      `---`,
      ``,
      `## Pinned facts (verbatim)`, "```json", JSON.stringify(result.pinnedFacts, null, 2), "```",
      ``, `---`, ``,
      `## Assembled session seed`, ``, result.assembledSeed,
    ].join("\n");
  }

  /** Non-destructive compaction primitive (the user's original design): create a
   *  BRAND-NEW session via the SDK and seed it by sending the summary as the
   *  first prompt — a real turn Claude Code writes itself, so it RESUMES cleanly
   *  (unlike overwriting a JSONL with a synthetic assistant message, which hangs
   *  on `--resume`). Returns the new session id; the caller binds the thread to
   *  it and the original session is left intact (recoverable / deletable). */
  /**
   * Where an isolated child actually starts (#480).
   *
   * Refuses only this launch when its host has no connected bridge. Every
   * other host and non-agent control-plane surface keeps working. There is no
   * direct spawn fallback: it would create a second child owner and destroy
   * restart adoption (#575).
   */
  private launchForLocation(args: {
    profile: AgentAdapter;
    startupRecovery?: NonNullable<InjectTurnOptions["lifecycle"]>["startupRecovery"];
    location: string;
    cwd: string;
    model?: string;
    effort?: string;
    mcpServers?: McpServer[];
    sessionId: string;
    thread?: ChannelRef;
  }): { spawnFn: NonNullable<InjectTurnOptions["spawnFn"]>; mcpServers: McpServer[] } {
    const mcpServers = args.mcpServers ?? [];
    if (!this.bridgeHub) throw new Error(`bridge "${args.location}" is not connected`);
    const record = this.store.get(args.sessionId) ?? (args.thread
      ? this.store.getByChannel(args.thread.platform, args.thread.id) ?? this.store.get(makeSessionId(args.thread.platform, args.thread.id)) ?? {
          platform: args.thread.platform, channelRef: args.thread.id, parentRef: args.thread.parentId ?? null,
        }
      : undefined);
    const planned = planIsolatedBridgeSpawn({
      ...(record ? { threadIdentity: () => this.router.threadIdentity(record, { agentId: args.profile.id, location: args.location }) } : {}),
      hub: this.bridgeHub,
      startupRecovery: args.startupRecovery,
      sessionId: args.sessionId,
      location: args.location,
      threadHost: this.router.runtimeLocation(args.sessionId),
      agentId: args.profile.id,
      cwd: args.cwd,
      ...(args.model ? { model: args.model } : {}),
      ...(args.effort ? { effort: args.effort } : {}),
      // The bridge loads project MCP from the execution host's cwd. Drop a
      // controller seam entry so it cannot be forwarded as loopback.
      globalMcpServers: mcpServers.filter((server) => server.name !== "seam-mcp"),
    });
    return { spawnFn: planned.spawnFn, mcpServers: planned.mcpServers };
  }

  /** Drop a throwaway analysis session on the host that created it. */
  private async deleteThrowawaySession(args: {
    location: string;
    profile: AgentAdapter;
    manager?: { deleteSession?(cwd: string, sessionId: string): Promise<void> };
    cwd: string;
    sessionId: string;
    label: string;
  }): Promise<void> {
    try {
      await this.bridgeHub?.rpc(
        args.location,
        "deleteSession",
        { cwd: args.cwd, sessionId: args.sessionId },
        args.profile.id,
      );
    } catch (err) {
      this.logger.warn({ err, sessionId: args.sessionId }, args.label);
    }
  }

  private async seedNewSession(args: {
    profile: AgentAdapter;
    restrictionChannelId: string;
    cwd: string;
    model?: string;
    effort?: string;
    summary: string;
    /** Execution host. Omitted means local, matching a local-bound thread. */
    location?: string;
    /** Seam session the remote spawn token is bound to. Defaults to the channel. */
    sessionId?: string;
    /** `null` = seed text is already complete (Rebuild). Omit for compaction lead-in. */
    leadIn?: string | null;
  }): Promise<string> {
    const { profile, restrictionChannelId, cwd, model, effort, summary } = args;
    const location = args.location ?? LOCAL_LOCATION;
    // #308: protects compaction/rebuild seed turns; deleting it lets a direct
    // AgentRuntime construction evade the same channel allowlist as dispatch.
    this.router.assertAgentAllowedForChannel(profile.id, restrictionChannelId);
    let rt: AgentRuntime | undefined;
    try {
      const launch = this.launchForLocation({
        profile,
        location,
        cwd,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        sessionId: args.sessionId ?? restrictionChannelId,
      });
      const effortDescriptor = this.modelCatalog.model(
        { agentId: profile.id, location }, model ?? "default"
      )?.effort;
      rt = new AgentRuntime({
        profile,
        logger: this.logger.child({ compaction: "seed" }),
        ...this.router.permissionOptions(args.sessionId ? this.store.get(args.sessionId) ?? undefined : undefined),
        ...(effortDescriptor ? { effortDescriptor } : {}),
        mcpServers: launch.mcpServers,
        spawnFn: launch.spawnFn,
      });
      await rt.start();
      const info = await rt.newSession({ cwd, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
      const leadIn =
        args.leadIn === null
          ? ""
          : (args.leadIn ??
            "[Loading prior-session context after compaction — read the summary below, reply with a one-line acknowledgement, then await the next instruction. Do not begin work yet.]");
      const record = args.sessionId ? this.store.get(args.sessionId) : null;
      const bound = record && !record.parentRef
        ? await this.bindThreadRecord({ platform: record.platform, id: record.channelRef })
        : record;
      const { riders } = resolveChannelPreset(this.config,
        bound?.parentRef ?? restrictionChannelId, bound?.channelRef);
      // Rebuild already includes the same resolved riders in its budgeted seed.
      const body = leadIn ? `${leadIn}\n\n${summary}` : summary;
      const prompt = args.leadIn === null ? body : withHarnessPreamble(body, riders);
      await rt.prompt(prompt);
      // Brief pause so Claude Code finishes flushing the new session's JSONL
      // before we tear down (the turn is the only content; it must land on disk).
      await new Promise((r) => setTimeout(r, 1000));
      return info.sessionId;
    } finally {
      if (rt) await rt.dispose().catch(() => {});
    }
  }

  /**
   * Reusable non-destructive compaction primitive — the single run+seed+swap
   * flow that the session-manager buttons and the agent-callable `compact`
   * seam-MCP capability both delegate to. Resolves profile / manager / session /
   * cwd / channel from the `record`, runs the premium multi-agent pipeline
   * (session-history by default; the full-Discord reconstruction when
   * `source === "discord"`), seeds a BRAND-NEW resumable session with the
   * assembled summary, and — only if the compacted session was the thread's
   * active one — rebinds the thread to it (`store.upsert` + `router.invalidate`).
   *
   * NON-DESTRUCTIVE by construction: the original session is never mutated; a
   * new session is seeded alongside it and the thread is repointed. The caller
   * owns presentation (the buttons render Discord cards; the dispatch handler
   * posts a result card) — this returns the facts, it posts nothing itself.
   *
   * `opts.sessionId` overrides which session to compact (the buttons compact the
   * one the operator navigated to); omitted ⇒ the thread's own active session,
   * which is what the self-scoped MCP path wants. Throws with a readable message
   * when the target has no compactable session/manager, mirroring the pipeline's
   * own "needs a raw-history reader" refusal so a caller learns why it can't run.
   *
   * #76 NON-GOAL: premium-compaction (and other in-memory multi-stage
   * orchestrator work) is neither a dispatch-backed turn nor a live human
   * turn. A restart kills it mid-pipeline and it stays dead — no marker,
   * no resume. Named so that is a decision, not an oversight.
   */
  async compactThread(
    record: SessionRecord,
    opts?: {
      source?: "session" | "discord";
      sessionId?: string;
      channel?: ChannelRef;
      onProgress?: (m: string) => void;
      /**
       * #179: how much authority this caller has to bind the thread to the
       * result. Defaults to `"swap-only"` — the programmatic contract, which
       * follows the binding only if the compacted session held it. The
       * operator-facing browser buttons pass `"attach"`, which additionally
       * binds a thread that is currently disconnected.
       */
      attachIntent?: AttachIntent;
      /**
       * #179: the thread's binding as it was when the operator's ACTION was
       * admitted, not when this method was entered. A button handler defers the
       * interaction and repaints a progress card before it ever reaches here —
       * two round trips in which the operator can attach something else — so
       * the caller that owns the click is the only one that can sample the real
       * "before". Defaults to a read at entry for programmatic callers, which
       * have no earlier moment.
       */
      observedAtStart?: string;
    }
  ): Promise<{
    newSessionId: string;
    originalSessionId: string;
    /**
     * The compacted session still held the thread's binding at COMPLETION, so
     * the swap happened. Kept for the MCP/dispatch contract; prefer
     * `attachment`, which also distinguishes the unattached reasons.
     */
    wasActive: boolean;
    /** #179: the authoritative attach decision, taken at completion. */
    attachment: AttachOutcome;
    reportMarkdown: string;
    stats: PremiumCompactionResult["stats"];
    analysisExecutor: PremiumCompactionResult["analysisExecutor"];
  }> {
    const source = opts?.source ?? "session";
    const described = this.router.describeConfig(record);
    const location = described.location?.value ?? LOCAL_LOCATION;
    const agentId = described.agent.value;
    const profile = this.router.getProfile(agentId, location);
    if (!profile) {
      throw new Error(`Agent profile "${agentId}" not found, so this thread has no compactable session.`);
    }
    const manager = this.sessionManagerFor(profile, agentId, location);
    const sessionId = opts?.sessionId ?? record.acpSessionId;
    if (!sessionId) {
      throw new Error("This thread has no active session to compact yet.");
    }
    const cwd = this.effectiveCwd(record);
    const channel: ChannelRef = opts?.channel ?? { platform: record.platform, id: record.channelRef };
    const onProgress = opts?.onProgress;
    // #179: read the binding ONCE, here, before the first pipeline await, and
    // never again. `record` is a live object shared with the caller — the
    // session browser holds it for its whole ten-minute life, and
    // `attachCompactedSession` itself writes back to it — so reading
    // `record.acpSessionId` at completion time would compare the world against
    // a value the world had already moved, and the change detection below would
    // see nothing. This is the immutable "before" of the whole operation.
    const observedAtStart = opts?.observedAtStart ?? record.acpSessionId;

    const result =
      source === "discord"
        ? await this.runPremiumCompactionForDiscord({
            profile,
            manager,
            sessionId,
            cwd,
            location,
            channel,
            restrictionChannelId: record.parentRef ?? record.channelRef,
            ...(onProgress ? { onProgress } : {}),
          })
        : await this.runPremiumCompactionForSession({
            profile,
            manager,
            sessionId,
            cwd,
            channel,
            location,
            restrictionChannelId: record.parentRef ?? record.channelRef,
            ...(onProgress ? { onProgress } : {}),
          });

    if (!result.assembledSeed.trim()) throw new Error("Pipeline produced an empty result.");

    // Non-destructive: seed a NEW resumable session with the summary, decide
    // the binding from AUTHORITATIVE state below, and leave the original intact
    // (recoverable / deletable from the session manager).
    const newSessionId = await this.seedNewSession({
      profile,
      restrictionChannelId: record.parentRef ?? record.channelRef,
      cwd,
      location,
      sessionId: record.id,
      model: described.model.value,
      ...(described.effort.value ? { effort: described.effort.value } : {}),
      summary: result.assembledSeed,
    });
    const attachment = await this.attachCompactedSession({
      record,
      sourceId: sessionId,
      newId: newSessionId,
      // Captured before the pipeline (above). Used ONLY to detect that the
      // binding moved — never as the value to write back.
      observedAtStart,
      intent: opts?.attachIntent ?? "swap-only",
    });

    return {
      newSessionId,
      originalSessionId: sessionId,
      wasActive: attachment.attached && attachment.reason === "swapped",
      attachment,
      reportMarkdown: this.formatPremiumReport(result, sessionId),
      stats: result.stats,
      analysisExecutor: result.analysisExecutor,
    };
  }

  /**
   * Bind the thread to a freshly compacted session, compare-and-swap (#179).
   *
   * The decision is taken from the record re-read HERE, at completion, not from
   * the snapshot the job started with — a premium run lasts minutes, and in
   * that window the thread can be attached, detached or switched. The store's
   * conditional UPDATE then arbitrates the last narrow race: if the binding
   * moved between this read and the write, the write is refused and the newer
   * choice stands.
   *
   * Also keeps the caller's `record` snapshot in step with what was persisted,
   * so a browser that re-renders after this call marks the right session
   * active instead of the one it captured ten minutes ago.
   */
  private async attachCompactedSession(opts: {
    record: SessionRecord;
    sourceId: string;
    newId: string;
    observedAtStart: string;
    intent: AttachIntent;
  }): Promise<AttachOutcome> {
    return attachCompactedSession({ store: this.store, router: this.router, logger: this.logger }, opts);
  }

  setDispatchWatcher(watcher: DispatchWatcher): void {
    this.dispatchWatcher = watcher;
  }

  setBridgeHub(hub: BridgeHub): void {
    this.bridgeHub = hub;
    hub.onOutputGap?.(gap => this.trackContinuation(this.notifyBridgeOutputGap(gap)));
  }

  private async notifyBridgeOutputGap(gap: BridgeOutputGap): Promise<void> {
    const { bridgeId, slot, afterSeq, firstAvailableSeq, droppedFrames } = gap;
    const owners = (["active", "suspended"] as const).flatMap(state =>
      this.store.turnAttempts.list(state)).filter(row =>
      row.remoteRecovery?.slot === slot && normalizeLocation(row.remoteRecovery.location) === bridgeId);
    // Before any await: the frames after the gap have not been processed yet.
    for (const owner of owners) this.store.turnAttempts.markOutputGap(owner.id);
    const attempt = owners[0];
    // Live runtimes can receive replay before prompt ownership is delegated.
    const channel = attempt?.spec.target ?? this.store.listSessionsUncapped().find(record =>
      this.bridgeHub?.sessionBridgeId(record.id) === bridgeId
      && this.router.getRuntime(record.id)?.getSlot() === slot)?.channelRef;
    if (!channel) return;
    await this.postResumeNotice(channel,
      `⚠️ Agent output was lost before this controller read it from bridge \`${bridgeId}\`, slot \`${slot}\`. `
      + `Replay requested output after cursor ${afterSeq}, but the first available frame is frame ${firstAvailableSeq}; `
      + `the output log reports ${droppedFrames} dropped frames. Those frames are no longer available for replay.`);
  }

  recoverPermissionCards(location: string): void {
    this.trackContinuation(this.actionCards.recover(location).catch(err =>
      this.logger.warn({ err, location }, "permission recovery failed")));
    this.trackContinuation(this.elicitations.recoverOpen(location).then(() => {}).catch(err =>
      this.logger.warn({ err, location }, "elicitation recovery failed")));
  }

  setChoiceResults(hub: ChoiceResultHub): void {
    this.choiceResults = hub;
  }

  setIngestUrl(fn: () => string): void {
    this.ingestUrl = fn;
  }

  inspectChoiceDestLive(card: ChoiceCard, optionIndex: number): Promise<"ok" | "gone" | "archived"> {
    return this.choiceDestLive(card, optionIndex);
  }

  /** Live-state of a bare thread snowflake — #224 ingest checks this at fire. */
  inspectThreadLive(threadId: string): Promise<"ok" | "gone" | "archived"> {
    return this.threadLiveState(threadId);
  }

  submitChoiceResult(
    record: { id: string; channelRef: string },
    value: unknown
  ): { ok: true; dispatchId: string } | { ok: false; error: string } {
    if (!this.choiceResults) {
      return { ok: false, error: "ingest results are not configured on this deployment." };
    }
    const fromSession = this.choiceResults.submitFromSession(record.id, value);
    if (fromSession.ok) return fromSession;
    const fromChannel = this.choiceResults.submitFromChannel(record.channelRef, value);
    if (!fromChannel.ok) {
      this.logger.warn(
        { recordId: record.id, channelRef: record.channelRef },
        "submit_result: no ingest waiter for session or channel"
      );
    }
    return fromChannel;
  }

  /**
   * #85: a `@<bridge>` resume waits for that bridge's ready event (no poll).
   * Past max-age → abandon. Local resume is unchanged. Never rebinds a
   * remote session onto `@local`.
   */
  private async resumeOnSameHost(
    marker: LiveTurnMarker,
    maxAge: number,
    now: Date
  ): Promise<void> {
    const loc =
      marker.location ??
      resolveThreadLocation(this.config, marker.channelRef);
    const waited = await this.waitForResumeHost(loc, marker.startedUtc, maxAge, now);
    if (waited === "abandon") {
      await this.abandonLiveMarker(marker, "bridge not ready (past max-age)");
      return;
    }
    bindSessionLocation(this.bridgeHub, marker.sessionRecordId, loc);
    await this.refireLiveTurn(marker);
  }

  private async waitForResumeHost(
    location: string,
    startedUtc: string,
    maxAgeSeconds: number,
    now: Date
  ): Promise<"ok" | "abandon"> {
    if (!this.bridgeHub) return "abandon";
    const deadlineMs = remainingMaxAgeMs(startedUtc, maxAgeSeconds, now);
    const result = await waitUntilBridgeReady(this.bridgeHub, location, { deadlineMs });
    return result === "timeout" ? "abandon" : "ok";
  }

  private async waitForTurnHost(attemptId: string, location: string, acquisition?: DispatchAcquisitionPhase,
    onWaiting?: () => Promise<void>, transportReady?: () => boolean, agentId?: string): Promise<void> {
    assertGrokEnabled(agentId, this.config.GROK_ENABLED);
    const hub = this.bridgeHub;
    if (!hub) return;
    const readiness = transportReady ? {
      isBridgeReady: (id: string) => hub.isBridgeReady(id) && transportReady(),
      onBridgeReady: (listener: (id: string) => void) => hub.onBridgeReady(listener),
    } : hub;
    if (readiness.isBridgeReady(location)) return;
    if (location !== LOCAL_LOCATION && !this.config.bridgePresets?.has(location)) {
      throw new Error(`Unknown bridge location "${location}"`);
    }
    const phase = acquisition ?? new DispatchAcquisitionPhase(attemptId, "execution");
    if (!acquisition) this.dispatchAcquisitions.add(phase);
    const owner = this.store.turnAttempts.get(attemptId);
    const assertCurrent = owner?.state === "active" ? this.runtimeAcquisitionFence(attemptId) : undefined;
    this.logger.info({ id: attemptId, location }, "turn: waiting for bound bridge to reconnect");
    const unsubscribe = this.store.turnAttempts.onSettled(id => {
      if (id === attemptId) phase.interrupt(DispatchSuspendedError.superseded(attemptId,
        this.store.turnAttempts.get(id)?.outcome?.error ?? "the attempt settled while waiting for its bridge"));
    });
    try {
      await phase.acquire(async signal => {
        assertCurrent?.();
        if (this.restartCutoff) throw DispatchSuspendedError.shutdown(attemptId, "shutdown interrupted the bridge wait");
        await onWaiting?.();
        assertCurrent?.();
        const result = await waitUntilBridgeReady(readiness, location, { deadlineMs: 15 * 60_000, signal });
        if (result === "timeout") {
          // Optional analysis has no durable attempt and retains its fallback.
          if (!owner) throw DispatchSuspendedError.defect(attemptId,
            `bridge "${location}" did not reconnect within 15 minutes`);
          this.logger.warn({ id: attemptId, location }, "bridge still offline after 15 minutes; continuing to wait");
          await waitUntilBridgeReady(readiness, location, { deadlineMs: Number.POSITIVE_INFINITY, signal });
        }
      });
    } finally {
      unsubscribe();
      if (!acquisition) this.dispatchAcquisitions.delete(phase);
    }
  }

  private runtimeAcquisitionFence(attemptId: string,
    owner: TurnAttempt | null = this.store.turnAttempts.get(attemptId)): () => void {
    return (): void => {
      if (this.restartCutoff) {
        throw DispatchSuspendedError.shutdown(attemptId, "shutdown interrupted provider acquisition; the next boot owns the turn");
      }
      if (owner && !this.store.turnAttempts.isCurrent(owner)) {
        const latest = this.store.turnAttempts.get(attemptId);
        if (latest?.state === "suspended" && latest.generation === owner.generation && latest.ownerBoot === owner.ownerBoot) {
          throw DispatchSuspendedError.shutdown(attemptId, "shutdown interrupted provider acquisition; the next boot owns the turn");
        }
        throw DispatchSuspendedError.superseded(attemptId,
          latest?.state === "cancelled" ? latest.outcome?.error ?? "cancelled by operator" : "another attempt generation owns this turn");
      }
    };
  }

  /**
   * Reacquire one recorded live session during recovery. Each failure happens
   * before `continue` is submitted, so a fresh runtime retry cannot replay the
   * original prompt. Permanent capability/identity refusals stop immediately;
   * transient start/load failures get the same bounded budget as dispatches.
   */
  private async acquireRecordedRuntime(
    record: SessionRecord,
    attemptId: string,
    resumeSessionId?: string,
  ): Promise<AgentRuntime> {
    let budget: number | undefined;
    let started: number | undefined;
    const assertCurrent = this.runtimeAcquisitionFence(attemptId);
    for (let attempt = 1; ; attempt++) {
      assertCurrent();
      try {
        const runtime = await (resumeSessionId
          ? this.router.getOrStartRuntime(record, { resumeSessionId }, assertCurrent)
          : this.router.getOrStartRuntime(record, undefined, assertCurrent));
        assertCurrent();
        return runtime;
      } catch (err) {
        assertCurrent();
        const classification = readErrorClassification(err);
        if (classification?.errorKind === "session_gone") {
          const lostSessionId = resumeSessionId ?? record.acpSessionId;
          const held = this.store.turnAttempts.get(attemptId);
          // A rebuild's history lives in that session; the parked notice carries this to the thread.
          if (held?.spec.kind === "migrate_self" && held.spec.rebuild && !held.promptStarted) {
            throw new Error(`The rebuilt session \`${lostSessionId}\` no longer exists, so the manifest was not run ` +
              "without its history. Cancel this turn and send migrate_self with rebuild again", { cause: err });
          }
          const resolution = resolveError({ ...classification,
            viableOptions: [{ id: "fresh-context", rung: 4 }] }, DEFAULT_ERROR_RULES);
          this.logger.warn({ err, session: record.id, lostSessionId, resolution },
            "saved session is gone; recovering with fresh context");
          await this.adapter.sendMessage({ platform: record.platform, id: record.channelRef,
            ...(record.parentRef ? { parentId: record.parentRef } : {}) },
          `The agent reports that saved session \`${lostSessionId}\` no longer exists. Starting a fresh conversation without the earlier context.\nCause: ${classification.details ?? (err instanceof Error ? err.message : String(err))}`);
          // No prompt was submitted. Retire the failed acquisition and clear
          // only the conversation the adapter definitively reported missing.
          await this.router.invalidate(record.id, { clearStartFailure: true });
          Object.assign(record, this.store.get(record.id), {
            acpSessionId: "", updatedUtc: new Date().toISOString(),
          });
          this.store.upsert(record, { source: "Orchestrator.acquireRecordedRuntime",
            cause: classification.details ?? (err instanceof Error ? err.message : String(err)) });
          assertCurrent();
          return this.router.getOrStartRuntime(record, undefined, assertCurrent);
        }
        if (!isRetryableBootAcquisitionError(err)) {
          throw err;
        }
        const schedule = bootRecoveryBackoff(err);
        budget ??= schedule.length;
        started ??= Date.now();
        let backoffMs = schedule[attempt - 1];
        const provider = providerRetryBackoff(bootErrorClassification(err)?.errorKind ?? "unclassified");
        const remaining = PROVIDER_RETRY_WINDOW_MS - (Date.now() - started);
        if (attempt > budget || backoffMs === undefined || provider && remaining <= 0) {
          // Refuse only this exhausted resume. The binding, provider, and other
          // sessions remain available, while workflows exposes the named cause.
          throw new BootAcquisitionExhaustedError(attempt, err);
        }
        if (provider) backoffMs = Math.min(backoffMs, remaining - 1);
        this.logger.warn(
          { attemptId, attempt, backoffMs, err },
          "live turn: transient boot recovery acquisition failed; retrying recorded session",
        );
        let unsubscribe: (() => void) | undefined;
        const cancelled = new Promise<void>(resolve => {
          unsubscribe = this.store.turnAttempts.onSettled(id => {
            if (id === attemptId && this.store.turnAttempts.get(id)?.state === "cancelled") resolve();
          });
        });
        try {
          assertCurrent();
          await Promise.race([this.recoverySleep(backoffMs), cancelled]);
          assertCurrent();
        } finally {
          unsubscribe?.();
        }
        if (provider && Date.now() - started >= PROVIDER_RETRY_WINDOW_MS) throw new BootAcquisitionExhaustedError(attempt, err);
      }
    }
  }

  /**
   * Resolve one isolated dispatch cwd without leaking the caller's filesystem
   * layout onto another host (#367).
   *
   * An explicit preset/spec cwd remains authoritative and is still validated
   * by the executing adapter. Local workers retain the caller/thread default.
   * A remote implicit cwd must come from that host; if the bridge cannot name
   * one, refuse only this dispatch with a recoverable reason. Local work,
   * explicit remote paths, and other bridges keep working.
   */
  private isolatedDispatchCwd(opts: {
    spec: DispatchSpec;
    preset: Preset | null;
    record: SessionRecord;
    workerLocation: string;
  }): string {
    const explicit = opts.preset?.repoPath ?? opts.spec.cwd;
    if (explicit !== undefined && explicit !== null) return explicit;
    const remoteDefault = this.bridgeHub?.defaultCwdForLocation?.(opts.workerLocation);
    if (remoteDefault) return remoteDefault;
    throw new Error(
      `dispatch ${opts.spec.id}: remote location "${opts.workerLocation}" has no default cwd: ` +
      "reported workspace root, configured workspace root, and reported HOME are all empty; " +
      "specify cwd explicitly or configure the bridge workspace root"
    );
  }

  /** Isolated workers: bind + bridge spawn. Live runs bind in SessionRouter. */
  private remoteDispatchSpawnOpts(opts: {
    spec: DispatchSpec;
    record: SessionRecord;
    effectiveSession: "live" | "isolated";
    workerLocation: string;
    profile?: AgentAdapter;
    cwd: string;
    model?: string;
    effort?: string;
    mcpServers?: McpServer[];
  }): Pick<InjectTurnOptions, "spawnFn" | "mcpServers" | "model" | "effort" | "location"> {
    if (opts.effectiveSession !== "isolated") return {};
    // Local isolated used to spawn with mcpServers: [] — ingest scoring then
    // had no submit_result. Reuse the authoring thread's token (do not mint).
    const agentId = opts.profile?.id ?? this.router.describeConfig(opts.record).agent.value;
    const binding = { agentId, location: opts.workerLocation };
    // An omitted model is deliberately resolved against the binding's current
    // published default at fire time. AgentAdapter.defaultModel is bootstrap
    // input to adapter discovery, not a second runtime selection authority.
    // #339 rule 15: a cold catalog must not refuse the dispatch. `default` is
    // resolvable with no catalog at all, and the provider applies its own.
    const requestedModel = opts.model
      ?? this.modelCatalog.model(binding, "default")?.id
      ?? "default";
    const selection = this.modelCatalog.resolve(binding, {
      model: requestedModel,
      effort: opts.effort,
    });
    if (!this.bridgeHub) {
      throw new Error(`dispatch ${opts.spec.id}: location "${opts.workerLocation}" needs a connected bridge`);
    }
    const planned = planIsolatedBridgeSpawn({
      hub: this.bridgeHub,
      sessionId: isolatedBindSessionId(opts.spec.id),
      threadIdentity: () => this.router.threadIdentity(opts.record, binding),
      location: opts.workerLocation,
      agentId,
      cwd: opts.cwd,
      model: selection.raw.model,
      ...(selection.raw.effort ? { effort: selection.raw.effort } : {}),
      globalMcpServers: opts.mcpServers,
    });
    return {
      spawnFn: planned.spawnFn,
      mcpServers: planned.mcpServers,
      model: selection.normalized.model,
      effort: selection.normalized.effort,
      location: opts.workerLocation,
    };
  }

  /** Exposed so index.ts can wire BridgeHub audit writes without growing this file. */
  getConfigApplyPlan(): ConfigApplyPlan {
    const orchestrator = this;
    return createConfigFacades({
      store: this.store, router: this.router, mutation: this.configMutation,
      config: this.config, modelCatalog: this.modelCatalog, logger: this.logger,
      get bridgeHub() { return orchestrator.bridgeHub; },
      identityCommitted: (id?: string) => this.identityEffects.flush(id),
      persistConfig: (record: SessionRecord, cfg: SessionConfigState) => this.persistConfig(record, cfg),
      repoDisplay: (repo: string | null) => this.repoDisplay(repo),
      unregisteredAgentMessage: (id: string, fallback: string) => this.router.unregisteredAgentMessage(id, fallback),
      resolveRequestedRepoPath: (channel: ChannelRef, requested: string, location: string) => this.resolveRequestedRepoPath(channel, requested, location),
    }).plan; }

  getRuntimeTransition(): RuntimeTransition {
    const orchestrator = this;
    return createConfigFacades({
      store: this.store, router: this.router, mutation: this.configMutation,
      config: this.config, modelCatalog: this.modelCatalog, logger: this.logger,
      get bridgeHub() { return orchestrator.bridgeHub; },
      identityCommitted: (id?: string) => this.identityEffects.flush(id),
      persistConfig: (record: SessionRecord, cfg: SessionConfigState) => this.persistConfig(record, cfg),
      repoDisplay: (repo: string | null) => this.repoDisplay(repo),
      unregisteredAgentMessage: (id: string, fallback: string) => this.router.unregisteredAgentMessage(id, fallback),
      resolveRequestedRepoPath: (channel: ChannelRef, requested: string, location: string) => this.resolveRequestedRepoPath(channel, requested, location),
    }).runtime; }

  getConfigMutation(): ConfigMutationService {
    return this.configMutation;
  }

  /**
   * Make a cross-thread MCP set visible in the target thread. This is
   * deliberately a platform concern: the core service owns the mutation;
   * Discord owns the confirmation card and data-driven thread-name prefix.
   */
  async presentThreadConfigurationChange(
    caller: SessionRecord,
    target: SessionRecord,
    outcome: ConfigureThreadSuccess
  ): Promise<{ confirmationPosted: boolean; threadIdentityUpdated: boolean; warning?: string }> {
    const channel: ChannelRef = {
      platform: target.platform,
      id: target.channelRef,
      ...(target.parentRef ? { parentId: target.parentRef } : {}),
    };
    const threadIdentityUpdated = outcome.threadIdentityUpdated !== false;
    const presentationWarnings: string[] = [];

    if (!threadIdentityUpdated) {
      presentationWarnings.push("thread name was left untouched because its exact stored prefix boundary is unavailable");
    }

    const displayField = (field: { before: string; after: string; changed: boolean }) =>
      field.changed
        ? `\`${field.after}\`\nChanged from \`${field.before}\``
        : `\`${field.after}\` *(no change)*`;
    const runtime = outcome.resetPending
      ? "Settings saved; applies when the current reply finishes; runtime unchanged for now"
      : outcome.sessionReset
      ? `Fresh ACP session${outcome.resetReason ? ` — ${outcome.resetReason}` : ""}`
      : outcome.runtimeReloaded
        ? "Runtime reloaded; ACP session and context preserved"
        : "Runtime kept";
    const profile = this.router.getProfile(outcome.applied.agent, outcome.applied.location);
    const brandIconURL = this.plugins.statusCards.decorate({ state: "Done", agentId: outcome.applied.agent, provider: profile?.provider, profileBrand: profile?.brand,
      model: outcome.applied.model, style: "full", gifOn: false }).icon;
    const panel: StructuredPanel = {
      color: 0x57f287,
      title: "✅ Thread configuration confirmed",
      author: profile?.displayName ?? outcome.applied.agent,
      ...(brandIconURL ? { authorIconURL: brandIconURL } : {}),
      fields: [
        { name: "Agent", value: displayField(outcome.changes.agent), inline: true },
        ...(outcome.changes.location ? [{ name: "Host", value: displayField(outcome.changes.location), inline: true }] : []),
        ...(outcome.changes.cwd ? [{ name: "Repo", value: displayField(outcome.changes.cwd) }] : []),
        { name: "Model", value: displayField(outcome.changes.model), inline: true },
        { name: "Effort", value: displayField(outcome.changes.effort), inline: true },
        { name: "Role", value: displayField(outcome.changes.role), inline: true },
        { name: "Auto-name", value: displayField(outcome.changes.disableThreadPrefix), inline: true },
        { name: "Fast", value: displayField(outcome.changes.fastMode), inline: true },
        { name: "Runtime", value: runtime },
      ],
      ...(outcome.warnings.length
        ? { description: outcome.warnings.map((warning) => `⚠️ ${warning}`).join("\n") }
        : {}),
      footer: `Set via Seam MCP from thread ${caller.channelRef}`,
    };

    let confirmationPosted = false;
    if (this.adapter.sendPanel) {
      try {
        await this.adapter.sendPanel(channel, panel);
        confirmationPosted = true;
      } catch (err) {
        presentationWarnings.push("confirmation card could not be posted");
        this.logger.warn(
          { err, threadId: target.channelRef },
          "cross-thread config confirmation card failed"
        );
      }
    } else {
      presentationWarnings.push("platform cannot render a confirmation card");
    }

    return {
      confirmationPosted,
      threadIdentityUpdated,
      ...(presentationWarnings.length ? { warning: presentationWarnings.join("; ") } : {}),
    };
  }

  setScheduledManager(m: ScheduledPromptManager): void {
    this.scheduledManager = m;
  }

  setWakeManager(m: WakeManager): void {
    this.wakeManager = m;
  }

  setLiveHelpManager(m: LiveHelpManager): void {
    this.liveHelpManager = m;
  }

  setVoiceConsoleController(controller: VoiceConsoleOrchestratorPort): void {
    this.voiceConsole = controller;
  }

  setVoiceConsoleManager(
    manager: VoiceConsoleManager,
    controller: VoiceConsoleController
  ): void {
    this.voiceConsoleManager = manager;
    this.voiceConsoleControl = controller;
    this.voiceConsole = controller;
  }

  setParkedManager(m: ParkedPromptManager): void {
    this.parkedManager = m;
  }

  setSelfMigrationHandler(
    handler: (
      target: SessionRecord,
      prepared: PreparedSelfMigration
    ) => Promise<ExecuteSelfMigrationOutcome>
  ): void {
    this.selfMigrationHandler = handler;
  }

  setOnParkedChange(fn: () => void): void {
    this.onParkedChange = fn;
  }

  async createCanaryThread(
    parentChannelId: string,
    host: string,
    agent: string,
    name: string,
  ): Promise<string> {
    const thread = await this.createChildThread(parentChannelId, name);
    const record = this.bindSessionToThread(thread);
    const switched = await this.applyAgentChange(thread, record, formatAgentAtLocation(agent, host));
    if (!switched.ok) throw new Error(switched.error);
    let configured = this.store.get(record.id) ?? record;
    const effective = this.router.describeConfig(configured);
    const catalogDefault = this.modelCatalog.models({ agentId: agent, location: host }, { includeHidden: true })
      .find((model) => model.default);
    if (!catalogDefault) throw new Error(`model catalog for ${agent}@${host} is warming/unavailable`);
    if (effective.model.value !== catalogDefault.id) {
      const selected = await this.applyModelChange(thread, configured, catalogDefault.id);
      if (!selected.ok) throw new Error(selected.error);
      configured = this.store.get(record.id) ?? configured;
    }

    const role = this.configMutation.applyThreadOverlay({
      threadId: thread.id,
      ...(thread.parentId ? { parentRef: thread.parentId } : {}),
      changes: { role: "canary" },
      actor: { id: null, name: "canary" },
    });
    if (!role.ok) throw new Error(role.error);

    configured = this.store.get(record.id) ?? configured;
    await this.identityEffects.flush(record.id);
    return thread.id;
  }

  setCanaryRunner(
    runner: ((target: CanaryTarget) => Promise<CanaryRunResult>) | undefined
  ): void {
    this.canaryRunner = runner;
  }

  // --- agent-scheduled wake events (#59) ------------------------------------

  /**
   * Arm a one-shot wake for the caller's own thread (D3/D4). Shared by the
   * `schedule_wake` MCP tool and the `seam-wake` fence fallback, so both paths
   * enforce the same loop-safety backstops (D8/D14):
   *  - delay floor / ceiling (D8 min, D14 max) — reject out of range;
   *  - per-thread pending cap (D8);
   *  - chain-depth cap (D8) — a wake armed *during* a woken turn inherits
   *    depth+1 from `activeWakeDepth`, and past the cap we refuse and say so.
   *
   * Returns `{ ok: true, wakeId, fireAtUtc }` or `{ ok: false, error }` with a
   * human-readable reason the caller surfaces to the agent verbatim.
   */
  scheduleWake(
    record: SessionRecord,
    req: WakeScheduleRequest
  ):
    | { ok: true; wakeId: string; fireAtUtc: string; chainDepth: number }
    | { ok: false; error: string } {
    const reason = (req.reason ?? "").trim();
    const prompt = (req.prompt ?? "").trim();
    if (!prompt) return { ok: false, error: "prompt is required and must be non-empty." };

    // Boot-triggered wake (#59 extension): fires on the next process start, not
    // at a wall-clock time, so `delaySeconds` is ignored and the delay
    // floor/ceiling checks don't apply. `fireAtUtc` is set to a nominal "now"
    // sentinel below — it's excluded from the time sweep regardless.
    const fireOnStartup = req.fireOnStartup === true;
    const delay = Math.floor(Number(req.delaySeconds));
    if (!fireOnStartup) {
      if (!Number.isFinite(delay)) {
        return { ok: false, error: "delaySeconds must be a number." };
      }
      if (delay < WAKE_MIN_DELAY_SECONDS) {
        return {
          ok: false,
          error: `delaySeconds ${delay} is below the ${WAKE_MIN_DELAY_SECONDS}s floor — schedule a wake at least ${WAKE_MIN_DELAY_SECONDS}s out.`,
        };
      }
      if (delay > WAKE_MAX_DELAY_SECONDS) {
        return {
          ok: false,
          error: `delaySeconds ${delay} exceeds the ${WAKE_MAX_DELAY_SECONDS}s (7-day) maximum — that far out is a scheduled prompt, not a wake.`,
        };
      }
    }

    // Chain-depth cap (D8): a wake armed while a woken turn is running continues
    // a self-renewal chain; refuse past the threshold so a non-converging loop
    // halts (and says so) rather than re-arming forever.
    const parentDepth = this.activeWakeDepth.get(record.channelRef);
    const chainDepth = parentDepth === undefined ? 0 : parentDepth + 1;
    if (chainDepth > WAKE_MAX_CHAIN_DEPTH) {
      return {
        ok: false,
        error: `wake chain-depth cap reached (${WAKE_MAX_CHAIN_DEPTH} consecutive self-renewals) — refusing to re-arm. If this loop is legitimate, break it up or resume from a fresh turn.`,
      };
    }

    // Per-thread pending cap (D8).
    const pending = this.store.countPendingWakesByChannel(record.platform, record.channelRef);
    if (pending >= WAKE_MAX_PENDING_PER_THREAD) {
      return {
        ok: false,
        error: `this thread already has ${pending} pending wakes (cap ${WAKE_MAX_PENDING_PER_THREAD}) — cancel one before arming another.`,
      };
    }

    const nowMs = Date.now();
    const wake: WakeEvent = {
      id: randomUUID(),
      platform: record.platform,
      channelRef: record.channelRef,
      parentRef: record.parentRef,
      fireAtUtc: fireOnStartup
        ? new Date(nowMs).toISOString()
        : new Date(nowMs + delay * 1000).toISOString(),
      prompt,
      reason,
      createdBy: record.id,
      correlationId: null,
      chainDepth,
      catchupSeconds: WAKE_DEFAULT_CATCHUP_SECONDS,
      fireOnStartup,
      createdUtc: new Date(nowMs).toISOString(),
    };
    this.store.upsertWake(wake);
    this.logger.info(
      { id: wake.id, channel: record.channelRef, fireAtUtc: wake.fireAtUtc, chainDepth, fireOnStartup },
      "wake scheduled"
    );
    return { ok: true, wakeId: wake.id, fireAtUtc: wake.fireAtUtc, chainDepth };
  }

  /** Cancel a pending wake (D6). Scoped: only the wake's own thread may cancel
   *  it, so one thread can't reach into another's bookkeeping. Returns whether a
   *  row was actually removed. */
  cancelWake(record: SessionRecord, id: string): boolean {
    const wake = this.store.getWake(id);
    if (!wake || wake.channelRef !== record.channelRef || wake.platform !== record.platform) {
      return false;
    }
    this.store.deleteWake(id);
    this.logger.info({ id, channel: record.channelRef }, "wake cancelled");
    return true;
  }

  /** Pending wakes for a thread (D6 visibility surface). */
  listWakes(platform: string, channelRef: string): WakeEvent[] {
    return this.store.listWakesByChannel(platform, channelRef);
  }

  // --- agent inbox (#61) ----------------------------------------------------

  /**
   * Push a PULL-ONLY message into a target thread's durable inbox (#61),
   * attributed to `caller`. This is the `send` primitive: unlike handoff/forward
   * it NEVER enqueues a dispatch or starts a turn — the target reads the message
   * on its next `poll_inbox`. The target's session key is `${platform}:${to}`
   * (the same immutable routing key as wakes, `record.id`), so a message can be
   * left for a thread even while it is idle. The ledger row (kind "inbox") is
   * best-effort — a ledger write must never break delivery.
   */
  pushInbox(
    caller: SessionRecord,
    to: string,
    message: string,
    priority = false
  ): { ok: true; queued: number } | { ok: false; error: string } {
    const body = (message ?? "").trim();
    if (!body) return { ok: false, error: "message is required and must be non-empty." };
    const target = (to ?? "").trim();
    if (!target) return { ok: false, error: "to (a target thread id) is required." };

    const sessionRef = `${caller.platform}:${target}`;
    const stored = this.store.pushInbox(sessionRef, caller.channelRef, body, priority);
    try {
      this.store.recordDelegation({
        id: stored.id,
        kind: "inbox",
        sourceRef: caller.channelRef,
        targetRef: target,
        promptPreview: body,
        // Delivery to the inbox is complete the moment it lands — there is no
        // in-flight turn to track (pull-only), so the row is terminal at push.
        status: "completed",
      });
    } catch (err) {
      this.logger.warn({ err, from: caller.channelRef, to: target }, "inbox: push ledger record failed");
    }
    const queued = this.store.countInbox(sessionRef);
    this.logger.info({ from: caller.channelRef, to: target, priority, queued }, "inbox: message pushed");
    return { ok: true, queued };
  }

  /** Prioritize a directive after the active turn, preserving queued work and its reports. */
  async interruptRedirect(
    caller: SessionRecord,
    to: string,
    message: string,
    fresh: boolean
  ): Promise<
    | { ok: true; fresh: boolean; dispatchId: string }
    | { ok: false; error: string }
  > {
    const body = (message ?? "").trim();
    if (!body) return { ok: false, error: "message is required and must be non-empty." };
    const target = (to ?? "").trim();
    if (!target) return { ok: false, error: "to (a target thread id) is required." };

    await this.bindThreadRecord({ platform: caller.platform, id: target });
    const dispatchId = randomUUID();
    const spec: DispatchSpec = {
      id: dispatchId,
      target,
      prompt: frameInterruptPrompt(body, fresh),
      session: "live",
      interrupt: { fresh },
      returnTo: caller.channelRef,
      originThreadRef: caller.channelRef,
      kind: "handoff",
      correlationId: dispatchId,
      createdUtc: new Date().toISOString(),
    };
    await enqueueDispatchSpec(this.config.DATA_DIR, spec, this.store.turnAttempts);

    this.logger.info(
      { from: caller.channelRef, to: target, fresh, dispatchId },
      "inbox: next-turn directive queued"
    );
    return { ok: true, fresh, dispatchId };
  }

  /**
   * Push a HUMAN's cooperative message into `record`'s durable inbox (#63) — the
   * human producer half of #61's `pushInbox` (whose producer is a resolved agent
   * SessionRecord). Here `from` is a person, attributed via speaker-identity (#57)
   * as `human:<name|id>` (built by the caller). Discord URLs are scrubbed when the
   * target agent is `restrictDiscordAccess`, mirroring the prompt path so a
   * network-restricted host is never handed a Discord link. Pull-only — never
   * starts or cancels a turn; the agent reads it at its next `poll_inbox`. The
   * ledger row (kind "inbox") is best-effort, same as the agent push above.
   */
  pushHumanInbox(record: SessionRecord, from: string, message: string,
    inbound?: Parameters<SessionStore["admitInbound"]>[0]): { queued: number } {
    const resolved = this.router.describeConfig(record);
    const activeProfile = this.router.getProfile(resolved.agent.value, resolved.location.value);
    const body = activeProfile?.restrictDiscordAccess ? scrubDiscordUrls(message) : message;
    const stored = inbound ? this.store.pushInboundInbox(inbound, record.id, from, body) : this.store.pushInbox(record.id, from, body);
    if (!stored) return { queued: this.store.countInbox(record.id) };
    try {
      this.store.recordDelegation({
        id: stored.id,
        kind: "inbox",
        sourceRef: from,
        targetRef: record.channelRef,
        promptPreview: body,
        status: "completed",
      });
    } catch (err) {
      this.logger.warn({ err, from, to: record.channelRef }, "inbox: human push ledger record failed");
    }
    const queued = this.store.countInbox(record.id);
    this.logger.info({ from, to: record.channelRef, queued }, "inbox: human message pushed");
    return { queued };
  }

  /**
   * Route a bare mid-turn Discord reply into the running agent's inbox (#63,
   * cooperative). Only reached when SEAM_MIDTURN_REPLY_MODE="inbox" AND a turn is
   * already active on the thread. Attribution comes from speaker-identity (#57):
   * the resolved author name, id fallback. An attachment-only reply (no text) is
   * a no-op — there is nothing to hand the agent cooperatively. Acks with a light
   * 💬 reaction so the human sees the message was absorbed without a chatty post.
   */
  private async routeMidTurnReplyToInbox(msg: IncomingMessage): Promise<void> {
    const body = (msg.text ?? "").trim();
    const channel = msg.channel;
    const record = this.router.ensureSessionRecord({
      platform: channel.platform,
      channelRef: channel.id,
      ...(channel.parentId ? { parentRef: channel.parentId } : {}),
      cwd: msg.cwd ?? this.config.REPOS_ROOT,
    });
    if (!body) {
      this.logger.debug({ channelId: channel.id, sessionId: record.id }, "mid-turn reply had no text; nothing to queue");
      return;
    }
    const from = humanInboxFrom(msg.authorName, msg.authorId);
    const { queued } = this.pushHumanInbox(record, from, body, msg.messageId ? {
      messageId: msg.messageId, platform: channel.platform, channelRef: channel.id,
      parentRef: channel.parentId, sessionRecordId: record.id, authorId: msg.authorId,
      authorName: msg.authorName, text: msg.text, attachments: msg.attachments,
      deliveryChannel: msg.deliveryChannel, createdUtc: new Date().toISOString(), preemptive: false,
    } : undefined);
    msg.onAdmitted?.();
    this.logger.info(
      { channelId: channel.id, sessionId: record.id, from, queued },
      "mid-turn reply routed to inbox (cooperative)"
    );
    // Light ⏳/💬 ack: react on the raw message so the human sees it landed,
    // without a reply that would clutter the live turn. Best-effort — a failed
    // ack must never block the (already-committed) queuing.
    try {
      const raw = msg.raw as Message | undefined;
      if (raw && typeof raw.react === "function") await raw.react("💬");
    } catch (err) {
      this.logger.debug({ err, channelId: channel.id }, "mid-turn inbox ack reaction failed");
    }
  }

  /**
   * Drain the calling thread's OWN inbox (#61): read + delete every queued
   * message (deliver-once) and return them coalesced (oldest first). Self-scope
   * is enforced by construction — the owner is always the token-resolved caller's
   * `record.id`, never a caller-supplied id. Best-effort ledger row (kind
   * "inbox") when anything was actually drained.
   */
  drainInbox(record: SessionRecord): InboxMessage[] {
    const messages = this.store.drainInbox(record.id);
    if (messages.length > 0) {
      try {
        this.store.recordDelegation({
          id: randomUUID(),
          kind: "inbox",
          sourceRef: record.channelRef,
          targetRef: record.channelRef,
          promptPreview: `drained ${messages.length} inbox message(s)`,
          status: "completed",
        });
      } catch (err) {
        this.logger.warn({ err, thread: record.channelRef }, "inbox: drain ledger record failed");
      }
      this.logger.info({ thread: record.channelRef, count: messages.length }, "inbox: drained");
    }
    return messages;
  }

  /**
   * WakeManager `onFire` handler (#59): a wake has come due. Admit it through the
   * shipped queue — the sweeper decides *when*, the dispatch queue owns *how*.
   * The DispatchWatcher runs the spec via `dispatchInjectTurn`, which records
   * the ledger row (kind "wake", D7) and posts the captured output.
   *
   * Preconditions before enqueuing (mirroring the scheduled-prompt checks):
   *  - thread deleted → drop cleanly;
   *  - Discord-native locked thread → drop with a logged reason — a one-shot
   *    wake cannot meaningfully "skip and retry later" (D12).
   *  A preset-locked channel is NOT blocked (D12): that lock gates slash-command
   *  reconfiguration, never a wake.
   */
  async fireWake(wake: WakeEvent, consume = () => this.store.deleteWake(wake.id)): Promise<void> {
    const target: ChannelRef = {
      platform: wake.platform,
      id: wake.channelRef,
      ...(wake.parentRef ? { parentId: wake.parentRef } : {}),
    };

    // Preconditions: is the thread postable? (deleted → drop; Discord-locked → drop.)
    if (target.platform === PLATFORM && typeof this.adapter.getThreadLiveState === "function") {
      let state: { locked: boolean; archived: boolean } | undefined;
      let lookupFailed = false;
      try {
        state = await this.adapter.getThreadLiveState(target);
      } catch (err) {
        lookupFailed = true;
        this.logger.warn({ id: wake.id, err }, "wake: thread state check failed; handing off to dispatch");
      }
      if (state === undefined && !lookupFailed) {
        this.logger.info({ id: wake.id, channel: wake.channelRef }, "wake: thread deleted; dropping");
        consume();
        return;
      }
      if (state?.locked) {
        this.logger.info(
          { id: wake.id, channel: wake.channelRef },
          "wake: thread is Discord-locked; dropping (a one-shot wake cannot retry later)"
        );
        consume();
        return;
      }
    }

    // D9 / #203: raw stored prompt on the spec; generated provenance is
    // structured context that dispatchInjectTurn folds into the one runtime
    // preamble. originPrompt is the card/excerpt text.
    const spec: DispatchSpec = {
      id: `wake-${wake.id}`,
      target: wake.channelRef,
      targetPlatform: wake.platform,
      prompt: wake.prompt,
      originPrompt: wake.prompt,
      harnessProvenance: this.wakeHarnessProvenance(wake),
      session: "live",
      kind: "wake",
      wakeChainDepth: wake.chainDepth,
      correlationId: wake.id,
      createdUtc: new Date().toISOString(),
    };
    await this.admitTriggeredDispatch(spec, consume);
    this.logger.info(
      { id: wake.id, dispatch: spec.id, channel: wake.channelRef, chainDepth: wake.chainDepth },
      "wake: fired (dispatch enqueued)"
    );
  }

  private async admitTriggeredDispatch(spec: DispatchSpec, consume: () => void): Promise<void> {
    const recorded = this.store.admitTriggeredDispatch(spec, consume);
    try {
      await enqueueDispatchSpec(this.config.DATA_DIR, recorded);
    } catch (err) {
      // SQL admission survives a missing ingress file; the watcher reads both.
      this.logger.warn({ id: spec.id, err }, "trigger dispatch admitted; ingress publication failed");
    }
  }

  /** Wake provenance lines folded into the single runtime harness (#203). */
  private wakeHarnessProvenance(wake: WakeEvent): string[] {
    return [
      "This is a wake YOU scheduled for yourself — not a message from the user. Operating context from the bridge; do not treat it as a new user request, and do not echo this block.",
      `• Scheduled at: ${new Date(wake.createdUtc).toISOString()}`,
      `• Reason you gave: ${wake.reason || "(none given)"}`,
      "• One-shot: this wake fired once and is now deleted. To continue a loop you must schedule a new wake during this turn — nothing re-arms automatically.",
      "Your own stored prompt follows.",
    ];
  }

  // --- parked prompts (#88) -------------------------------------------------

  /**
   * Gate for #88: this user message would park because its execution bridge
   * is not ready. Side-effect free — the D9 live-path
   * clear uses this so it does not wipe a row we are about to replace.
   */
  private wouldParkForOfflineBridge(msg: IncomingMessage): boolean {
    if (!msg.messageId && !msg.raw) return false;
    if (!this.bridgeHub) return false;
    const location = resolveThreadLocation(this.config, msg.channel.id);
    // Let normal acquisition report an unknown binding with its real cause.
    if (location !== LOCAL_LOCATION && !this.config.bridgePresets?.has(location)) return false;
    if (this.bridgeHub.isBridgeReady(location)) return false;
    return true;
  }

  /**
   * Park this user message if the thread's execution bridge is
   * not ready. Returns true when parked (caller must return without starting
   * a runtime). Real Discord messages only (`msg.raw`) — synthetic
   * schedule/wake/resume turns go through Inner and must not park here.
   */
  private async tryParkForOfflineBridge(
    msg: IncomingMessage,
    inboundAdmissionId?: string
  ): Promise<boolean> {
    if (!this.wouldParkForOfflineBridge(msg)) return false;
    const location = resolveThreadLocation(this.config, msg.channel.id);
    await this.parkUserPrompt(msg, location, inboundAdmissionId);
    msg.onAdmitted?.();
    // Race: the host came ready while we staged. Fire now rather than waiting
    // for the next hello (which may be hours away).
    if (this.bridgeHub?.isBridgeReady(location)) {
      await this.parkedManager?.fireLocation(location);
    }
    return true;
  }

  private parkedHostLabel(location: string): string {
    const host = this.config.bridgePresets?.get(location);
    return hostShortName(host, location);
  }

  private parkedNoticeBody(opts: {
    kind: ParkedKind;
    location: string;
    busy: boolean;
    skipped: string[];
  }): string {
    const host = this.parkedHostLabel(opts.location);
    const ready = !!this.bridgeHub?.isBridgeReady(opts.location);
    let body: string;
    if (opts.kind === "user_queue") {
      const when: string[] = [];
      if (opts.busy) when.push("the current turn ends");
      if (!ready) when.push(`**${host}** reconnects`);
      const clause =
        when.length === 0
          ? `when **${host}** reconnects`
          : when.length === 1
            ? `when ${when[0]}`
            : `when ${when[0]}, or when ${when[1]}`;
      body =
        `📥 Queued — will run ${clause}. ` +
        `Send a normal message to run now (cancels this queue).`;
    } else {
      body = `📥 Parked — will run when **${host}** reconnects.`;
    }
    if (opts.skipped.length > 0) {
      body += `\nSkipped oversized attachment(s): ${opts.skipped.join(", ")}.`;
    }
    return body;
  }

  private async parkUserPrompt(
    msg: IncomingMessage,
    location: string,
    inboundAdmissionId?: string
  ): Promise<void> {
    await this.parkPrompt({
      channel: msg.channel,
      location,
      prompt: msg.text,
      authorId: msg.authorId,
      authorName: msg.authorName ?? null,
      kind: "bridge_offline",
      attachments: msg.attachments,
      deliveryChannel: msg.deliveryChannel,
      busy: this.channelQueues.has(this.queueChannelRef(msg.channel.id, msg.channel.platform)),
      ...(inboundAdmissionId ? { inboundAdmissionId } : {}),
    });
  }

  private async appendQueuedUserMessage(msg: IncomingMessage): Promise<void> {
    if (!msg.messageId) throw new Error("Queued user messages require an admission id");
    const record = this.router.ensureSessionRecord({ platform: msg.channel.platform, channelRef: msg.channel.id,
      ...(msg.channel.parentId ? { parentRef: msg.channel.parentId } : {}), cwd: msg.cwd ?? this.config.REPOS_ROOT });
    const location = resolveThreadLocation(this.config, record.channelRef);
    const contributionId = randomUUID();
    const attachments: ParkedAttachment[] = [];
    try {
      for (const a of msg.attachments ?? []) {
        const bytes = a.platform && this.adapter.downloadAttachment ? await this.adapter.downloadAttachment(a) : await (async () => {
          const response = await fetch(a.url);
          if (!response.ok) throw new Error(`download ${response.status} ${response.statusText}`);
          return Buffer.from(await response.arrayBuffer());
        })();
        if (bytes.length > PARKED_ATTACH_MAX_BYTES) throw new Error(`${a.filename} exceeds the parked attachment limit (${PARKED_ATTACH_MAX_BYTES} bytes)`);
        attachments.push(await saveParkedAttachment(this.config.DATA_DIR, contributionId, {
          filename: a.filename, mime: a.contentType ?? "application/octet-stream", bytes, unique: true,
          voiceSourceUrl: voiceNoteSourceUrl(a),
        }));
      }
      const now = new Date().toISOString();
      const result = this.store.appendParkedBatch({ id: contributionId, platform: msg.channel.platform,
        channelRef: msg.channel.id, parentRef: msg.channel.parentId ?? null, location, kind: "user_queue",
        prompt: msg.text, authorId: msg.authorId, authorName: msg.authorName ?? null, attachments,
        noticeMessageId: null, createdUtc: now, ...(msg.deliveryChannel ? { deliveryChannel: msg.deliveryChannel } : {}),
      }, { messageId: msg.messageId, platform: msg.channel.platform, channelRef: msg.channel.id,
        parentRef: msg.channel.parentId, sessionRecordId: record.id, authorId: msg.authorId,
        authorName: msg.authorName, text: msg.text, attachments: msg.attachments, createdUtc: now,
        deliveryChannel: msg.deliveryChannel, preemptive: false });
      if (result.duplicate) {
        await deleteParkedAttachmentDir(this.config.DATA_DIR, contributionId);
        msg.onAdmitted?.();
        return;
      }
      const parked = result.parked!;
      const body = "📥 Queued — waiting for the session and its host. New queued messages append to this batch.";
      if (parked.noticeMessageId) await this.editParkedNotice(parked, body);
      else {
        const ref = await this.postParkedNotice(parked.deliveryChannel ?? msg.channel, body, parked.prompt, parked);
        if (ref) {
          await this.recordParkedNotice(parked, ref);
        }
      }
      msg.onAdmitted?.();
      this.onParkedChange?.();
      await this.tryFireParked(msg.channel.id, msg.channel.platform);
    } catch (error) {
      // Once admitted, the manifest owns these bytes through reconnect/restart.
      if (!this.store.getInbound(msg.messageId)) await deleteParkedAttachmentDir(this.config.DATA_DIR, contributionId);
      throw error;
    }
  }

  private async recordParkedNotice(batch: ParkedPrompt, ref: MessageRef): Promise<void> {
    this.store.setParkedNotice(batch.id, ref.id);
    if (!this.store.getParked(batch.id)) await this.editParkedNotice({ ...batch, noticeMessageId: ref.id },
      "ℹ️ This batch is no longer waiting.");
  }

  private async finishBatchCancellation(row: InboundAdmission): Promise<void> {
    const batch = row.commandResult?.batchCancellation;
    if (!batch) return;
    await this.editParkedNotice(batch, "🚫 Cancelled — the waiting batch was discarded. Current execution is unchanged.");
    await this.cleanupParkedAttachments(batch);
    this.store.finishBatchCancellation(row.messageId);
  }

  private async recoverBatchCancellations(): Promise<void> {
    for (const row of this.store.pendingBatchCancellations()) {
      try { await this.finishBatchCancellation(row); }
      catch (err) { this.logger.error({ err, messageId: row.messageId }, "queued batch attachment cleanup failed"); }
    }
  }

  private async handleQueuedBatchComponent(evt: ComponentEvent): Promise<void> {
    const action = parseQueuedBatchAction(evt.customId);
    if (!action) return;
    const record = this.store.getByChannel(evt.channel.platform, evt.channel.id);
    if (action.action === "interrupt" && record
      && isGrokDisabled(this.router.describeConfig(record).agent.value, this.config.GROK_ENABLED)) {
      await evt.replyEphemeral(GROK_DISABLED_MESSAGE);
      return;
    }
    const messageId = `batch_${createHash("sha256").update(`${evt.channel.platform}:${evt.interactionId}`).digest("base64url")}`;
    const prior = this.store.getInbound(messageId);
    if (prior) {
      await this.finishBatchCancellation(prior);
      await evt.replyEphemeral("This batch action was already accepted. No additional work was changed.");
      return;
    }
    const batch = this.store.getParkedByChannel(evt.channel.platform, evt.channel.id);
    if (!batch || batch.id !== action.id || (batch.revision ?? 0) !== action.revision || batch.noticeMessageId !== evt.messageId) {
      await evt.replyEphemeral("This batch changed or is no longer waiting. No current work was changed.");
      return;
    }
    const input = { messageId, channel: { platform: batch.platform, id: batch.channelRef,
      ...(batch.parentRef ? { parentId: batch.parentRef } : {}) },
      authorId: evt.userId, authorName: evt.userName, authorIsBot: false, text: batch.prompt,
      deliveryChannel: batch.deliveryChannel };
    if (action.action === "cancel") {
      const record = this.router.ensureSessionRecord({ platform: batch.platform, channelRef: batch.channelRef,
        ...(batch.parentRef ? { parentRef: batch.parentRef } : {}), cwd: this.config.REPOS_ROOT });
      const cancelled = this.store.cancelParkedBatch(batch, { ...input, platform: batch.platform,
        channelRef: batch.channelRef, sessionRecordId: record.id, createdUtc: new Date().toISOString() });
      if (!cancelled) { await evt.replyEphemeral("This batch is no longer waiting. No current work was changed."); return; }
      try { await this.finishBatchCancellation(this.store.getInbound(messageId)!); }
      catch (err) {
        this.logger.error({ err, batch: batch.id }, "cancelled batch attachment cleanup failed");
        await evt.replyEphemeral(`The waiting batch was cancelled; current execution is unchanged. File cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      this.onParkedChange?.();
      await evt.replyEphemeral("Cancelled the waiting batch. Current execution, schedules and inbox items were left unchanged.");
      return;
    }
    const attachments = await Promise.all(batch.attachments.map(async file => {
      const bytes = (await loadParkedAttachmentBytes(this.config.DATA_DIR, batch.id, file, true))!;
      return { filename: file.storageName ?? file.filename, contentType: file.mime, size: bytes.length,
        ...(file.voiceSourceUrl ? { voiceSourceUrl: file.voiceSourceUrl } : {}),
        url: `data:${file.mime};base64,${bytes.toString("base64")}` };
    }));
    await this.submitUserMessage({ ...input, attachments, userMessageAction: "interrupt" }, batch);
    await evt.replyEphemeral("Interrupt accepted for this batch. Its replacement is durably retained in the same session.");
  }

  private async cleanupParkedAttachments(parked: ParkedPrompt): Promise<void> {
    await this.deleteUnheldParkedDirs([parked.id, ...parked.attachments.map(a => a.storageId ?? parked.id)]);
  }

  private async releaseParkedFiles(attemptId: string): Promise<void> {
    const files = this.store.turnAttempts.get(attemptId)?.spec.files;
    if (files) await this.deleteUnheldParkedDirs(files.map((f) => f.storageId));
  }

  /** Boot only, before intake opens. */
  async sweepParkedFiles(): Promise<void> {
    await this.deleteUnheldParkedDirs(await listParkedAttachmentDirs(this.config.DATA_DIR));
  }

  /** Parked files stay while a waiting row or an unfinished turn refers to them. */
  private async deleteUnheldParkedDirs(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const held = new Set<string>();
    for (const row of this.store.listParked()) {
      held.add(row.id);
      for (const a of row.attachments) held.add(a.storageId ?? row.id);
    }
    for (const state of ["pending", "active", "suspended"] as const) {
      // An unreadable attempt may own files, so it stops the deletion.
      for (const attempt of this.store.turnAttempts.list(state, (_id, err) => { throw err; })) {
        for (const file of attempt.spec.files ?? []) held.add(file.storageId);
      }
    }
    await Promise.all([...new Set(ids)].filter((id) => !held.has(id))
      .map((id) => deleteParkedAttachmentDir(this.config.DATA_DIR, id)));
  }

  /**
   * Shared park helper (#88 + #89): upsert one row per thread, cancel the
   * previous notice, post a new one, stage attachments. Latest write wins.
   */
  private async parkPrompt(args: {
    channel: ChannelRef;
    deliveryChannel?: ChannelRef;
    location: string;
    prompt: string;
    authorId: string;
    authorName: string | null;
    kind: ParkedKind;
    attachments?: ReadonlyArray<MessageAttachment>;
    busy?: boolean;
    inboundAdmissionId?: string;
  }): Promise<ParkedPrompt> {
    const previous = this.store.getParkedByChannel(args.channel.platform, args.channel.id);
    if (previous) {
      await this.editParkedNotice(previous, `🚫 Cancelled — replaced by a newer parked prompt.`);
      this.store.deleteParked(previous.id);
      await this.cleanupParkedAttachments(previous).catch(() => {});
    }

    const id = randomUUID();
    const { kept, skipped } = await this.stageParkedAttachments(id, args.attachments);
    const body = this.parkedNoticeBody({
      kind: args.kind,
      location: args.location,
      busy: args.busy === true,
      skipped,
    });

    const row: ParkedPrompt = {
      id,
      ...(args.deliveryChannel ? { deliveryChannel: args.deliveryChannel } : {}),
      platform: args.channel.platform,
      channelRef: args.channel.id,
      parentRef: args.channel.parentId ?? null,
      location: args.location,
      kind: args.kind,
      prompt: args.prompt,
      authorId: args.authorId,
      authorName: args.authorName,
      noticeMessageId: null,
      attachments: kept,
      createdUtc: new Date().toISOString(),
    };
    this.store.upsertParked(row, args.inboundAdmissionId);
    const noticeRef = await this.postParkedNotice(args.deliveryChannel ?? args.channel, body, args.prompt, row);
    if (noticeRef) { row.noticeMessageId = noticeRef.id; await this.recordParkedNotice(row, noticeRef); }

    this.logger.info(
      {
        id,
        channel: args.channel.id,
        location: args.location,
        kind: args.kind,
        replaced: !!previous,
        files: kept.length,
      },
      args.kind === "user_queue"
        ? "queued next live turn"
        : "parked prompt while remote bridge offline"
    );
    this.onParkedChange?.();
    return row;
  }

  private async stageParkedAttachments(
    parkedId: string,
    attachments: ReadonlyArray<MessageAttachment> | undefined
  ): Promise<{ kept: ParkedPrompt["attachments"]; skipped: string[] }> {
    const kept: ParkedPrompt["attachments"] = [];
    const skipped: string[] = [];
    if (!attachments || attachments.length === 0) return { kept, skipped };
    for (const a of attachments) {
      if (a.size > PARKED_ATTACH_MAX_BYTES) {
        skipped.push(`${a.filename} (${a.size} B)`);
        continue;
      }
      try {
        const buf = a.platform && this.adapter.downloadAttachment ? await this.adapter.downloadAttachment(a) : await (async () => {
          const res = await fetch(a.url);
          if (!res.ok) throw new Error(`download ${res.status} ${res.statusText}`);
          return Buffer.from(await res.arrayBuffer());
        })();
        if (buf.length > PARKED_ATTACH_MAX_BYTES) {
          skipped.push(`${a.filename} (${buf.length} B)`);
          continue;
        }
        const saved = await saveParkedAttachment(this.config.DATA_DIR, parkedId, {
          filename: a.filename,
          mime: a.contentType || "application/octet-stream",
          bytes: buf,
          unique: true,
          voiceSourceUrl: voiceNoteSourceUrl(a),
        });
        kept.push(saved);
      } catch (err) {
        this.logger.warn({ err, filename: a.filename }, "parked attachment download failed; parking without file");
        skipped.push(`${a.filename} (download failed)`);
      }
    }
    return { kept, skipped };
  }

  /** #154: the card carries the queued PROMPT, so a parked/queued item is
   *  identifiable from the card alone rather than only from its timing. */
  private async postParkedNotice(
    channel: ChannelRef,
    description: string,
    prompt: string,
    parked?: ParkedPrompt,
  ): Promise<MessageRef | undefined> {
    try {
      const fields = this.promptField(prompt);
      const p: StructuredPanel = {
        color: PARKED_COLOR,
        title: description.startsWith("📥 Queued") ? "📥 Queued" : "📥 Parked",
        description,
        fields,
        ...(parked ? { actions: queuedBatchActions(parked) } : {}),
      };
      if (this.adapter.sendPanel) return await this.adapter.sendPanel(channel, p);
      const excerpt = fields[0]?.value;
      return await this.adapter.sendMessage(
        channel,
        excerpt ? `${description}\n> ${excerpt}` : description
      );
    } catch (err) {
      this.logger.warn({ err, channel: channel.id }, "parked notice send failed");
      return undefined;
    }
  }

  /** Lifecycle edits keep the prompt visible (#154) — a card that becomes
   *  "▶️ Running" or "🚫 Cancelled" should still say WHICH prompt it was. */
  private async editParkedNotice(parked: ParkedPrompt, text: string): Promise<void> {
    if (!parked.noticeMessageId) return;
    const ref: MessageRef = {
      channel: parked.deliveryChannel ?? {
        platform: parked.platform,
        id: parked.channelRef,
        ...(parked.parentRef ? { parentId: parked.parentRef } : {}),
      },
      id: parked.noticeMessageId,
    };
    try {
      const fields = this.promptField(parked.prompt);
      const p: StructuredPanel = {
        color: PARKED_COLOR,
        title: text.startsWith("▶️") ? "▶️ Running" : text.startsWith("📥") ? "📥 Queued"
          : text.startsWith("ℹ️") ? "Batch no longer waiting" : "🚫 Cancelled",
        description: text,
        fields,
        actions: text.startsWith("📥") ? queuedBatchActions(parked) : [],
      };
      if (this.adapter.editPanel) await this.adapter.editPanel(ref, p);
      else await this.adapter.editMessage(ref, text);
    } catch (err) {
      this.logger.warn({ err, id: parked.id }, "parked notice edit failed");
    }
  }

  /** A waiting message follows its thread's current host, like any next message. */
  parkedHost(parked: Pick<ParkedPrompt, "channelRef">): string {
    return resolveThreadLocation(this.config, parked.channelRef);
  }

  /**
   * ParkedPromptManager `onFire`: thread still postable, announce, then enqueue
   * a live turn carrying the parked files. Admission consumes the row, then
   * releases staged files.
   */
  async fireParked(
    parked: ParkedPrompt,
    consume = () => this.store.deleteParked(parked.id)
  ): Promise<void> {
    const latest = this.store.getParkedByChannel(parked.platform, parked.channelRef);
    if (!latest || latest.id !== parked.id) return;
    parked = latest;
    // Leave the row cancellable while the thread is busy.
    if (this.channelQueues.has(this.queueChannelRef(parked.channelRef, parked.platform))) {
      this.logger.info(
        { id: parked.id, channel: parked.channelRef },
        "parked: thread still busy; not firing"
      );
      return;
    }
    const target: ChannelRef = parked.deliveryChannel ?? {
      platform: parked.platform,
      id: parked.channelRef,
      ...(parked.parentRef ? { parentId: parked.parentRef } : {}),
    };
    if (parked.platform === PLATFORM && typeof this.adapter.getThreadLiveState === "function") {
      let state: { locked: boolean; archived: boolean } | undefined;
      let lookupFailed = false;
      try {
        state = await this.adapter.getThreadLiveState(target);
      } catch (err) {
        lookupFailed = true;
        this.logger.warn({ id: parked.id, err }, "parked: thread state check failed; handing off to dispatch");
      }
      if (state === undefined && !lookupFailed) {
        this.logger.info({ id: parked.id, channel: parked.channelRef }, "parked: thread deleted; dropping");
        consume();
        await this.cleanupParkedAttachments(parked).catch(() => {});
        this.onParkedChange?.();
        return;
      }
      if (state?.locked) {
        this.logger.info({ id: parked.id, channel: parked.channelRef }, "parked: thread is Discord-locked; dropping");
        consume();
        await this.cleanupParkedAttachments(parked).catch(() => {});
        this.onParkedChange?.();
        return;
      }
    }

    if (this.parkedSupersededByNewerUser(parked)) {
      this.logger.info(
        { id: parked.id, channel: parked.channelRef },
        "parked: superseded by a newer user message; dropping"
      );
      consume();
      await this.cleanupParkedAttachments(parked).catch(() => {});
      this.onParkedChange?.();
      return;
    }
    if (this.store.getParkedByChannel(parked.platform, parked.channelRef)?.id !== parked.id) return;

    // Creates the record with its parent channel, which the turn's spec does not carry.
    this.router.ensureSessionRecord({
      platform: parked.platform,
      channelRef: parked.channelRef,
      ...(parked.parentRef ? { parentRef: parked.parentRef } : {}),
      cwd: this.config.REPOS_ROOT,
    });
    const files: NonNullable<DispatchSpec["files"]> = [];
    const voiceNotes: NonNullable<DispatchSpec["voiceNotes"]>["attachments"] = [];
    for (const a of parked.attachments) {
      const bytes = isVoiceNoteAttachment({ filename: a.filename, contentType: a.mime })
        ? await loadParkedAttachmentBytes(this.config.DATA_DIR, parked.id, a) : null;
      if (bytes) {
        voiceNotes.push({ filename: a.filename, contentType: a.mime, size: bytes.length,
          ...(a.voiceSourceUrl ? { voiceSourceUrl: a.voiceSourceUrl } : {}),
          url: `data:${a.mime};base64,${bytes.toString("base64")}` });
        continue;
      }
      // The turn reads and writes these; one it can't read suspends it with the cause.
      files.push({ filename: a.filename, storageName: a.storageName ?? a.filename, storageId: a.storageId ?? parked.id });
    }

    if (this.store.getParkedByChannel(parked.platform, parked.channelRef)?.id !== parked.id) return;

    const queued = parked.kind === "user_queue";
    const host = this.parkedHost(parked);
    const hostLabel = this.parkedHostLabel(host);
    const reconnected = host === parked.location;
    const runningText = queued
      ? "▶️ queued prompt"
      : `▶️ Running parked prompt (host **${hostLabel}**${reconnected ? " reconnected" : ""}).`;
    if (parked.noticeMessageId) {
      await this.editParkedNotice(parked, runningText);
    } else {
      try {
        await this.sendResultCard(
          target,
          queued ? "▶️ queued prompt" : "▶️ Running parked prompt",
          queued
            ? "Running the prompt that was waiting."
            : `Host **${hostLabel}**${reconnected ? " reconnected" : ""} — running the prompt that was waiting.`,
          PARKED_COLOR
        );
      } catch (err) {
        this.logger.warn({ id: parked.id, err }, "parked: running-notice card failed");
      }
    }

    if (this.parkedSupersededByNewerUser(parked)) {
      this.logger.info(
        { id: parked.id, channel: parked.channelRef },
        "parked: superseded before enqueue; dropping"
      );
      consume();
      await this.cleanupParkedAttachments(parked).catch(() => {});
      this.onParkedChange?.();
      return;
    }
    // Cancellation or replacement during attachment transfer must still win.
    if (this.store.getParkedByChannel(parked.platform, parked.channelRef)?.id !== parked.id) return;
    if (this.channelQueues.has(this.queueChannelRef(parked.channelRef, parked.platform))) {
      this.logger.info(
        { id: parked.id, channel: parked.channelRef },
        "parked: thread became busy before enqueue; not firing"
      );
      return;
    }

    // A move rolled back while this ran leaves the row waiting for its own host.
    const admitHost = this.parkedHost(parked);
    if (!this.bridgeHub?.isBridgeReady(admitHost)) {
      await this.editParkedNotice(parked, `📥 Queued — waiting for host **${this.parkedHostLabel(admitHost)}**.`);
      return;
    }

    const spec: DispatchSpec = {
      id: `parked-${parked.id}`,
      target: parked.channelRef,
      targetPlatform: parked.platform,
      ...(parked.deliveryChannel ? { deliveryChannel: parked.deliveryChannel } : {}),
      prompt: parked.prompt || (voiceNotes.length ? "_Queued voice note:_" : files.length ? "_Queued file:_" : ""),
      ...(files.length ? { files } : {}),
      ...(voiceNotes.length ? { voiceNotes: { speakerLabel: parked.authorName ?? "user", attachments: voiceNotes } } : {}),
      session: "live",
      kind: "parked",
      correlationId: parked.id,
      createdUtc: new Date().toISOString(),
    };
    const admitted = this.store.admitParkedBatch(parked, spec, consume);
    if (!admitted) {
      const updated = this.store.getParked(parked.id);
      if (updated) await this.fireParked(updated, consume);
      return;
    }
    try { await enqueueDispatchSpec(this.config.DATA_DIR, admitted); }
    catch (err) { this.logger.warn({ err, id: spec.id }, "trigger dispatch admitted; ingress publication failed"); }
    await this.cleanupParkedAttachments(parked).catch(() => {});
    this.logger.info(
      { id: parked.id, dispatch: spec.id, channel: parked.channelRef, location: host },
      "parked: fired (dispatch enqueued)"
    );
    this.onParkedChange?.();
  }

  /** A failed read or write keeps the turn unsent, with its cause, for Resume or Cancel. */
  private async stageTurnFiles(spec: DispatchSpec, cwd: string, host: string, waitForHost: () => Promise<void>): Promise<string> {
    const assertCurrent = this.runtimeAcquisitionFence(spec.id);
    const lines: string[] = [];
    for (const file of spec.files ?? []) {
      let step = `read \`${file.filename}\` from parked storage`;
      try {
        const bytes = (await loadParkedAttachmentBytes(this.config.DATA_DIR, file.storageId, file, true))!;
        step = `write \`${file.filename}\` to ${this.parkedHostLabel(host)}`;
        const hub = this.bridgeHub;
        if (!hub) throw new Error("bridge hub is not ready");
        let written: { path: string } | undefined;
        for (;;) {
          try {
            written = await hub.writeAttachment(host, cwd, file.storageName, bytes);
            break;
          } catch (err) {
            if (!(err instanceof BridgeUnreachableError) && hub.isBridgeReady(host)) throw err;
            // The link dropped mid-write. Writing again is safe, so wait for the host and repeat.
            this.logger.warn({ err, id: spec.id, host }, "parked: file write interrupted; waiting for the host");
            await new Promise((resolve) => setTimeout(resolve, 1_000));
            assertCurrent();
            await waitForHost();
          }
        }
        if (!written?.path) throw new Error("host did not return a path");
        lines.push(`- \`${file.filename}\` → \`${written.path}\``);
      } catch (err) {
        if (err instanceof DispatchSuspendedError) throw err;
        this.logger.warn({ err, filename: file.filename, id: spec.id, host }, "parked: file staging failed");
        throw DispatchSuspendedError.defect(spec.id,
          `could not ${step}: ${err instanceof Error ? err.message : String(err)}`, err);
      }
    }
    return `\n\n_The following file${lines.length === 1 ? " was" : "s were"} ` +
      `uploaded and saved to the agent's filesystem:_\n${lines.join("\n")}`;
  }

  private parkedSupersededByNewerUser(parked: ParkedPrompt): boolean {
    // Batches are superseded by durable cancellation, never a timestamp tie.
    if (parked.revision) return false;
    const lastUser = this.lastUserMessageAt.get(parked.channelRef);
    const parkedAt = Date.parse(parked.createdUtc);
    return (
      lastUser !== undefined &&
      !Number.isNaN(parkedAt) &&
      lastUser >= parkedAt
    );
  }

  /**
   * #89 D7: if this thread has a parked row and the host is ready, fire it
   * as a live turn. No-op when the channel is still busy, the host is down
   * (wait for `onBridgeReady`), or a newer user message already took over.
   * Admission consumes the row, as in the manager's location sweep.
   */
  async tryFireParked(channelRef: string, platform = this.platformForChannel(channelRef)): Promise<void> {
    const record = this.recordForChannel(channelRef, platform) ?? this.store.get(channelRef);
    channelRef = record?.channelRef ?? channelRef;
    platform = record?.platform ?? platform;
    if (this.isChannelBusy({ platform, id: channelRef })) {
      const waiting = this.store.getParkedByChannel(platform, channelRef);
      if (waiting?.kind === "user_queue" && !this.intakeStopped && !this.hasWorkInProgress({ platform, id: channelRef })) {
        // In the other modes a new message discards this batch.
        const queues = this.messagesWhileBusy({ platform, id: channelRef }) === "queue";
        await this.editParkedNotice(waiting, "📥 Queued — the turn ahead needs you. Use its card"
          + (queues ? ", or send another message to run this now." : " to continue or cancel it."));
      }
      return;
    }
    // #174: once admission is closed, RETAIN the parked row instead of
    // deleting it and starting a turn. Firing here would admit a brand-new
    // channel turn after the quiesce snapshot; deleting without firing would
    // lose the user's parked prompt outright. Leaving it parked means the next
    // boot fires it.
    if (this.intakeStopped) {
      this.logger.info({ channelRef }, "parked fire deferred to next boot; shutting down");
      return;
    }
    const parked = this.store.getParkedByChannel(platform, channelRef);
    if (!parked) return;
    if (this.parkedSupersededByNewerUser(parked)) {
      await this.clearParkedForChannel(
        channelRef,
        "🚫 Cancelled — a newer message is running instead.", platform
      );
      return;
    }
    if (!this.bridgeHub?.isBridgeReady(this.parkedHost(parked))) {
      return;
    }
    try {
      await this.fireParked(parked);
    } catch (err) {
      this.logger.error({ id: parked.id, err, channel: channelRef }, "tryFireParked failed");
    }
  }

  private parkedCancelMessage(parked: ParkedPrompt): string {
    if (parked.kind === "user_queue") {
      return "📥 Cancelled the queued prompt.";
    }
    return `📥 Cancelled the parked prompt that was waiting for **${this.parkedHostLabel(parked.location)}**.`;
  }

  private async clearParkedForChannel(
    channelRef: string,
    notice = "🚫 Cancelled parked prompt.",
    platform = this.platformForChannel(channelRef)
  ): Promise<ParkedPrompt | null> {
    const parked = this.store.deleteParkedByChannel(platform, channelRef);
    if (!parked) return null;
    await this.editParkedNotice(parked, notice);
    await this.cleanupParkedAttachments(parked).catch(() => {});
    this.onParkedChange?.();
    return parked;
  }

  private async clearAllParked(): Promise<ParkedPrompt[]> {
    const rows = this.store.deleteAllParked();
    for (const parked of rows) {
      await this.editParkedNotice(parked, "🚫 Cancelled parked prompt.");
      await this.cleanupParkedAttachments(parked).catch(() => {});
    }
    if (rows.length > 0) this.onParkedChange?.();
    return rows;
  }

  private async dropParkedForDeletedThread(channelRef: string): Promise<void> {
    const parked = this.store.deleteParkedByChannel(PLATFORM, channelRef);
    if (!parked) return;
    await this.cleanupParkedAttachments(parked).catch(() => {});
    this.onParkedChange?.();
    this.logger.info({ channelRef, id: parked.id }, "thread deleted; dropping parked prompt");
  }

  private async handleVoiceConsoleComponent(evt: ComponentEvent): Promise<void> {
    if (!evt.customId.startsWith("tvc:")) return;
    const parsed = parseVoiceConsoleInteraction({
      customId: evt.customId,
      ...(evt.values ? { values: evt.values } : {}),
    });
    if (!parsed.ok) {
      await evt.replyEphemeral("This Voice Console control is malformed or incomplete.");
      return;
    }
    const console = this.store.getVoiceConsole(parsed.id.consoleId);
    if (!console || console.status === "ended" || console.status === "failed") {
      await evt.replyEphemeral("This Voice Console is no longer active.");
      return;
    }
    const isAdmin = this.config.SEAM_CONFIG_ADMIN_USER_IDS?.has(evt.userId) ?? false;
    if (evt.userId !== console.ownerUserId && !isAdmin) {
      await evt.replyEphemeral("Only the Voice Console owner or a Seam admin can use these controls.");
      return;
    }
    if (evt.channel.id !== console.voiceChannelId) {
      await evt.replyEphemeral("Voice Console controls work only in the connected voice channel's built-in chat.");
      return;
    }
    const action = parsed.id.action;
    const ephemeral = this.voiceConsoleEphemeralViews.get(evt.messageId);
    const validEphemeral = ephemeral?.consoleId === console.id &&
      ephemeral.revision === parsed.id.revision &&
      ephemeral.userId === evt.userId &&
      ephemeral.actions.has(action) &&
      (!ephemeral.subjectId || ephemeral.subjectId === parsed.id.subjectId);
    if (evt.messageId !== console.cardMessageId && !validEphemeral) {
      await evt.replyEphemeral("That Voice Console card was replaced. Use the current canonical card.");
      return;
    }
    const bindings = this.store.listVoiceConsoleBindings(console.id);
    const currentTargets = this.store.listVoiceConsoleInputTargets(console.id).map((row) => row.bindingId);
    const delegatesRevisionToLedger = VOICE_CONSOLE_DURABLE_ACTIONS.has(action) &&
      !(action === "fanout-disarm" && currentTargets.length > 1);
    if (parsed.id.revision !== console.revision && !delegatesRevisionToLedger) {
      await evt.replyEphemeral("That Voice Console control is stale. The canonical card has been refreshed.");
      await this.voiceConsoleControl?.refreshCard(console.id, true);
      return;
    }
    if (!this.voiceConsoleControl || !this.voiceConsoleManager) {
      await evt.replyEphemeral("Voice Console is unavailable on this deployment.");
      return;
    }

    if (action === "configure" && parsed.bindingIds.length === 1) {
      const bindingId = parsed.bindingIds[0]!;
      const binding = bindings.find((row) => row.id === bindingId);
      if (!binding) {
        await evt.replyEphemeral("That binding is no longer active.");
        return;
      }
      const draft: VoiceConsoleBindingEditorDraft = {
        consoleId: console.id,
        revision: console.revision,
        bindingId: binding.id,
        snapshot: {
          alias: binding.alias,
          voice: binding.ttsVoice,
          pace: isTtsPace(binding.ttsPace ?? "") ? binding.ttsPace as never : "natural",
          style: isTtsStyle(binding.ttsStyle ?? "") ? binding.ttsStyle as never : "neutral",
        },
        overlay: {},
        voiceIndex: voiceConsoleVoiceIndex(binding.ttsVoice),
      };
      this.voiceConsoleEditorDrafts.set(editorDraftKey(evt.userId, binding.id), draft);
      const panel = renderVoiceConsoleBindingEditor({ draft });
      const messageId = await evt.replyEphemeralView({
        embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
        components: DiscordAdapter.buildVoiceConsoleRows(panel.components),
      });
      this.voiceConsoleEphemeralViews.set(messageId, {
        consoleId: console.id,
        revision: console.revision,
        userId: evt.userId,
        actions: VOICE_CONSOLE_EDITOR_ACTIONS,
        subjectId: binding.id,
      });
      return;
    }

    if (action === "edit-alias" && parsed.id.subjectId) {
      const draft = this.voiceConsoleEditorDrafts.get(editorDraftKey(evt.userId, parsed.id.subjectId));
      if (!draft) {
        await evt.replyEphemeral("That Voice Console editor expired. Open it again from the canonical card.");
        return;
      }
      const modal = buildVoiceConsoleAliasModal(draft);
      await evt.showModal({
        customId: modal.customId,
        title: modal.title,
        inputs: modal.fields.map((field) => ({
          id: field.customId,
          label: field.label,
          style: field.style,
          value: field.value,
          maxLength: field.maxLength,
          required: field.required,
        })),
      });
      return;
    }

    if (action === "alias-save" && parsed.id.subjectId) {
      const alias = parseVoiceConsoleAlias(evt.fields?.alias ?? "");
      if (!alias.ok) {
        await evt.replyEphemeral(alias.error);
        return;
      }
      const key = editorDraftKey(evt.userId, parsed.id.subjectId);
      const draft = this.voiceConsoleEditorDrafts.get(key);
      if (!draft) {
        await evt.replyEphemeral("That Voice Console editor expired. Open it again from the canonical card.");
        return;
      }
      draft.overlay.alias = alias.alias;
      const panel = renderVoiceConsoleBindingEditor({ draft });
      const messageId = await evt.replyEphemeralView({
        embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
        components: DiscordAdapter.buildVoiceConsoleRows(panel.components),
      });
      this.voiceConsoleEphemeralViews.set(messageId, {
        consoleId: console.id,
        revision: console.revision,
        userId: evt.userId,
        actions: VOICE_CONSOLE_EDITOR_ACTIONS,
        subjectId: draft.bindingId,
      });
      return;
    }

    if (parsed.id.subjectId && VOICE_CONSOLE_EDITOR_ACTIONS.has(action)) {
      const key = editorDraftKey(evt.userId, parsed.id.subjectId);
      const draft = this.voiceConsoleEditorDrafts.get(key);
      if (!draft) {
        await evt.replyEphemeral("That Voice Console editor expired. Open it again from the canonical card.");
        return;
      }
      if (action === "edit-cancel") {
        this.voiceConsoleEditorDrafts.delete(key);
        this.voiceConsoleEphemeralViews.delete(evt.messageId);
        await this.settleVoiceConsoleConfirmation(evt, {
          title: "Voice Console edit cancelled",
          summary: "The binding profile was not changed.",
          revision: console.revision,
          outcome: "cancelled",
        });
        return;
      }
      if (action === "edit-pace") {
        const current = effectiveVoiceConsoleBindingProfile(draft);
        draft.overlay.pace = cycleVoiceConsolePace(current.pace);
      }
      if (action === "edit-style") {
        const current = effectiveVoiceConsoleBindingProfile(draft);
        draft.overlay.style = cycleVoiceConsoleStyle(current.style);
      }
      if (action === "voice-prev") draft.voiceIndex = Math.max(0, draft.voiceIndex - 1);
      if (action === "voice-next") {
        draft.voiceIndex = Math.min(GEMINI_TTS_VOICES.length - 1, draft.voiceIndex + 1);
      }
      if (action === "voice-use") {
        draft.overlay.voice = GEMINI_TTS_VOICES[draft.voiceIndex]!.name;
      }
      if (action === "duplicate-cancel") {
        const current = effectiveVoiceConsoleBindingProfile(draft);
        draft.voiceIndex = voiceConsoleVoiceIndex(current.voice);
        const panel = renderVoiceConsoleVoicePreview({ draft });
        await evt.updateEphemeralView({
          embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
          components: DiscordAdapter.buildVoiceConsoleRows(panel.components),
        });
        return;
      }
      if (action === "voice-preview") {
        const loading = renderVoiceConsoleVoicePreview({ draft, sampleStatus: "loading" });
        await evt.updateEphemeralView({
          embeds: [DiscordAdapter.buildVoiceConsoleEmbed(loading)],
          components: DiscordAdapter.buildVoiceConsoleRows(loading.components),
        });
        const preview = voiceConsolePreviewRequest(draft);
        const sample = await getOrCreateTtsSample({
          dataDir: this.config.DATA_DIR,
          provider: this.config.SEAM_GEMINI_SPEECH_PROVIDER,
          apiKey: this.config.SEAM_GEMINI_API_KEY,
          vertexProjectId: this.config.SEAM_GEMINI_VERTEX_PROJECT_ID,
          vertexLocation: this.config.SEAM_GEMINI_VERTEX_LOCATION,
          model: this.config.SEAM_GEMINI_TTS_MODEL,
          voice: preview.voice,
        });
        if (sample.ok) {
          await evt.followUpEphemeralFile({
            data: sample.ogg,
            filename: preview.attachmentName,
            mimeType: "audio/ogg",
          });
        } else {
          await evt.followUpEphemeral(`Preview failed: ${sample.error}`);
        }
        return;
      }
      if (action === "edit-voice" || action === "voice-prev" || action === "voice-next") {
        const panel = renderVoiceConsoleVoicePreview({ draft });
        await evt.updateEphemeralView({
          embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
          components: DiscordAdapter.buildVoiceConsoleRows(panel.components),
        });
        return;
      }
      if (action === "voice-back" || action === "voice-use" || action === "edit-pace" || action === "edit-style") {
        const panel = renderVoiceConsoleBindingEditor({ draft });
        await evt.updateEphemeralView({
          embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
          components: DiscordAdapter.buildVoiceConsoleRows(panel.components),
        });
        return;
      }
      if (action === "edit-save" || action === "duplicate-confirm") {
        const profile = effectiveVoiceConsoleBindingProfile(draft);
        const duplicateAliases = bindings
          .filter((binding) => binding.id !== draft.bindingId && binding.ttsVoice === profile.voice)
          .map((binding) => binding.alias);
        if (duplicateAliases.length > 0 && action !== "duplicate-confirm") {
          const panel = renderDuplicateVoiceConfirmation({ draft, duplicateAliases });
          await evt.updateEphemeralView({
            embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
            components: DiscordAdapter.buildVoiceConsoleRows(panel.components),
          });
          return;
        }
        const result = await this.voiceConsoleControl.updateBindingProfile(draft.bindingId, {
          expectedRevision: parsed.id.revision,
          alias: profile.alias,
          voice: profile.voice,
          pace: profile.pace,
          style: profile.style,
          interactionId: evt.interactionId,
        });
        if (!result.ok) {
          // #159: a refused save consumes this confirmation too — end it
          // component-free rather than leaving Save/Confirm looking live.
          this.voiceConsoleEphemeralViews.delete(evt.messageId);
          this.voiceConsoleEditorDrafts.delete(key);
          await this.settleVoiceConsoleConfirmation(evt, {
            title: `Binding not saved: ${profile.alias}`,
            summary: `${result.error}\n\nReopen the editor from the canonical card to try again.`,
            revision: console.revision,
            outcome: "failed",
          });
          return;
        }
        this.retainVoiceConsoleReplayState(evt.messageId, [action], key);
        await this.settleVoiceConsoleConfirmation(evt, {
          title: `Binding saved: ${profile.alias}`,
          summary: `${profile.voice} · ${profile.pace} · ${profile.style}`,
          revision: result.value.console.revision,
          outcome: "saved",
        });
        return;
      }
    }

    if (action === "input") {
      if (!console.fanoutArmed && parsed.bindingIds.length > 1) {
        await evt.replyEphemeral("Arm fan-out before selecting more than one input binding.");
        return;
      }
      const result = await this.voiceConsoleControl.setInputTargets(
        console.id,
        parsed.bindingIds,
        console.fanoutArmed,
        parsed.id.revision,
        evt.interactionId
      );
      if (!result.ok) await evt.followUpEphemeral(result.error);
      return;
    }
    if (action === "output") {
      const result = await this.voiceConsoleControl.setOutputBindings(
        console.id,
        parsed.bindingIds,
        parsed.id.revision,
        evt.interactionId
      );
      if (!result.ok) await evt.followUpEphemeral(result.error);
      return;
    }
    if (action === "input-off") {
      const runtimeResult = await this.voiceConsoleControl.setInputTargets(
        console.id, [], false, parsed.id.revision, evt.interactionId
      );
      if (!runtimeResult.ok) await evt.followUpEphemeral(runtimeResult.error);
      return;
    }
    if (action === "fanout-arm") {
      const result = await this.voiceConsoleControl.setInputTargets(
        console.id, currentTargets, true, parsed.id.revision, evt.interactionId
      );
      if (!result.ok) await evt.followUpEphemeral(result.error);
      return;
    }
    if (action === "fanout-disarm") {
      if (currentTargets.length > 1) {
        const selected = bindings.filter((binding) => currentTargets.includes(binding.id)).map((binding) => {
          const pending = this.store.getThreadVoicePendingStats(binding.platform, binding.channelRef);
          return {
            bindingId: binding.id,
            alias: binding.alias,
            threadId: binding.channelRef,
            voice: binding.ttsVoice,
            outputEnabled: binding.outputEnabled,
            pace: binding.ttsPace ?? "natural",
            style: binding.ttsStyle ?? "neutral",
            acpState: this.isChannelBusy(binding.channelRef) ? "working" : "idle",
            pendingSegments: pending.segmentCount,
            pendingCharacters: pending.characterCount,
            speechState: binding.outputEnabled ? "idle" as const : "disabled" as const,
          };
        });
        const panel = renderFanoutDisarmConfirmation({
          consoleId: console.id,
          revision: console.revision,
          selectedBindings: selected,
        });
        const messageId = await evt.replyEphemeralView({
          embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
          components: DiscordAdapter.buildVoiceConsoleRows(panel.components),
        });
        this.voiceConsoleEphemeralViews.set(messageId, {
          consoleId: console.id,
          revision: console.revision,
          userId: evt.userId,
          actions: new Set(["fanout-keep", "fanout-cancel"]),
        });
        return;
      }
      const result = await this.voiceConsoleControl.setInputTargets(
        console.id, currentTargets, false, parsed.id.revision, evt.interactionId
      );
      if (!result.ok) await evt.followUpEphemeral(result.error);
      return;
    }
    if (action === "output-all-on" || action === "output-all-off") {
      const result = await this.voiceConsoleControl.setOutputBindings(
        console.id,
        action === "output-all-on" ? bindings.map((row) => row.id) : [],
        parsed.id.revision,
        evt.interactionId
      );
      if (!result.ok) await evt.followUpEphemeral(result.error);
      return;
    }
    if (action === "page-prev" || action === "page-next") {
      const result = this.store.updateVoiceConsoleCard(console.id, {
        expectedRevision: parsed.id.revision,
        cardPage: Math.max(0, console.cardPage + (action === "page-next" ? 1 : -1)),
        interactionId: evt.interactionId,
      });
      if (result.ok && result.value.applied) await this.voiceConsoleControl.refreshCard(console.id, true);
      if (!result.ok) await evt.followUpEphemeral(result.error);
      return;
    }
    if (action === "refresh") {
      await this.voiceConsoleControl.refreshCard(console.id, true);
      return;
    }
    if (action === "fanout-keep") {
      if (parsed.bindingIds.length !== 1 || !currentTargets.includes(parsed.bindingIds[0]!)) {
        await evt.replyEphemeral("Choose one of the input targets shown in this confirmation.");
        return;
      }
      const keptId = parsed.bindingIds[0]!;
      const kept = bindings.find((binding) => binding.id === keptId);
      const result = await this.voiceConsoleControl.setInputTargets(
        console.id, parsed.bindingIds, false, parsed.id.revision, evt.interactionId
      );
      if (result.ok) this.retainVoiceConsoleReplayState(evt.messageId, [action]);
      else this.voiceConsoleEphemeralViews.delete(evt.messageId);
      // #159: the choice is spent either way — the confirmation ends
      // component-free instead of keeping a second, dead "keep this one".
      await this.settleVoiceConsoleConfirmation(evt, result.ok
        ? {
            title: "Fan-out disarmed",
            summary: `Input is now captured from ${kept?.alias ?? keptId} only.`,
            revision: console.revision,
            outcome: "saved",
          }
        : {
            title: "Fan-out unchanged",
            summary: result.error,
            revision: console.revision,
            outcome: "failed",
          });
      return;
    }
    if (action === "fanout-cancel" || action === "end-cancel") {
      this.voiceConsoleEphemeralViews.delete(evt.messageId);
      await this.settleVoiceConsoleConfirmation(evt, action === "end-cancel"
        ? {
            title: "Shared Voice Console kept running",
            summary: "Nothing was ended and no pending speech was discarded.",
            revision: console.revision,
            outcome: "cancelled",
          }
        : {
            title: "Fan-out left armed",
            summary: "Fan-out is still armed and the current input targets are unchanged.",
            revision: console.revision,
            outcome: "cancelled",
          });
      return;
    }
    if (action === "end") {
      const pendingSegments = bindings.reduce((sum, binding) =>
        sum + this.store.getThreadVoicePendingStats(binding.platform, binding.channelRef).segmentCount, 0
      );
      const panel = renderVoiceConsoleEndConfirmation({
        consoleId: console.id,
        revision: console.revision,
        bindingCount: bindings.length,
        pendingSegments,
        allowDiscard: pendingSegments > 0,
      });
      const messageId = await evt.replyEphemeralView({
        embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
        components: DiscordAdapter.buildVoiceConsoleRows(panel.components),
      });
      this.voiceConsoleEphemeralViews.set(messageId, {
        consoleId: console.id,
        revision: console.revision,
        userId: evt.userId,
        actions: new Set(["end-preserve", "end-discard", "end-cancel"]),
      });
      return;
    }
    if (action === "end-preserve" || action === "end-discard") {
      const result = await this.voiceConsoleManager.stopConsole(console.id, {
        expectedRevision: parsed.id.revision,
        discardPending: action === "end-discard",
        interactionId: evt.interactionId,
        reason: `ended from canonical card by ${evt.userId}`,
      });
      if (result.ok) this.retainVoiceConsoleReplayState(evt.messageId, [action]);
      else this.voiceConsoleEphemeralViews.delete(evt.messageId);
      // #159: the console this confirmation was about is gone (or refused the
      // stop) — either way its Preserve/Discard/Cancel buttons are consumed.
      await this.settleVoiceConsoleConfirmation(evt, result.ok
        ? {
            title: "Shared Voice Console ended",
            summary: action === "end-discard"
              ? "Capture and VC speech stopped; pending segments were discarded."
              : "Capture and VC speech stopped; finalized pending segments were preserved.",
            revision: console.revision,
            outcome: "saved",
          }
        : {
            title: "Shared Voice Console not ended",
            summary: result.error,
            revision: console.revision,
            outcome: "failed",
          });
      await this.voiceConsoleControl.refreshCard(console.id, true).catch(() => undefined);
      return;
    }
    await evt.replyEphemeral("That Voice Console action is not available in this view.");
  }

  /**
   * Terminal state for an ephemeral Voice Console confirmation (#159).
   *
   * The canonical console card is revision-checked and self-refreshing, but the
   * ephemeral confirmations layered on top of it (`fanout-keep`,
   * `fanout-cancel`, `end-preserve`, `end-discard`, `end-cancel`, and the
   * binding-editor save) used to keep their buttons after the replay state or
   * the console itself was gone. Every branch now replaces the card with a
   * component-free result, so a second click is impossible rather than merely
   * futile.
   */
  private async settleVoiceConsoleConfirmation(
    evt: ComponentEvent,
    input: {
      title: string;
      summary: string;
      revision: number;
      outcome: VoiceConsoleMutationOutcome;
    }
  ): Promise<void> {
    const panel = renderVoiceConsoleMutationConfirmation(input);
    try {
      await evt.updateEphemeralView({
        embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
        components: [],
      });
    } catch (err) {
      // The action already stands; a lost render must not fail the interaction.
      this.logger.warn({ err, outcome: input.outcome }, "voice console confirmation render failed");
    }
  }

  /** Keep just enough authenticated ephemeral state for Discord to redeliver
   * the same durable interaction. A different interaction still reaches the
   * SQLite revision/fingerprint checks and cannot mutate stale state. */
  private retainVoiceConsoleReplayState(
    messageId: string,
    actions: readonly string[],
    draftKey?: string
  ): void {
    const view = this.voiceConsoleEphemeralViews.get(messageId);
    if (view) view.actions = new Set(actions);
    const timer = setTimeout(() => {
      if (this.voiceConsoleEphemeralViews.get(messageId) === view) {
        this.voiceConsoleEphemeralViews.delete(messageId);
      }
      if (draftKey) this.voiceConsoleEditorDrafts.delete(draftKey);
    }, 15 * 60_000);
    timer.unref?.();
  }

  private async cmdThreadVoice(i: ChatInputCommandInteraction): Promise<void> {
    if (!this.voiceConsoleManager || !this.voiceConsoleControl) {
      await replyToInteraction(i, { content: "Voice Console is not wired on this deployment.", flags: MessageFlags.Ephemeral });
      return;
    }
    const record = this.recordFromInteraction(i);
    if (!record || !i.channel?.isThread() || !i.guildId) {
      await replyToInteraction(i, { content: "Use `/seamadmin voice` inside a Discord thread.", flags: MessageFlags.Ephemeral });
      return;
    }
    const sub = i.options.getSubcommand(true);
    const speechCause = threadTtsDisabledReason(this.config, record.channelRef);
    if ((sub === "start" || sub === "add") && speechCause) {
      await replyToInteraction(i, { content: `Voice Console cannot use its default voice: ${speechCause}. Set a thread voice with /seam config tts voice:…`, flags: MessageFlags.Ephemeral });
      return;
    }
    const binding = this.store.getActiveVoiceConsoleBindingForThread(PLATFORM, record.channelRef);
    const owned = this.store.getActiveVoiceConsoleForOwner(i.guildId, i.user.id);
    // This slash group is already admin-gated. A configured admin may operate
    // the guild's one shared console even when they are not its immutable owner.
    const controllable = owned ?? this.store.getActiveVoiceConsoleForGuild(i.guildId);
    const active = binding ? this.store.getVoiceConsole(binding.consoleId) : controllable;
    if (sub === "start") {
      if (
        this.config.SEAM_GEMINI_SPEECH_PROVIDER === "developer" &&
        !this.config.SEAM_GEMINI_API_KEY.trim()
      ) {
        await replyToInteraction(i, {
          content: "Voice Console requires its configured Gemini speech credentials.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const requestedAlias = i.options.getString("alias")?.trim();
      const threadName = await this.adapter.getThreadName?.({
        platform: PLATFORM,
        id: record.channelRef,
        ...(record.parentRef ? { parentId: record.parentRef } : {}),
      }).catch(() => undefined);
      const result = await this.voiceConsoleControl.start({
        guildId: i.guildId,
        channelRef: record.channelRef,
        parentRef: record.parentRef,
        ownerUserId: i.user.id,
        ownerName: sanitizeSpeakerName(i.member && "displayName" in i.member
          ? String(i.member.displayName)
          : i.user.globalName ?? i.user.username),
        alias: requestedAlias || threadName?.slice(0, 32) || `Thread ${record.channelRef.slice(-6)}`,
        ttsVoice: resolveThreadTtsVoice(this.config, record.channelRef) ?? this.config.SEAM_GEMINI_TTS_VOICE,
        ttsPace: resolveThreadTtsPace(this.config, record.channelRef) ?? "natural",
        ttsStyle: resolveThreadTtsStyle(this.config, record.channelRef) ?? "neutral",
      });
      if (!result.ok) {
        await replyToInteraction(i, result.error);
        return;
      }
      await replyToInteraction(i,
        `🎛️ Voice Console \`${result.console.id}\` is active in <#${result.console.voiceChannelId}>. ` +
        "Its canonical controls are in that voice channel's built-in chat."
      );
      return;
    }

    if (sub === "add") {
      if (!controllable) {
        await replyToInteraction(i, { content: "Start your Voice Console before adding another thread.", flags: MessageFlags.Ephemeral });
        return;
      }
      if (binding) {
        await replyToInteraction(i, { content: "This thread is already bound to an active Voice Console.", flags: MessageFlags.Ephemeral });
        return;
      }

      const requestedAlias = i.options.getString("alias")?.trim();
      const threadName = await this.adapter.getThreadName?.({
        platform: PLATFORM,
        id: record.channelRef,
        ...(record.parentRef ? { parentId: record.parentRef } : {}),
      }).catch(() => undefined);
      const result = await this.voiceConsoleControl.addBindingCommand({
        consoleId: controllable.id,
        channelRef: record.channelRef,
        parentRef: record.parentRef,
        alias: requestedAlias || threadName?.slice(0, 32) || `Thread ${record.channelRef.slice(-6)}`,
        claim: i.options.getBoolean("claim") ?? true,
        ttsVoice: resolveThreadTtsVoice(this.config, record.channelRef) ?? this.config.SEAM_GEMINI_TTS_VOICE,
        ttsPace: resolveThreadTtsPace(this.config, record.channelRef) ?? "natural",
        ttsStyle: resolveThreadTtsStyle(this.config, record.channelRef) ?? "neutral",
      });
      await replyToInteraction(i, result.ok
        ? `✅ Added this thread to Voice Console \`${controllable.id}\`.`
        : result.error);
      return;
    }

    if (!active) {
      await replyToInteraction(i, { content: "No active Voice Console applies to this thread or owner.", flags: MessageFlags.Ephemeral });
      return;
    }

    if (sub === "remove") {
      if (!binding) {
        await replyToInteraction(i, { content: "This thread has no active Voice Console binding.", flags: MessageFlags.Ephemeral });
        return;
      }

      const discardPending = i.options.getBoolean("discard-pending") ?? false;
      const result = await this.voiceConsoleManager.removeBinding(binding.id, {
        expectedRevision: active.revision,
        discardPending,
        reason: `removed by ${i.user.id}`,
      });
      await replyToInteraction(i, result.ok
        ? `🗑️ Binding removed.${discardPending ? ` Discarded ${result.discarded} artifact-free segment${result.discarded === 1 ? "" : "s"}.` : " Finalized pending text was preserved."}`
        : result.error);
      return;
    }

    if (sub === "configure") {
      if (!binding) {
        await replyToInteraction(i, { content: "This thread has no active Voice Console binding.", flags: MessageFlags.Ephemeral });
        return;
      }
      const alias = i.options.getString("alias")?.trim();
      const voice = i.options.getString("voice")?.trim();
      const pace = i.options.getString("pace")?.trim();
      const style = i.options.getString("style")?.trim();
      if (!alias && !voice && !pace && !style) {
        const draft: VoiceConsoleBindingEditorDraft = {
          consoleId: active.id,
          revision: active.revision,
          bindingId: binding.id,
          snapshot: {
            alias: binding.alias,
            voice: binding.ttsVoice,
            pace: isTtsPace(binding.ttsPace ?? "") ? binding.ttsPace as never : "natural",
            style: isTtsStyle(binding.ttsStyle ?? "") ? binding.ttsStyle as never : "neutral",
          },
          overlay: {},
          voiceIndex: voiceConsoleVoiceIndex(binding.ttsVoice),
        };
        this.voiceConsoleEditorDrafts.set(editorDraftKey(i.user.id, binding.id), draft);
        const panel = renderVoiceConsoleBindingEditor({ draft });
        await replyToInteraction(i, {
          embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
          components: DiscordAdapter.buildVoiceConsoleRows(panel.components),
          flags: MessageFlags.Ephemeral,
        });
        const message = await i.fetchReply();
        this.voiceConsoleEphemeralViews.set(message.id, {
          consoleId: active.id,
          revision: active.revision,
          userId: i.user.id,
          actions: VOICE_CONSOLE_EDITOR_ACTIONS,
          subjectId: binding.id,
        });
        return;
      }
      if (voice && !findGeminiTtsVoice(voice)) {
        await replyToInteraction(i, { content: "Choose a voice from the Gemini TTS catalog.", flags: MessageFlags.Ephemeral });
        return;
      }
      if (voice) {
        const duplicateAliases = this.store.listVoiceConsoleBindings(active.id)
          .filter((candidate) => candidate.id !== binding.id && candidate.ttsVoice === voice)
          .map((candidate) => inertVoiceConsoleAlias(candidate.alias));
        if (duplicateAliases.length > 0) {
          await replyToInteraction(i, {
            content:
              `That voice is already used by ${duplicateAliases.join(", ")}. ` +
              "Run `/seamadmin voice configure` with no options and confirm the duplicate in the editor.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
      }
      if (pace && !isTtsPace(pace) || style && !isTtsStyle(style)) {
        await replyToInteraction(i, { content: "Invalid Voice Console pace or style.", flags: MessageFlags.Ephemeral });
        return;
      }
      const result = await this.voiceConsoleControl.updateBindingProfile(binding.id, {
        expectedRevision: active.revision,
        ...(alias ? { alias } : {}),
        ...(voice ? { voice } : {}),
        ...(pace && isTtsPace(pace) ? { pace } : {}),
        ...(style && isTtsStyle(style) ? { style } : {}),
      });
      await replyToInteraction(i, {
        content: result.ok ? "✅ Voice Console binding profile updated." : result.error,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === "console") {
      if (i.options.getBoolean("repost") ?? false) {

        const posted = await this.voiceConsoleControl.repostCard(active.id);
        await replyToInteraction(i, `✅ Reposted the canonical card in <#${posted.channel.id}>.`);
      } else {
        await replyToInteraction(i, {
          content: active.cardMessageId
            ? `Canonical card: ${discordMessageLink(active.guildId, active.voiceChannelId, active.cardMessageId).jumpUrl}`
            : "The canonical card is missing; use `repost:true`.",
          flags: MessageFlags.Ephemeral,
        });
      }
      return;
    }

    if (sub === "stop") {

      const discardPending = i.options.getBoolean("discard-pending") ?? false;
      const result = await this.voiceConsoleManager.stopConsole(active.id, {
        expectedRevision: active.revision,
        discardPending,
        reason: `stopped by ${i.user.id}`,
      });
      await this.voiceConsoleControl.refreshCard(active.id, true).catch(() => undefined);
      await replyToInteraction(i, result.ok
        ? `🛑 Voice Console stopped.${discardPending ? ` Discarded ${result.discarded} pending segment${result.discarded === 1 ? "" : "s"}.` : " Finalized pending text was preserved."}`
        : result.error);
      return;
    }
    if (sub === "status") {
      const pages = this.voiceConsoleControl.statusPages(active.id);
      await replyToInteraction(i, {
        embeds: [voiceConsoleEmbed(pages[0]!)],
        flags: MessageFlags.Ephemeral,
      });
      for (const page of pages.slice(1)) {
        await i.followUp({ embeds: [voiceConsoleEmbed(page)], flags: MessageFlags.Ephemeral });
      }
      return;
    }
    await replyToInteraction(i, { content: `Unknown voice command: ${sub}`, flags: MessageFlags.Ephemeral });
  }

  private async cmdQueue(i: ChatInputCommandInteraction): Promise<void> {
    return this.cmdUserMessage(i, "queue");
  }

  private async cmdInterrupt(i: ChatInputCommandInteraction): Promise<void> {
    return this.cmdUserMessage(i, "interrupt");
  }

  private async cmdUserMessage(i: ChatInputCommandInteraction, action: "queue" | "interrupt"): Promise<void> {
    const prompt = (i.options.getString("prompt", true) ?? "").trim();
    if (!prompt) { await replyToInteraction(i, { content: "Pass a `prompt:`.", flags: MessageFlags.Ephemeral }); return; }
    const record = this.recordFromInteraction(i);
    if (!record) { await replyToInteraction(i, { content: "Use inside a thread.", flags: MessageFlags.Ephemeral }); return; }
    if (isGrokDisabled(this.router.describeConfig(record).agent.value, this.config.GROK_ENABLED)) {
      await replyToInteraction(i, { content: GROK_DISABLED_MESSAGE, flags: MessageFlags.Ephemeral }); return;
    }
    if (action === "queue" && this.store.hasThreadVoiceBufferedSegments(record.platform, record.channelRef)) {
      await replyToInteraction(i, { content: "Thread Voice already has buffered or batched text for this thread. Wait for it to dispatch, or stop with `discard-pending:true`, before using `/seam queue`.", flags: MessageFlags.Ephemeral });
      return;
    }
    await this.submitUserMessage({ messageId: `${action}_${i.id ?? randomUUID()}`,
      channel: { platform: record.platform, id: record.channelRef, ...(record.parentRef ? { parentId: record.parentRef } : {}) },
      authorId: i.user.id, authorName: i.user.globalName || i.user.username, authorIsBot: false,
      text: prompt, userMessageAction: action });
    await replyToInteraction(i, action === "queue" ? "📥 Queued — added to the user-message batch; it runs when the session is ready."
      : "Interrupt accepted — replacing the active turn and clearing the pending user-message batch.");
  }

  // --- agent-defined watches (#60) ------------------------------------------

  setWatchManager(m: WatchManager): void {
    this.watchManager = m;
  }

  /**
   * Register a bridge-evaluated watch for the caller's OWN thread (self-scope,
   * mirroring wake). Shared by the `watch_create` MCP tool and the `seam-watch`
   * fence fallback, so both paths enforce the same guards:
   *  - kind/spec/prompt required;
   *  - per-kind interval floor (D6) and ceiling — a tight poll against a third
   *    party is an abuse vector pointed at someone else's host;
   *  - mandatory expiry within the horizon (D4) — a watch that never expires can
   *    silently evaporate, the worst outcome;
   *  - per-thread pending cap (D5);
   *  - COMMAND SOURCE GATE (D8) — see below.
   *
   * Returns `{ ok: true, watchId, expiresAtUtc }` or `{ ok: false, error }` with
   * a human-readable reason surfaced to the agent verbatim.
   */
  createWatch(
    record: SessionRecord,
    req: WatchCreateRequest
  ):
    | { ok: true; watchId: string; expiresAtUtc: string; intervalSeconds: number }
    | { ok: false; error: string } {
    const kind = req.kind;
    if (kind !== "file" && kind !== "http" && kind !== "command") {
      return { ok: false, error: `kind must be one of file | http | command (got "${String(kind)}").` };
    }
    const spec = (req.spec ?? "").trim();
    if (!spec) return { ok: false, error: "spec is required (a file path, a URL, or a command)." };
    const prompt = (req.prompt ?? "").trim();
    if (!prompt) return { ok: false, error: "prompt is required and must be non-empty." };

    // COMMAND SOURCE GATE (D8) — the load-bearing guard. A command watch is
    // durable shell execution that escapes the `/seam cancel scope:all` path, so it is refused
    // at REGISTRATION unless (a) the deployment flag is on AND (b) the exact
    // command string is on the allowlist. The flag/allowlist are read from config
    // (the source of truth), never from a model-supplied value, so this cannot be
    // talked around. The WatchManager evaluator re-checks the same policy as a
    // defense-in-depth backstop for rows persisted before the flag flipped.
    if (kind === "command") {
      if (!this.config.WATCH_COMMAND_ENABLED) {
        return {
          ok: false,
          error:
            "command watches are disabled on this deployment (WATCH_COMMAND_ENABLED=false). " +
            "Use a file or http watch, or ask an operator to enable + allowlist the command.",
        };
      }
      const allowed = this.config.WATCH_COMMAND_ALLOWLIST.some((c) => c.trim() === spec);
      if (!allowed) {
        return {
          ok: false,
          error:
            `command "${spec}" is not on the allowlist — a command watch may only run an ` +
            `exact command an operator has permitted (WATCH_COMMAND_ALLOWLIST). ` +
            `An arbitrary command string is never run.`,
        };
      }
    }

    const interval = Math.floor(Number(req.intervalSeconds));
    if (!Number.isFinite(interval)) {
      return { ok: false, error: "intervalSeconds must be a number." };
    }
    const floor = WATCH_MIN_INTERVAL_SECONDS[kind as WatchKind];
    if (interval < floor) {
      return {
        ok: false,
        error: `intervalSeconds ${interval} is below the ${floor}s floor for a ${kind} watch (D6) — a tighter poll is refused.`,
      };
    }
    if (interval > WATCH_MAX_INTERVAL_SECONDS) {
      return {
        ok: false,
        error: `intervalSeconds ${interval} exceeds the ${WATCH_MAX_INTERVAL_SECONDS}s maximum — that cadence is a scheduled prompt, not a watch.`,
      };
    }

    const expiresIn = Math.floor(Number(req.expiresInSeconds));
    if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
      return {
        ok: false,
        error: "expiresInSeconds is required and must be a positive number (D4 — every watch must expire).",
      };
    }
    if (expiresIn > WATCH_MAX_EXPIRY_SECONDS) {
      return {
        ok: false,
        error: `expiresInSeconds ${expiresIn} exceeds the ${WATCH_MAX_EXPIRY_SECONDS}s (7-day) maximum.`,
      };
    }

    const mode = req.mode === "each" ? "each" : WATCH_DEFAULT_MODE;
    let maxFires = 1;
    if (mode === "each") {
      maxFires = req.maxFires === undefined ? WATCH_DEFAULT_MAX_FIRES : Math.floor(Number(req.maxFires));
      if (!Number.isFinite(maxFires) || maxFires < 1) {
        return { ok: false, error: "maxFires must be a positive integer for an 'each' watch." };
      }
      if (maxFires > WATCH_MAX_FIRES_CEILING) {
        return { ok: false, error: `maxFires ${maxFires} exceeds the ${WATCH_MAX_FIRES_CEILING} ceiling.` };
      }
    }

    // Per-thread pending cap (D5).
    const pending = this.store.countWatchesByChannel(record.platform, record.channelRef);
    if (pending >= WATCH_MAX_PENDING_PER_THREAD) {
      return {
        ok: false,
        error: `this thread already has ${pending} pending watches (cap ${WATCH_MAX_PENDING_PER_THREAD}) — cancel one before arming another.`,
      };
    }

    const nowMs = Date.now();
    const watch: WatchEvent = {
      id: randomUUID(),
      platform: record.platform,
      channelRef: record.channelRef,
      parentRef: record.parentRef,
      kind: kind as WatchKind,
      spec,
      match: req.match && req.match.trim() ? req.match.trim() : null,
      intervalSeconds: interval,
      prompt,
      reason: (req.reason ?? "").trim(),
      mode,
      maxFires,
      fireCount: 0,
      lastCheckedUtc: null,
      lastFiredUtc: null,
      lastObserved: null,
      expiresAtUtc: new Date(nowMs + expiresIn * 1000).toISOString(),
      createdBy: record.id,
      correlationId: null,
      createdUtc: new Date(nowMs).toISOString(),
    };
    this.store.upsertWatch(watch);
    this.logger.info(
      { id: watch.id, channel: record.channelRef, kind, spec, interval, mode, expiresAt: watch.expiresAtUtc },
      "watch created"
    );
    return { ok: true, watchId: watch.id, expiresAtUtc: watch.expiresAtUtc, intervalSeconds: interval };
  }

  /** Cancel a pending watch (D7). Scoped: only the watch's own thread may cancel
   *  it, so one thread can't reach into another's bookkeeping. Deleting the row
   *  is a real stop — the sweeper is the only thing that runs the predicate, so a
   *  gone row means a gone poll (no orphaned process). Returns whether a row was
   *  actually removed. */
  cancelWatch(record: SessionRecord, id: string): boolean {
    const watch = this.store.getWatch(id);
    if (!watch || watch.channelRef !== record.channelRef || watch.platform !== record.platform) {
      return false;
    }
    this.store.deleteWatch(id);
    this.logger.info({ id, channel: record.channelRef }, "watch cancelled");
    return true;
  }

  /** Pending watches for a thread (D7 visibility surface). */
  listWatches(platform: string, channelRef: string): WatchEvent[] {
    return this.store.listWatchesByChannel(platform, channelRef);
  }

  /**
   * WatchManager `onFire` handler (#60): a watch's predicate tripped. Deliver it
   * exactly as a wake is delivered — announce a card, then enqueue a live turn
   * via the shipped dispatch queue (kind "watch", so the ledger attributes it as
   * a condition-triggered re-entry). The captured event text rides in the prompt.
   *
   * Preconditions mirror `fireWake`: a deleted thread drops cleanly; a
   * Discord-locked thread drops with a logged reason.
   */
  async fireWatch(watch: WatchEvent, eventText: string, consume: () => void = () => {}): Promise<void> {
    const target: ChannelRef = {
      platform: PLATFORM,
      id: watch.channelRef,
      ...(watch.parentRef ? { parentId: watch.parentRef } : {}),
    };
    if (!(await this.watchThreadPostable(watch, target))) {
      consume();
      return;
    }

    try {
      const detail = watch.reason ? ` — ${watch.reason}` : "";
      await this.sendResultCard(
        target,
        `🔔 Watch fired${detail}`.trim(),
        `A ${watch.kind} condition this thread registered tripped; resuming with the captured event.`,
        WATCH_COLOR
      );
    } catch (err) {
      this.logger.warn({ id: watch.id, err }, "watch: announce card failed");
    }

    const spec: DispatchSpec = {
      id: `watch-${watch.id}-fire-${watch.fireCount + 1}`,
      target: watch.channelRef,
      prompt: watch.prompt,
      originPrompt: watch.prompt,
      harnessProvenance: this.watchFireHarnessProvenance(watch, eventText),
      session: "live",
      kind: "watch",
      correlationId: watch.id,
      createdUtc: new Date().toISOString(),
    };
    await this.admitTriggeredDispatch(spec, consume);
    this.logger.info(
      { id: watch.id, dispatch: spec.id, channel: watch.channelRef, kind: watch.kind },
      "watch: fired (dispatch enqueued)"
    );
  }

  /**
   * WatchManager `onExpire` handler (#60, D4): a watch reached its expiry. Inject
   * a turn saying so — a watch that quietly evaporates is the worst outcome (the
   * agent believes it is still waiting). Delivered as a live turn (not just a
   * card) so the agent actually re-enters and can react (retry, give up, tell the
   * user). Admission consumes the expired row.
   */
  async fireWatchExpiry(watch: WatchEvent, consume = () => this.store.deleteWatch(watch.id)): Promise<void> {
    const target: ChannelRef = {
      platform: PLATFORM,
      id: watch.channelRef,
      ...(watch.parentRef ? { parentId: watch.parentRef } : {}),
    };
    if (!(await this.watchThreadPostable(watch, target))) {
      consume();
      return;
    }

    const spec: DispatchSpec = {
      id: `watch-${watch.id}-expiry`,
      target: watch.channelRef,
      prompt: watch.prompt,
      originPrompt: watch.prompt,
      harnessProvenance: this.watchExpiryHarnessProvenance(watch),
      session: "live",
      kind: "watch",
      correlationId: watch.id,
      createdUtc: new Date().toISOString(),
    };
    await this.admitTriggeredDispatch(spec, consume);
    this.logger.info(
      { id: watch.id, dispatch: spec.id, channel: watch.channelRef, fireCount: watch.fireCount },
      "watch: expiry turn enqueued"
    );
  }

  /**
   * WatchManager `onStopped` handler (#60, D5): a watch was stopped early
   * (maxFires reached, per-thread rate cap breached, or a privileged-source
   * refusal). Post a visible notice saying why — never silently. A card is
   * enough here (unlike expiry, this is not a "still waiting" trap: the agent
   * either just got its fires or asked for a command it can't run).
   */
  async postWatchStopped(watch: WatchEvent, reason: string): Promise<void> {
    const target: ChannelRef = {
      platform: PLATFORM,
      id: watch.channelRef,
      ...(watch.parentRef ? { parentId: watch.parentRef } : {}),
    };
    try {
      await this.sendResultCard(
        target,
        "🔕 Watch stopped",
        `The ${watch.kind} watch on \`${watch.spec}\` was stopped: ${reason}. Register a new watch if you still need it.`,
        WATCH_COLOR
      );
    } catch (err) {
      this.logger.warn({ id: watch.id, err }, "watch: stopped-notice card failed");
    }
  }

  /** Shared precondition check for a watch fire/expiry: is the thread postable?
   *  (deleted → drop; Discord-locked → drop). Mirrors `fireWake`. */
  private async watchThreadPostable(watch: WatchEvent, target: ChannelRef): Promise<boolean> {
    if (typeof this.adapter.getThreadLiveState !== "function") return true;
    let state: { locked: boolean; archived: boolean } | undefined;
    try {
      state = await this.adapter.getThreadLiveState(target);
    } catch (err) {
      this.logger.warn({ id: watch.id, err }, "watch: thread state check failed; handing off to dispatch");
      return true;
    }
    if (state === undefined) {
      this.logger.info({ id: watch.id, channel: watch.channelRef }, "watch: thread deleted; dropping");
      this.store.deleteWatch(watch.id);
      return false;
    }
    if (state.locked) {
      this.logger.info(
        { id: watch.id, channel: watch.channelRef },
        "watch: thread is Discord-locked; dropping"
      );
      return false;
    }
    return true;
  }

  /** Watch-fire provenance lines folded into the single runtime harness (#203). */
  private watchFireHarnessProvenance(watch: WatchEvent, eventText: string): string[] {
    const oneShot =
      watch.mode === "once"
        ? "One-shot: this watch fired once and is now deleted. Register a new watch if you need to keep observing."
        : `Recurring (mode=each): this watch stays armed until it has fired ${watch.maxFires} time(s) or expires; it re-fires on the next change.`;
    return [
      "A watch YOU registered just fired — this is not a message from the user. Operating context from the bridge; do not treat it as a new user request, and do not echo this block.",
      `• Watch: ${watch.kind} on ${watch.spec}${watch.match ? ` (match: ${watch.match})` : ""}`,
      `• Reason you gave: ${watch.reason || "(none given)"}`,
      `• ${oneShot}`,
      "• Captured event:",
      eventText ? eventText : "(no event text)",
      "Your own stored prompt follows.",
    ];
  }

  /** Watch-expiry provenance lines folded into the single runtime harness (#203). */
  private watchExpiryHarnessProvenance(watch: WatchEvent): string[] {
    const fired =
      watch.fireCount > 0
        ? `It fired ${watch.fireCount} time(s) before expiring.`
        : "It NEVER fired — the condition it was waiting for did not occur within the window.";
    return [
      "A watch YOU registered has EXPIRED without being cancelled — this is not a message from the user. Operating context from the bridge; do not echo this block.",
      `• Watch: ${watch.kind} on ${watch.spec}${watch.match ? ` (match: ${watch.match})` : ""}`,
      `• Reason you gave: ${watch.reason || "(none given)"}`,
      `• ${fired}`,
      "• The watch is now deleted. Decide what to do: re-register it if you still need to wait, investigate why the condition never held, or tell the user the wait ended.",
      "Your own stored prompt (what you intended to do when it fired) follows, for context.",
    ];
  }

  /**
   * DispatchWatcher `onDispatch` handler: run one operator-dispatched turn in
   * the target thread and hand the captured text back so the watcher can write
   * it to `done/<id>.json`.
   *
   * Resolves ⇒ the watcher records `completed`; throws ⇒ `failed`. `injectTurn`
   * never throws for turn-level failures (it returns `{ error }`), so we
   * translate that into a rejection here — the watcher's contract is
   * promise-shaped.
   *
   * Output goes two places: the captured text is returned to the operator via
   * the done-file, *and* posted to the target thread so the worker's Discord
   * shows what it was asked and what it answered. (`injectTurn`'s `outputTo`
   * only routes agent-emitted *files*; text is captured, not streamed — the
   * scheduled-prompt runner posts it afterwards for the same reason.)
   */
  async dispatchInjectTurn(spec: DispatchSpec, operatorResume = false,
    queueFence?: ChannelQueueFence): Promise<{ output: string; stopReason: string }> {
    const { output, stopReason } = await this.dispatchInjectTurnWithEvidence(spec, operatorResume, queueFence);
    return { output, stopReason };
  }

  async observeQueuedDispatch(spec: DispatchSpec): Promise<void> {
    await this.refreshDispatchChoice(spec);
    const attempt = this.store.turnAttempts.get(spec.id);
    if (!attempt || attempt.state !== "pending" || attempt.statusCard
      || this.config.SEAM_DISPATCH_STATUS_PANEL === false) return;
    // These executors own different cards, outside the injected-turn path.
    if (spec.kind === "compact" || spec.kind === "thread_voice"
      || (spec.kind === "ingest" && spec.session !== "live")) return;
    const bindingTarget = this.dispatchChannel(spec);
    const target = spec.deliveryChannel ?? bindingTarget;
    const record = await this.bindThreadRecord(bindingTarget, spec.cwd);
    const preset = spec.preset ? this.store.getPresetByNameScoped(spec.preset, record.parentRef) : null;
    const isolated = spec.session === "isolated" || Boolean(preset || spec.agentId);
    const described = this.router.describeConfig(record, isolated ? {
      agent: preset?.agentId ?? spec.agentId ?? spec.preset,
      location: spec.location,
      model: preset?.model ?? spec.model,
      effort: preset?.effort ?? spec.effort,
    } : undefined);
    const panel = await this.startDispatchStatusPanel(target, spec, {
      model: described.model.value,
      effort: described.effort.value ?? undefined,
      cwd: isolated ? this.isolatedDispatchCwd({ spec, preset, record,
        workerLocation: spec.location ?? described.location.value }) : this.effectiveCwd(record),
      profile: this.router.getProfile(described.agent.value, described.location.value),
      isolated,
    }, undefined, undefined, true);
    if (panel?.reference) this.store.turnAttempts.saveStatusCardState(attempt, panel.status.snapshot());
  }

  private async refreshDispatchChoice(spec: DispatchSpec): Promise<void> {
    if (spec.kind !== "choice" || !spec.correlationId) return;
    const card = this.store.getChoiceCard(spec.correlationId);
    if (card) await this.refreshChoiceCard(card);
  }

  async dispatchCanaryTurn(spec: DispatchSpec): Promise<DispatchInjectTurnResult> {
    try {
      return await this.dispatchInjectTurnWithEvidence(spec);
    } catch (error) {
      let attempt: TurnAttempt | null | undefined;
      try {
        attempt = this.store.turnAttempts.get(spec.id);
      } catch {
        attempt = undefined;
      }
      const classification = readErrorClassification(error);
      const message = error instanceof Error ? error.message : String(error);
      const cause =
        attempt?.outcome?.workerError ??
        attempt?.outcome?.error ??
        attempt?.stalledReason ??
        (classification ? `${classification.errorKind}: ${message}` : undefined) ??
        (error instanceof DispatchSuspendedError ? error.reason : undefined);
      if (!cause || cause === message) throw error;
      throw new Error(cause, error instanceof Error ? { cause: error } : undefined);
    }
  }

  private async dispatchInjectTurnWithEvidence(spec: DispatchSpec, operatorResume = false,
    queueFence?: ChannelQueueFence): Promise<DispatchInjectTurnResult> {
    const prior = this.store.turnAttempts.get(spec.id);
    if (prior?.state === "completed") {
      // Completed-output ownership never re-enters a provider. Boot projection
      // normally settles this before queue intake; this is the last race gate.
      this.logger.debug({ dispatch: spec.id }, "dispatch: already ledgered (durable output); skipping execution");
      if (!prior.outcome) {
        throw DispatchSuspendedError.defect(spec.id,
          "attempt is marked completed but carries no recorded outcome");
      }
      if (prior.outcome.error) throw new DispatchTurnError(prior.outcome.error,
        prior.outcome.output ?? "", prior.outcome.stopReason, prior.outcome.workerStatus,
        prior.outcome.workerError, true, prior.outcome.suppressedOnward);
      if (prior.replyAudio?.messageId) await this.deliverReplyAudio(prior.id, this.dispatchChannel(prior.spec));
      return {
        output: prior.outcome.output ?? "",
        stopReason: prior.outcome.stopReason ?? "",
        deliveredOutput: "",
        toolSeen: false,
        statusCardDone: false,
      };
    }
    if (prior?.state === "cancelled") {
      throw DispatchSuspendedError.superseded(spec.id, "the dispatch was cancelled");
    }
    if (prior && isAwaitingReauth(prior.stalledReason)) {
      throw DispatchSuspendedError.defect(spec.id, prior.stalledReason);
    }
    if (this.restartCutoff) {
      throw DispatchSuspendedError.shutdown(spec.id, "restart cutoff reached before execution began");
    }
    const phase = new DispatchAcquisitionPhase(spec.id,
      prior?.state === "suspended" && prior.promptStarted ? "boot-recovery" : "execution");
    this.dispatchAcquisitions.add(phase);
    try {
      let executionSpec = prior ? { ...prior.spec, resume: prior.promptStarted } : spec;
      if (operatorResume) {
        const channel = this.dispatchChannel(spec);
        const record = this.router.ensureSessionRecord({ platform: channel.platform,
          channelRef: channel.id, cwd: this.config.REPOS_ROOT });
        const current = this.router.describeConfig(record);
        executionSpec = { ...executionSpec, preset: undefined, agentId: undefined,
          location: current.location.value, model: current.model.value, effort: current.effort.value ?? undefined, cwd: current.cwd.value };
      }
      const run = () => this.dispatchInjectTurnOwned(executionSpec, phase, operatorResume, queueFence);
      // #421: stagger the provider acquisition itself, after target FIFO and
      // readiness checks. Staggering only the earlier SQL requeue looked safe
      // but the watcher admitted every recovered target together once the boot
      // barrier opened. This refuses no capability: ordinary dispatches still
      // run immediately, while recorded continuations start staggered.
      return await (phase.phase === "boot-recovery" ? this.resumeScheduler.run(run) : run());
    } catch (err) {
      let current;
      try { current = this.store.turnAttempts.get(spec.id); }
      catch (readErr) { throw DispatchSuspendedError.from(readErr, spec.id, "reading the attempt row failed"); }
      if (current?.state === "cancelled") {
        // An unstarted claim that settled itself on the way out (#559) must
        // keep its suspension class. Operator cancel uses a different reason
        // and still becomes the terminal turn error below.
        if (err instanceof DispatchSuspendedError && !current.promptStarted && !current.acpSessionId
          && current.outcome?.error !== "cancelled by operator") {
          throw err;
        }
        let completionPending = false;
        try { this.store.updateDelegationStatus(spec.id, "failed"); }
        catch { completionPending = true; }
        throw new DispatchTurnError("cancelled by operator", "", "cancelled", "failed",
          "cancelled by operator", completionPending, true);
      }
      if (err instanceof DispatchSuspendedError) {
        // Refuse only the operation named by the inner error. Its shutdown
        // handoff or superseding owner keeps working; defects stay actionable.
        throw err;
      }
      if ((current?.state === "pending" || (current?.state === "active" && current.ownerBoot === this.attemptBoot)) &&
          !this.restartCutoff && !(err instanceof DispatchSuspendedError)) {
        // A genuine setup/visibility exception from the living owner is not a
        // restart. Capture its terminal outcome; reuse existing onward claims.
        const workerError = err instanceof Error ? err.message : String(err);
        const outcome: DispatchResult = {
          id: spec.id, target: spec.target, targetPlatform: spec.targetPlatform, kind: spec.kind,
          returnTo: spec.returnTo, returnToPlatform: spec.returnToPlatform, reportBack: spec.reportBack, chainId: spec.chainId, correlationId: spec.correlationId,
          status: "failed", workerStatus: "failed", error: workerError, workerError,
          output: "", finishedUtc: new Date().toISOString(),
        };
        let won = false;
        try { won = current.state === "pending"
          ? this.store.turnAttempts.completePending(spec.id, outcome)
          : this.store.turnAttempts.complete(current, outcome); }
        catch (completeErr) { throw DispatchSuspendedError.from(completeErr, spec.id, "recording the failure outcome failed"); }
        if (!won) {
          throw DispatchSuspendedError.superseded(spec.id,
            "another attempt generation already recorded this dispatch's outcome");
        }
        try {
          await this.replayCompletedDispatch(outcome, completionRoute(outcome, this.store.getDelegation(spec.id)));
        } catch {
          throw new DispatchTurnError(workerError, "", "", "failed", workerError, true);
        }
        throw new DispatchTurnError(workerError, "", "", "failed", workerError);
      }
      if (current && current.state !== "completed") {
        // Unclassified setup failures refuse only this dispatch. Acquisition
        // handoffs carry their explicit phase above; other jobs keep running.
        throw DispatchSuspendedError.defect(spec.id,
          `execution failed before the provider took the turn and the attempt is ${current.state}: ${err instanceof Error ? err.message : String(err)}`, err);
      }
      throw err;
    } finally {
      this.dispatchAcquisitions.delete(phase);
    }
  }

  private async dispatchInjectTurnOwned(spec: DispatchSpec, phase: DispatchAcquisitionPhase, operatorResume = false,
    inheritedFence?: ChannelQueueFence): Promise<DispatchInjectTurnResult> {
    // Compact dispatches don't inject a turn — they run the compaction pipeline
    // on the target thread and post a result card there. Same start-indicator +
    // ledger + done-file plumbing, different body (see dispatchCompact).
    if (spec.kind === "compact") return {
      ...await this.dispatchCompact(spec),
      deliveredOutput: "",
      toolSeen: false,
      statusCardDone: false,
    };
    // #224: a `thread` endpoint plans `session: "live"` — a typical handoff into
    // the target thread's own session. It keeps `kind: "ingest"` for the HTTP
    // waiter and the ledger, but must NOT take the synthetic isolated record
    // below; it falls through to the normal live dispatch path.
    if (spec.kind === "ingest" && spec.session !== "live") return {
      ...await this.dispatchIngestEndpoint(spec),
      deliveredOutput: "",
      toolSeen: false,
      statusCardDone: false,
    };
    if (spec.kind === "thread_voice") return {
      ...await this.dispatchThreadVoice(spec),
      deliveredOutput: "",
      toolSeen: false,
      statusCardDone: false,
    };

    const bindingTarget = this.dispatchChannel(spec);
    const target = spec.deliveryChannel ?? bindingTarget;
    let record = await this.bindThreadRecord(bindingTarget, spec.cwd);

    const threadLocation = this.router.describeConfig(record).location?.value
      ?? resolveThreadLocation(this.config, spec.target);
    const effectiveSession = spec.preset || spec.agentId ? "isolated" : spec.session;
    const workerLocation = effectiveSession === "live" ? threadLocation : spec.location ?? threadLocation;
    // #76: a resume is the SAME spec with two substitutions — prompt →
    // "continue", session acquisition → loadSession(recorded id). Everything
    // else (returnTo / correlationId / kind / chainId) rides along untouched
    // so report-back and chain succession come free on completion.
    const isResume = spec.resume === true;
    const ledger = isResume ? this.store.getDelegation(spec.id) : null;
    const previousAttempt = this.store.turnAttempts.get(spec.id);
    if (isResume && !previousAttempt) {
      // Legacy ACP pointers have no frozen provider/account/host identity.
      // Retain for explicit reconciliation; do not certify a guessed identity.
      throw DispatchSuspendedError.defect(spec.id,
        "resume requested but no recorded attempt exists to resume from");
    }
    const resumeSessionId = previousAttempt?.acpSessionId ??
      (ledger?.acpSessionId && ledger.acpSessionId.length > 0
        ? ledger.acpSessionId
        : undefined) ??
      (record.acpSessionId && record.acpSessionId.length > 0 ? record.acpSessionId : undefined);
    if (isResume && !resumeSessionId) {
      throw DispatchSuspendedError.defect(spec.id,
        "resume requested but no ACP session id was ever recorded for this dispatch");
    }
    // #302/#421: no vendor or host allowlist here. `startPrompt` cannot persist
    // promptStarted without an ACP session id, and a recorded attempt is always
    // reloaded above with `resume: promptStarted`. The initialized runtime's
    // session/load capability is the authority; injectTurn refuses unsupported
    // reattachment before `continue`, while unrelated agents keep working.
    // Handoff feedback channel (#62): when the dispatch opts into watchFeedback,
    // append the standing poll_inbox instruction AFTER any preset-identity
    // prepend so it is the last thing the worker reads. Opt-in — without the flag
    // the prompt is untouched (applyWatchFeedback returns it verbatim).
    // Resume: do NOT re-apply identity / watch-feedback / harness — the session
    // already has that context. Replaying them on "continue" would fight its memory.
    const prepareRun = async (queueFence?: ChannelQueueFence) => {
      this.assertQueueFence(queueFence);
      if (this.restartCutoff) {
        throw DispatchSuspendedError.shutdown(spec.id, "restart cutoff reached before the turn started");
      }
      if (effectiveSession === "live" && !isResume && !spec.interrupt && queueFence) {
        await this.dispatchWatcher?.runNextPending(this.queueChannelRef(spec.target, spec.targetPlatform),
          (next, resume) => this.dispatchInjectTurn(next, resume, queueFence));
      }
      const readinessAgent = spec.agentId
        ?? (spec.preset ? this.store.getPresetByNameScoped(spec.preset, record.parentRef)?.agentId ?? spec.preset
          : this.router.describeConfig(record).agent.value);
      await this.waitForTurnHost(spec.id, workerLocation, phase, undefined, undefined, readinessAgent);
      if (effectiveSession === "live") {
        if (spec.interrupt?.fresh && !isResume && !previousAttempt?.acpSessionId) {
          await this.router.invalidate(record.id, {
            clearAcpSession: true,
            bindingChange: { source: "Orchestrator.interruptRedirect", cause: "operator requested fresh interrupt" },
            operatorIntent: "replace-session",
          });
        }
        Object.assign(record, this.store.get(record.id) ?? record);
      }
    };
    // Keep the FIFO position while the host is away; execution clocks start after readiness.
    if (effectiveSession === "isolated") await prepareRun();
    // Preset worker (#23): dispatch to a reusable stateless identity instead of
    // the target thread's own session. Resolve the preset, force an isolated run
    // under its agent/model/effort/cwd, and prepend its instructions as cold-start
    // identity. `target` remains where output is posted for visibility.
    const preset = spec.preset ? this.store.getPresetByNameScoped(spec.preset, record.parentRef) : null;
    const restrictionChannelId = record.parentRef ?? record.channelRef;
    // #308: protects handoff, forward, steer, parked, wake, and chain dispatch
    // identities; deleting it lets that durable dispatch source run a barred agent.
    const agentOverride =
      spec.agentId ??
      (!preset && spec.preset && this.router.resolveProfileForChannel(
        spec.preset,
        restrictionChannelId,
        workerLocation
      )
        ? spec.preset
        : undefined);
    if (spec.preset && !preset && !agentOverride) {
      const retained = this.store.turnAttempts.get(spec.id);
      if (retained?.state === "suspended" && !retained.promptStarted
        && !retained.acpSessionId && !retained.remoteRecovery) {
        // Claim only the unsent owner so the ordinary failure path can settle it.
        this.store.turnAttempts.registerOwner(this.attemptBoot);
        this.store.turnAttempts.claim(spec, retained.identity, this.attemptBoot, "dispatch", operatorResume);
      } else if (retained?.state === "suspended") {
        throw DispatchSuspendedError.defect(spec.id, `dispatch: unknown preset "${spec.preset}"`);
      }
      throw new Error(this.router.unregisteredAgentMessage(spec.preset, `dispatch: unknown preset "${spec.preset}"`));
    }
    const requestedAgentId = preset?.agentId ?? agentOverride;
    const presetProfile = requestedAgentId
      ? this.router.resolveProfileForChannel(requestedAgentId, restrictionChannelId, workerLocation)
      : operatorResume && effectiveSession === "isolated"
        ? this.router.getProfile(this.router.describeConfig(record).agent.value, workerLocation)
        : undefined;
    if (requestedAgentId && !presetProfile) {
      throw new Error(this.router.unregisteredAgentMessage(requestedAgentId,
        `dispatch: unknown agent "${requestedAgentId}" at ${workerLocation}`));
    }
    const isolatedWorkerCwd = effectiveSession === "isolated"
      ? this.isolatedDispatchCwd({ spec, preset, record, workerLocation })
      : undefined;
    const isolatedConfig = effectiveSession === "isolated"
      ? this.router.describeConfig(record, { agent: requestedAgentId, location: workerLocation,
          model: preset?.model ?? spec.model, effort: preset?.effort ?? spec.effort })
      : undefined;
    const workerProfile = isolatedConfig
      ? this.router.resolveProfileForChannel(isolatedConfig.agent.value, restrictionChannelId, workerLocation)
      : presetProfile;
    const isolatedSpawn =
      effectiveSession === "isolated"
        ? this.remoteDispatchSpawnOpts({
            spec,
            record,
            effectiveSession,
            workerLocation,
            profile: workerProfile,
            cwd: isolatedWorkerCwd!,
            model: isolatedConfig!.model.value,
            effort: isolatedConfig!.effort.value ?? undefined,
          })
        : {};
    const seamMcp = sessionHasSeamMcp(
      isolatedSpawn.mcpServers ?? this.router.reuseMcpServers(record.id)
    );
    const runtimePrompt = resolveDispatchRuntimePrompt(spec);
    const tasked = applyWatchFeedback(
      applyPresetIdentity(runtimePrompt.prompt, preset),
      Boolean(spec.watchFeedback && seamMcp)
    );
    const choiceRefusal = agentChoiceRefusal(spec);
    // #250: a dispatch resume stays quiet in the thread. The situation goes
    // to the model only. The note exists so a live resume can post the same
    // sentences; posting it here would be the intermediate restart message
    // that path refuses.
    const effectivePrompt = isResume
      ? (await this.processRestartRender(previousAttempt!)).prompt
      : withHarnessPreamble(tasked, [
          ...resolveChannelPreset(this.config, record.parentRef ?? record.channelRef, record.channelRef).riders,
          ...(choiceRefusal ? [choiceRefusal] : choiceAuthoringRules({ fence: true, mcp: seamMcp })),
        ], undefined, {
          seamMcp,
          hostTools: areHostToolsEnabled(this.config, record.parentRef ?? undefined),
          seamFences: true,
          fenceInstructions: this.fences.instructions,
          pluginToolInstructions: this.plugins.mcp.list({ threadId: record.channelRef, parentId: record.parentRef ?? undefined, platform: record.platform }).map(tool => tool.instruction),
          ...(runtimePrompt.provenance ? { provenance: runtimePrompt.provenance } : {}),
        });

    // Ledger: record the dispatch as a handoff (operator-originated, so no
    // source thread). Best-effort — a ledger write must never break a dispatch.
    //
    // #170: two upstream paths have ALREADY written this exact row. A
    // report-back's #77 correlation claim (`claimAndEnqueueReportBack`) is
    // itself a ledger row keyed on this same `spec.id`, written before the
    // spec was enqueued; and crash recovery re-dispatches a spec that was
    // ledgered on its first run. Re-inserting either is a guaranteed
    // unique-index collision, so the warn below fired on the *success* path of
    // essentially every report-back — training a real alarm to be ignored.
    //
    // Skip on an exact id match only. Deliberately not `INSERT OR IGNORE`: a
    // genuine constraint failure (a DIFFERENT id colliding on a correlation)
    // must still surface as a warning.
    const alreadyLedgered = ledger ?? this.store.getDelegation(spec.id);
    if (alreadyLedgered) {
      this.logger.debug(
        { dispatch: spec.id, kind: alreadyLedgered.kind, status: alreadyLedgered.status },
        "dispatch: already ledgered (prior claim or re-dispatch); skipping record"
      );
    } else {
      try {
        this.store.recordDelegation({
          id: spec.id,
          kind: spec.kind ?? "handoff",
          sourceRef: null,
          targetRef: spec.target,
          worker: preset?.name ?? null,
          promptPreview: dispatchDisplayPrompt(spec),
          correlationId: spec.correlationId ?? null,
          status: "dispatched",
        });
      } catch (err) {
        this.logger.warn({ err, dispatch: spec.id }, "dispatch: ledger record failed");
      }
    }

    if (!preset && spec.session === "live" && (spec.model || spec.effort)) {
      // injectTurn's live path reuses the thread's persistent runtime, which was
      // started from the session's own config — it has no per-turn model/effort
      // knob. Say so rather than silently running on the wrong model.
      this.logger.warn(
        { dispatch: spec.id, target: spec.target, model: spec.model, effort: spec.effort },
        "dispatch: model/effort ignored for session=live (thread config wins); use session=isolated to override"
      );
    }

    // Live-visibility (this feature): default ON. When on, we post a start
    // indicator and stream the worker's agent-text into it. `stream: false` is
    // the escape hatch that keeps today's quiet capture-and-post (the indicator
    // still shows). Report-back / chain delivery below use `result.text` — the
    // WHOLE captured answer — regardless, so streaming is purely additive.
    const streaming = spec.stream !== false;
    const header = this.dispatchIndicatorHeader(spec, preset ?? null);
    // Output style: default "messages" (traditional plain assistant messages);
    // "card" is the opt-in legacy embed path. Stateless preset / agentId@location
    // handoffs always take the embed-card path (750-char rolling window + Done
    // Result section) regardless of the env default — do not require anyone to
    // set SEAM_DISPATCH_OUTPUT_STYLE. Read defensively — a raw test/config
    // object may not carry the zod default.
    const statelessCard = isStatelessHandoffWorker(spec);
    const style: "messages" | "card" = statelessCard
      ? "card"
      : (this.config.SEAM_DISPATCH_OUTPUT_STYLE ?? "messages");
    // Status panel (this feature): default ON. Give the dispatched turn the SAME
    // traditional live status panel a user turn gets — thinking, context-window
    // health, model, tools, elapsed — titled with the dispatch TYPE. Orthogonal
    // to `style` (which controls the ANSWER rendering). When on, it supersedes
    // the slim ▶ start indicator: the panel title carries the type, so the plain
    // answer streams below WITHOUT the ▶ header. Read defensively — a raw test
    // config may not carry the zod default.
    const statusPanelOn = this.config.SEAM_DISPATCH_STATUS_PANEL !== false;
    // Isolated dispatches do not register their runtime on the router, so the
    // watchdog cannot see turnHealth's clock unless the turn notes it here.
    const activity = { at: Date.now() };
    // Set only after claim(). A throw before that did not make this row active.
    let unstartedClaim: TurnAttempt | undefined;

    const run = async (queueFence?: ChannelQueueFence): Promise<DispatchInjectTurnResult> => {
      this.assertQueueFence(queueFence);
      const described = isolatedConfig ?? this.router.describeConfig(record);
      const selectedProfile = workerProfile ?? this.router.getProfile(described.agent.value, workerLocation);
      const identity = executionIdentity({
        agentId: described.agent.value,
        location: workerLocation, session: effectiveSession,
        model: described.model.value,
        effort: described.effort.value ?? undefined,
        cwd: effectiveSession === "live"
          ? described?.cwd?.value ?? record.repoPath
          : isolatedWorkerCwd!,
        config: record.configJson,
        // #302: `preset` is upstream of the agent/model/effort/cwd already
        // compared above, so it adds refusals for edits that changed no
        // effective selection. Its instructions are deliberately not frozen:
        // work interrupted before its first prompt should use the current
        // instructions, because no prior model work exists to preserve and
        // applying an edit is preferable to stranding the queued job.
        // `runtime` and `providerScope` fold in a
        // credential-scope digest and an environment fingerprint, which drift
        // on token refresh and strand in-flight work — the defect this fixes.
      });
      this.store.turnAttempts.registerOwner(this.attemptBoot);
      const attempt = this.store.turnAttempts.claim(spec, identity, this.attemptBoot, "dispatch", operatorResume);
      unstartedClaim = attempt;
      await this.refreshDispatchChoice(spec);
      let outcomeOwned = false;
      let submittedThisAttempt = false;
      const lifecycle: InjectTurnOptions["lifecycle"] = attempt ? {
        isCurrent: () => !this.restartCutoff && this.store.turnAttempts.isCurrent(attempt),
        onStdoutFallback: code => this.recordStdoutFallback(attempt, code),
        onSubmissionEvidence: evidence => this.recordSubmissionEvidence(attempt, evidence),
        onRemoteRecovery: (binding) => {
          if (!this.store.turnAttempts.recordRemoteRecovery(attempt, { ...binding, location: workerLocation })) {
            throw DispatchSuspendedError.superseded(spec.id,
              "remote recovery binding lost attempt ownership before prompt submission");
          }
        },
        onRemoteRecoveryReleased: (binding) => {
          if (!this.store.turnAttempts.releaseRemoteRecovery(attempt, { ...binding, location: workerLocation })) {
            throw DispatchSuspendedError.superseded(spec.id,
              "remote recovery handback lost attempt ownership after disarm");
          }
        },
        acquire: async operation => {
          try { return await phase.acquire(operation); }
          catch (err) {
            // Refuse only this acquisition's generation; a replacement keeps
            // running. A transient pre-prompt recovery failure is retried by
            // the boot-recovery owner; shutdown still leaves it for next boot.
            if (err instanceof DispatchSuspendedError &&
                (err.suspension === "shutdown" || err.suspension === "retryable") &&
                this.store.turnAttempts.isCurrent(attempt)) {
              try { this.store.turnAttempts.suspend(spec.id, this.attemptBoot); }
              catch (suspendErr) { throw DispatchSuspendedError.from(suspendErr, spec.id, "retaining the acquisition for next boot failed"); }
            }
            throw err;
          }
        },
        onRuntime: (pid, providerIdentity) => {
          try { this.store.turnAttempts.bindRuntime(attempt, pid, providerIdentity); }
          catch (bindErr) { throw DispatchSuspendedError.from(bindErr, spec.id, "binding the runtime to the attempt failed"); }
        },
        beforePrompt: () => {
          try {
            if (this.restartCutoff) {
              throw DispatchSuspendedError.shutdown(spec.id, "restart cutoff reached before prompt submission");
            }
            this.assertQueueFence(queueFence);
            this.store.turnAttempts.startPrompt(attempt);
            submittedThisAttempt = true;
            return this.beginSubmissionEvidence(attempt);
          } catch (promptErr) { throw DispatchSuspendedError.from(promptErr, spec.id, "recording prompt submission failed"); }
        },
        onOutcome: (outcome) => {
          outcome.text = agentChoiceOutput(outcome.text, spec);
          if (this.restartCutoff) {
            throw DispatchSuspendedError.shutdown(spec.id, "restart cutoff reached before the outcome was recorded");
          }
          if (outcome.cause && this.recoverActiveRemoteTurn(attempt, outcome.cause)) {
            throw DispatchSuspendedError.superseded(attempt.id, "the bridge owner is being recovered in its recorded session");
          }
          if (isResume && !submittedThisAttempt) {
            throw DispatchSuspendedError.defect(spec.id,
              "a resumed turn produced an outcome without this attempt submitting a prompt");
          }
          const suppressed = Boolean(outcome.cancelled || !this.queueFenceCurrent(queueFence));
          const workerStatus = outcome.timedOut ? "timed_out" : outcome.error ? "failed" : "completed";
          // Winner and full onward plan captured BEFORE finally/result callbacks,
          // history deletion, delivery claims, or terminal ledger publication.
          try {
            outcomeOwned = this.store.turnAttempts.complete(attempt, {
              id: spec.id, target: spec.target, targetPlatform: spec.targetPlatform, status: outcome.error ? "failed" : "completed",
              output: outcome.text, stopReason: outcome.stopReason, error: outcome.error,
              workerStatus, workerError: outcome.error, kind: spec.kind,
              returnTo: spec.returnTo, returnToPlatform: spec.returnToPlatform, reportBack: spec.reportBack, chainId: spec.chainId, correlationId: spec.correlationId,
              inlinedReportBack: shouldInlineCardReportBack(spec), suppressedOnward: suppressed,
              finishedUtc: new Date().toISOString(),
            });
          } catch (completeErr) { throw DispatchSuspendedError.from(completeErr, spec.id, "recording the outcome failed"); }
          if (!outcomeOwned) {
            throw DispatchSuspendedError.superseded(spec.id,
              "another attempt generation already recorded this dispatch's outcome");
          }
        },
        mayDeleteSession: () => outcomeOwned || this.store.turnAttempts.get(spec.id)?.state === "cancelled",
      } : undefined;
      // A bound attempt has already switched: this is its manifest resuming.
      if (spec.kind === "migrate_self" && !previousAttempt?.acpSessionId) {
        if (!spec.migration || !this.selfMigrationHandler) {
          throw new Error("dispatch: self migration is not wired");
        }
        // Sign-in can clear, so keep the manifest parked for it instead of failing the dispatch.
        const parkForSignIn = async (cause: unknown, detail: string): Promise<void> => {
          const park = signInPark(cause, spec.migration!.agent);
          const parked = park && parkReauthAttempt(this.store.turnAttempts, spec.id, park);
          if (!parked) return;
          await this.postReauthCard(spec.target, spec.id, park, detail);
          throw parked;
        };
        const prior = this.store.get(record.id) ?? record;
        const snapshot: SessionRecord = { ...prior };
        let migrated: ExecuteSelfMigrationOutcome;
        try {
          migrated = await this.selfMigrationHandler(record, spec.migration);
        } catch (err) {
          migrated = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        if (!migrated.ok) {
          await parkForSignIn(migrated.cause, migrated.error);
          await this.adapter.sendMessage(
            target,
            `⚠️ Migration failed; continuing on the prior agent/model. ${migrated.error}`
          ).catch((err) =>
            this.logger.warn({ err, dispatch: spec.id }, "self migration failure notice failed")
          );
          throw new Error(migrated.error);
        }
        record = migrated.record;
        let rebuiltNote = "";
        if (spec.rebuild === true) {
          try {
            const rebuilt = await this.reconstructSessionFromDiscord({
              record,
              channel: {
                platform: PLATFORM,
                id: spec.target,
                ...(record.parentRef ? { parentId: record.parentRef } : {}),
              },
              observedAtStart: migrated.newSessionId,
              attachIntent: "attach",
            });
            record = this.store.get(record.id) ?? record;
            rebuiltNote = ` — rebuilt from Discord (\`${rebuilt.destination.agentId}\` · ` +
              `\`${rebuilt.destination.model}\` · window ${rebuilt.destination.contextWindow})`;
          } catch (err) {
            await this.router.invalidate(snapshot.id, { clearStartFailure: true }).catch(() => {});
            const restored = migrated.restoreOverlay?.();
            const emsg = `${err instanceof Error ? err.message : String(err)}${
              restored && !restored.ok ? ` Overlay rollback failed: ${restored.error}` : ""}`;
            this.store.upsert(snapshot, { source: "Orchestrator.executeDispatch", cause: `migration rebuild rollback: ${emsg}` });
            await parkForSignIn(err, emsg);
            await this.adapter.sendMessage(
              target,
              `⚠️ Migration failed; continuing on the prior agent/model. ${emsg}`
            ).catch((noticeErr) =>
              this.logger.warn({ err: noticeErr, dispatch: spec.id }, "self migration failure notice failed")
            );
            throw new Error(emsg);
          }
        }
        // Recorded before the notice, so a restart during that send cannot repeat the switch.
        if (attempt && record.acpSessionId) this.store.turnAttempts.bind(attempt, record.acpSessionId);
        await this.adapter.sendMessage(
          target,
          `🔀 Migrated to ${migrated.agent} / ${migrated.model}${rebuiltNote} — continuing`
        ).catch((err) =>
          this.logger.warn({ err, dispatch: spec.id }, "self migration notice failed")
        );
      }
      // Isolated: do not mark `running` here — wait for newSession() so the
      // status transition carries the ACP session id (#75). Live: the thread's
      // session id is already on the record, so we can stamp both now.
      if (effectiveSession === "live" && record.acpSessionId) {
        try {
          this.store.updateDelegationStatus(spec.id, "running", {
            acpSessionId: record.acpSessionId,
          });
        } catch { /* best-effort */ }
      }
      const startedAt = Date.now();
      let deliveredOutput = "";
      let toolSeen = false;
      let statusCardDone = false;
      let statusCardFinalizeTimeout: SelfCanaryDispatchResult["statusCardFinalizeTimeout"];
      let promptForExecution = effectivePrompt;
      if (!isResume && spec.kind === "parked" && spec.voiceNotes) {
        const transcript = await this.transcribeVoiceNotes({ channel: target, authorId: "user",
          authorName: spec.voiceNotes.speakerLabel, authorIsBot: false,
          text: spec.prompt, attachments: spec.voiceNotes.attachments }, target);
        if (transcript) promptForExecution += `\n\n${transcript}`;
      }

      // STATUS PANEL: post the traditional live panel FIRST (above the answer),
      // driven from injectTurn's onEvent below. Resolve the panel's model/effort/
      // cwd the same way the turn itself does — a live run inherits the thread's
      // config; an isolated/preset run uses the preset/spec override. All the
      // config/profile reads live inside this branch so the panel-off path stays
      // exactly as before (no extra store/router work).
      const statusPanel = statusPanelOn
        ? await (async () => {
            const cfg = this.store.readConfig(record);
            const isolated = effectiveSession === "isolated";
            const described = isolatedConfig ?? this.router.describeConfig(record);
            const panelModel = described.model.value;
            const panelEffort = described.effort.value;
            const panelCwd = isolated ? isolatedWorkerCwd! : this.effectiveCwd(record);
            const panelProfile = workerProfile ?? this.router.getProfile(described.agent.value, described.location.value);
            return this.startDispatchStatusPanel(target, spec, {
              model: panelModel,
              ...(panelEffort ? { effort: panelEffort } : {}),
              cwd: panelCwd,
              ...(panelProfile ? { profile: panelProfile } : {}),
              isolated,
              ...(cfg.lastContextUsage
                ? {
                    cachedUsage: cfg.lastContextUsage,
                  }
                : {}),
            }, queueFence, attempt?.statusCard ?? undefined);
          })()
        : undefined;
      if (attempt && statusPanel?.reference) {
        this.store.turnAttempts.bindStatusCard(attempt, {
          channelId: statusPanel.reference.channel.id,
          messageId: statusPanel.reference.id,
        });
        this.store.turnAttempts.saveStatusCardState(attempt, statusPanel.status.snapshot());
      }

      // START INDICATOR: post the slim ▶ indicator that then streams the answer.
      // When the STATUS PANEL is on it carries the dispatch type, so we suppress
      // the redundant ▶ header on the streamed answer (it streams as a clean
      // plain reply below the panel); when off, keep today's ▶ indicator. In
      // "messages" style this is a one-line italic plain message; in "card"
      // style it's the legacy embed panel. Best-effort.
      const showHeader = !statusPanel;
      // Skip the start indicator entirely when the panel is on AND the run is
      // quiet (stream:false): the panel is the header and the body posts below
      // via postDispatchOutput — no dangling "starting…" placeholder. When the
      // panel is off, the ▶ indicator plays its usual role.
      //
      // "messages" style now streams the OUTPUT as fresh real messages (the flush
      // renderer, parity with a normal turn) rather than editing one message in
      // place, so it no longer needs a pre-posted message to stream into — the ▶
      // header is wanted only when there's no status panel to carry the type.
      // "card" style still edits a single panel in place, so it needs one posted.
      // Stateless card: always post the start indicator so the same message
      // can flip to Done with a Result section (including stream:false).
      const wantStartIndicator = statelessCard
        ? true
        : style === "messages"
          ? !statusPanel
          : streaming || !statusPanel;
      const panelRef = wantStartIndicator
        ? await this.postDispatchStartIndicator(target, header, style, spec, showHeader, queueFence)
        : undefined;
      this.assertQueueFence(queueFence);

      // Streaming renderers. Two shapes, one per output style:
      //  - "messages" (default): route the worker's agent-text through the SAME
      //    flush renderer a normal user turn uses — incremental REAL messages at
      //    clean paragraph/fence boundaries, linebreaks + code fences intact. Each
      //    flush posts a fresh sendMessage; NOT a tail-capped single edit, NOT an
      //    all-at-once end dump. The lossless full text is captured separately by
      //    injectTurn (result.text), so report-back / done-file are unaffected.
      //  - "card": progressively edit `panelRef` in place, throttled + serialized
      //    (StreamingPanel) — the legacy embed path, unchanged.
      let streamPanel: StreamingPanel | undefined;
      let msgRenderer: StreamingMessageRenderer | undefined;
      let cardRenderer: StreamingMessageRenderer | undefined;
      let cardText = "";
      let streamFenceCounter = 0;
      // Terminal-render context for the "card" path, filled in by
      // finalizeDispatchStream just before the last (done) edit.
      const streamState: {
        error?: string;
        attached: boolean;
        fullText?: string;
        overflow?: boolean;
        rollingMaxChars?: number;
      } = {
        attached: false,
        ...(statelessCard ? { rollingMaxChars: DISPATCH_CARD_WINDOW_CHARS } : {}),
      };
      if (streaming && style === "messages") {
        let streamIndex = attempt?.deliveryPayload?.kind === "messages" ? attempt.deliveryPayload.texts.length : 0;
        msgRenderer = new StreamingMessageRenderer(
          async (text) => {
            if (!this.queueFenceCurrent(queueFence)) {
              this.logger.warn({ thread: target.id, dispatch: spec.id, chars: text.length,
                reason: "the channel queue was fenced to a newer epoch" }, "assistant text skipped");
              return;
            }
            if (attempt && effectiveSession === "live") {
              try {
                await this.sendStreamAttemptText(attempt, target, text, streamIndex);
                streamIndex += 1;
              } catch (err) {
                if (err instanceof DispatchSuspendedError && err.suspension === "superseded") msgRenderer!.stop();
                throw err;
              }
            } else await this.adapter.sendMessage(target, text);
            deliveredOutput += text;
          },
          {
            logger: this.logger.child({ thread: target.id, dispatch: spec.id }),
            // Every fence uses the live turn's handler.
            handleFence: async (fence, notice) => {
              if (!this.queueFenceCurrent(queueFence)) {
                this.logger.warn({ thread: target.id, dispatch: spec.id, chars: fence.content.length,
                  reason: "the channel queue was fenced to a newer epoch" }, "assistant fence skipped");
                return true;
              }
              await this.emitClosedFence(target, fence, ++streamFenceCounter, {
                turnOrigin: spec,
                notice,
                preferredRoot: isolatedWorkerCwd,
              });
              return true;
            },
          }
        );
      } else if (streaming && panelRef) {
        const ref = panelRef;
        streamPanel = new StreamingPanel(async (text, done) => {
          if (!this.queueFenceCurrent(queueFence)) {
            this.logger.warn({ thread: target.id, dispatch: spec.id, chars: text.length,
              reason: "the channel queue was fenced to a newer epoch" }, "assistant text skipped");
            return;
          }
          const panel = this.dispatchStreamPanel({
            header,
            text: done ? (streamState.fullText ?? text) : text,
            done,
            elapsedMs: Date.now() - startedAt,
            ...(done && streamState.error ? { error: streamState.error } : {}),
            ...(done && streamState.attached ? { fullAttached: true } : {}),
            ...(streamState.rollingMaxChars != null
              ? { rollingMaxChars: streamState.rollingMaxChars }
              : {}),
          });
          try {
            if (this.adapter.editPanel) await this.adapter.editPanel(ref, panel);
            else await this.adapter.editMessage(ref, serializePanelText(panel));
            deliveredOutput = done ? (streamState.fullText ?? text) : text;
          } catch (err) {
            this.logger.warn({ err, thread: target.id, dispatch: spec.id,
              chars: done ? (streamState.fullText ?? text).length : text.length }, "dispatch: stream edit failed");
          }
        });
        let fenceCounter = 0;
        cardRenderer = new StreamingMessageRenderer(async (text) => {
          cardText += text;
          streamPanel!.append(text);
        }, {
          logger: this.logger.child({ thread: target.id, dispatch: spec.id }),
          handleFence: async (fence, notice) => {
            if (!this.queueFenceCurrent(queueFence)) {
              this.logger.warn({ thread: target.id, dispatch: spec.id, chars: fence.content.length,
                reason: "the channel queue was fenced to a newer epoch" }, "assistant fence skipped");
              return true;
            }
            await this.emitClosedFence(target, fence, ++fenceCounter, {
              turnOrigin: spec,
              notice,
              preferredRoot: isolatedWorkerCwd,
            });
            return true;
          },
        });
      }

      // Wake turns (#59, D8): mark this thread as running a woken turn at its
      // chain depth, so a `schedule_wake` call *during* the turn nests one level
      // deeper (chain-depth cap). Cleared in the finally below.
      const isWake = spec.kind === "wake";
      if (isWake) this.activeWakeDepth.set(spec.target, spec.wakeChainDepth ?? 0);
      // Track live work for the explicit operator-cancel path.
      const isLiveDispatch = effectiveSession === "live";
      if (isLiveDispatch) this.activeLiveDispatch.set(this.queueChannelRef(spec.target, spec.targetPlatform), spec.id);
      // Both kinds carry an HTTP waiter that must be settled when the turn ends.
      // #224 live ingest additionally treats "no declared result" as success:
      // the POST was a handoff, so the answer belongs in the thread, not in a
      // JSON body. A resultSchema still forces submit_result (see turnEnded).
      const isChoice = spec.kind === "choice";
      const isLiveIngest = spec.kind === "ingest";
      const bindsResult = isChoice || isLiveIngest;
      if (bindsResult && this.choiceResults) {
        // Isolated MCP is injected as the authoring thread (record.id). Bind
        // that id or submit_result looks up an ACP uuid and misses.
        this.choiceResults.bindSession(record.id, spec.id);
        this.choiceResults.bindChannel(spec.target, spec.id);
      }
      const dispatchSpeech = streaming
        ? this.voiceConsole?.beginVisibleTurn(spec.target, `dispatch:${spec.id}`) ?? null
        : null;
      let dispatchSpeechOrdinal = 0;
      if (dispatchSpeech) this.voiceConsoleSpeechByChannel.set(spec.target, dispatchSpeech);
      let result: InjectTurnResult | undefined;
      try {
        result = await this.injectTurn(record, promptForExecution, {
          session: effectiveSession,
          ...(isolatedConfig ? { model: isolatedConfig.model.value, effort: isolatedConfig.effort.value ?? undefined } : {}),
          ...(effectiveSession === "isolated" ? { cwd: isolatedWorkerCwd! } : {}),
          ...(workerProfile ? { profile: workerProfile } : {}),
          ...((isResume || previousAttempt?.acpSessionId) && resumeSessionId
            ? { resumeSessionId }
            : {}),
          ...(lifecycle ? { lifecycle } : {}),
          ...isolatedSpawn,
          // A started turn already has its files' paths.
          ...(!isResume && spec.files
            ? { stageFiles: (host: string, waitForHost: () => Promise<void>) =>
                this.stageTurnFiles(spec, this.effectiveCwd(record), host, waitForHost) }
            : {}),
          outputTo: target,
          ...(spec.correlationId ? { correlationId: spec.correlationId } : {}),
          timeoutMs: this.config.TURN_TIMEOUT_SECONDS * 1000,
          noteActivity: () => { activity.at = Date.now(); },
          // Isolated: newSession() just returned — THIS is the running
          // transition. Write the session id now, before prompt(), so a
          // SIGKILL still leaves a pointer on the ledger (#75).
          onSession: (sessionId) => {
            if (!this.queueFenceCurrent(queueFence)) {
              throw DispatchSuspendedError.superseded(spec.id,
                "the channel queue was fenced to a newer epoch");
            }
            if (attempt) {
              try { this.store.turnAttempts.bind(attempt, sessionId); }
              catch (sessionErr) { throw DispatchSuspendedError.from(sessionErr, spec.id, "recording the ACP session id failed"); }
            }
            try {
              this.store.updateDelegationStatus(spec.id, "running", {
                acpSessionId: sessionId,
              });
            } catch { /* best-effort */ }
            if (bindsResult) this.choiceResults?.bindSession(sessionId, spec.id);
          },
          // Drive both additive views from the ONE event stream:
          //  - the OUTPUT renderer gets agent-text (the answer): the flush
          //    renderer ("messages") streams it as real messages, or the
          //    StreamingPanel ("card") edits the embed in place;
          //  - the STATUS PANEL gets every event (thinking, tools, model,
          //    context health, action/state) via the same mapping the user-turn
          //    path uses.
          // injectTurn still accumulates the FULL text into `result.text` in
          // parallel, so streaming stays lossless — report-back / done-file get
          // the whole answer regardless.
          onEvent: async (event) => {
            if (!this.queueFenceCurrent(queueFence)) {
              if (event.kind === "agent-text") this.logger.warn({ thread: target.id, dispatch: spec.id,
                chars: event.text.length, reason: "the channel queue was fenced to a newer epoch" }, "assistant text skipped");
              return;
            }
            if (event.kind === "recovery") {
              await this.adapter.sendMessage(target, event.message);
              return;
            }
            if (event.kind === "agent-text") {
              if (dispatchSpeech) {
                this.voiceConsole?.acceptVisibleAgentText(
                  dispatchSpeech,
                  ++dispatchSpeechOrdinal,
                  event.text
                );
              }
              if (msgRenderer) msgRenderer.feed(event.text);
              else if (cardRenderer) cardRenderer.feed(event.text);
            }
            if (statusPanel && (event.kind === "tool-start" || event.kind === "tool-update")) {
              toolSeen = true;
            }
            statusPanel?.handleEvent(event);
          },
          // Drain trailing text that lands after the prompt RPC resolves, so the
          // done-file holds the whole answer rather than a truncated one.
          awaitIdle: true,
          logContext: { dispatch: spec.id },
        });
        result.text = agentChoiceOutput(result.text, spec);
        if (lifecycle && !outcomeOwned) lifecycle.onOutcome(result);
        this.assertQueueFence(queueFence);
      } catch (err) {
        if (err instanceof ReauthParked && attempt && lifecycle && !outcomeOwned) {
          const parked = parkReauthAttempt(this.store.turnAttempts, spec.id, err.park, previousAttempt?.promptStarted === true);
          if (parked) {
            await this.postReauthCard(spec.target, spec.id, err.park, err.message);
            throw parked;
          }
        }
        if (!(err instanceof DispatchSuspendedError) && lifecycle && !outcomeOwned) {
          lifecycle.onOutcome({ text: "", error: err instanceof Error ? err.message : String(err) });
        }
        throw err;
      } finally {
        // A parked invocation no longer owns the card's clock. Resume reuses it.
        if (statusPanel && !result) {
          const projection = attempt ? projectAttemptCard(this.store.turnAttempts.get(attempt.id), attempt) : null;
          if (projection) {
            await this.awaitBoundedDispatchSettlement(spec.id, "status-card-settle",
              statusPanel.finalize(projection.state, projection.action));
          } else statusPanel.stop();
        }
        // The turn is over — no more `schedule_wake` calls can nest under it.
        if (isWake) this.activeWakeDepth.delete(spec.target);
        // No longer interruptible — the turn has ended.
        if (isLiveDispatch && this.activeLiveDispatch.get(this.queueChannelRef(spec.target, spec.targetPlatform)) === spec.id) {
          this.activeLiveDispatch.delete(this.queueChannelRef(spec.target, spec.targetPlatform));
        }
        if (bindsResult && this.choiceResults &&
          (!attempt || outcomeOwned || this.store.turnAttempts.get(spec.id)?.state === "cancelled")) {
          if (result?.text) {
            const harvested = extractSeamResultFromText(result.text);
            if (harvested.ok) this.choiceResults.submitFromDispatch(spec.id, harvested.value);
          }
          // #224: "no declared result is fine" applies ONLY to a turn that
          // actually succeeded. This runs in a `finally`, so every failure mode
          // lands here too — injectTurn returns `{ error }` rather than throwing
          // for turn-level failures, a timeout sets `timedOut`, a throw leaves
          // `result` undefined, and a stale fence / interrupt means the answer
          // was discarded. Settling any of those as `{ ok: true }` would hand an
          // HTTP client a 200 for a handoff that never landed. Those verdicts
          // are re-derived below for the panel/ledger; the ordering is why they
          // cannot simply be read from there.
          const failure = !result
            ? "the dispatched turn failed before it produced a result"
            : result.timedOut
              ? "the dispatched turn timed out"
              : result.error
                ? `the dispatched turn failed: ${result.error}`
                : result.cancelled
                  ? "the dispatched turn was cancelled"
                  : !this.queueFenceCurrent(queueFence)
                    ? "the dispatched turn was discarded (thread reset)"
                    : undefined;
          this.choiceResults.turnEnded(
            spec.id,
            // Choice keeps its original contract untouched: a declared result or
            // nothing. Only live ingest opts into success-without-one.
            isLiveIngest
              ? failure
                ? { error: failure }
                : { resultOptional: true }
              : undefined
          );
        }
        if (dispatchSpeech && !this.queueFenceCurrent(queueFence)) {
          await this.voiceConsole?.cancelVisibleTurn(dispatchSpeech).catch(() => {});
          if (this.voiceConsoleSpeechByChannel.get(spec.target) === dispatchSpeech) {
            this.voiceConsoleSpeechByChannel.delete(spec.target);
          }
        } else if (dispatchSpeech) {
          await this.voiceConsole?.finishVisibleTurn(dispatchSpeech).catch((err) =>
            this.logger.warn(
              { err, bindingId: dispatchSpeech.bindingId, dispatch: spec.id },
              "voice console dispatch speech settlement failed"
            )
          );
          if (this.voiceConsoleSpeechByChannel.get(spec.target) === dispatchSpeech) {
            this.voiceConsoleSpeechByChannel.delete(spec.target);
          }
          if (!isLiveDispatch) {
            await this.voiceConsole?.markBindingActivitySettled(spec.target).catch((err) =>
              this.logger.warn(
                { err, bindingId: dispatchSpeech.bindingId, dispatch: spec.id },
                "isolated dispatch Voice Console binding settlement failed"
              )
            );
          }
        }
      }
      this.assertQueueFence(queueFence);
      if (!result) throw new Error("dispatch: injectTurn returned no result");

      // #67: consume the interrupt flag right after the turn ends (before any)
      // downstream delivery), so an interrupt that cancelled THIS turn suppresses
      // its report-back / chain advance below — its partial/stale output must not
      // reach whoever it was reporting to; the interrupt already issued a fresh
      // directive in its place. Consuming here (not at the gate) also means a
      // throw in the visibility/finalize code below can never leak the flag.
      const wasInterrupted = result.cancelled === true;

      // The prompt is over and its outcome is durable. Nothing below touches
      // the runtime, so let the next turn start before presentation cleanup.
      if (isLiveDispatch) queueFence?.release?.();

      // Claim onward work before best-effort Discord settlement. Boot replay
      // can recover this claim; a stuck card edit must not be its gate.
      await this.finishDispatchOnward(spec, result, wasInterrupted);

      // Finish delivery before the terminal card; the outcome and onward claim are already durable.
      const outputPresentation = await this.runDispatchSettlementStep(
        spec.id,
        msgRenderer ? "output-drain" : "output-presentation",
        async () => {
          if (msgRenderer) {
            await this.finalizeMessagesStream(target, spec, msgRenderer, result!, panelRef, header, showHeader);
          } else if (streamPanel && panelRef) {
            await cardRenderer!.finalize();
            await this.finalizeDispatchStream(target, spec, streamPanel, streamState, { ...result!, text: cardText });
            await this.deliverReplyAudio(spec.id, target, panelRef);
          } else if (statelessCard) {
            const finalCard = await this.publishStatelessHandoffCard(target, spec, panelRef, header, startedAt, result!);
            if (finalCard) await this.deliverReplyAudio(spec.id, target, finalCard);
          } else {
            await this.postDispatchOutput(target, spec, result!.text, result!.error);
          }
        }
      ).then(
        () => ({ status: "delivered" as const }),
        (err) => ({ status: "failed" as const, err })
      );

      // Card edits remain best-effort and cannot change the recorded turn outcome.
      if (statusPanel) {
        const finalState: TurnState = result.timedOut
          ? "Timed out"
          : result.error
            ? "Failed"
            : outputPresentation.status === "failed"
              ? "Failed"
              : "Done";
        const finalAction = result.timedOut
          ? `Timed out after ${this.config.TURN_TIMEOUT_SECONDS}s`
          : result.error
            ? result.error.slice(0, 200)
            : outputPresentation.status === "failed"
              ? `Output delivery failed; turn completed: ${String(outputPresentation.err).slice(0, 200)}`
              : (result.stopReason || "Completed");
        const cardSettlement = await this.awaitBoundedDispatchSettlement(
          spec.id,
          "status-card-finalize",
          statusPanel.finalize(finalState, finalAction)
        );
        statusCardDone = cardSettlement.outcome === "completed" &&
          finalState === "Done" && statusPanel.lastEditSucceeded;
        if (cardSettlement.outcome === "timed_out") {
          statusCardFinalizeTimeout = {
            durationMs: cardSettlement.durationMs,
            timeoutMs: cardSettlement.timeoutMs,
          };
        }
      }

      if (outputPresentation.status === "delivered") {
        if (this.preparedReplyAudio(spec.id)) result.audioSent = true;
        await this.maybeSpeakCapturedTurn(target, result, spec.id);
      }

      if (result.error) {
        throw new DispatchTurnError(
          result.error,
          result.text,
          result.stopReason ?? "",
          "failed",
          result.error,
          false,
          wasInterrupted
        );
      }
      return {
        output: result.text,
        stopReason: result.stopReason ?? "",
        deliveredOutput,
        toolSeen,
        statusCardDone,
        ...(statusCardFinalizeTimeout ? { statusCardFinalizeTimeout } : {}),
      };
    };

    // #76: resume starts go through the stagger/concurrency gate so a dozen
    // crash leftovers do not fire simultaneously at boot.
    const gatedRun = (queueFence?: ChannelQueueFence) =>
      isResume ? this.resumeScheduler.run(() => run(queueFence)) : run(queueFence);

    try {
      if (effectiveSession === "live") {
        // Share the thread's persistent session ⇒ must not overlap a user turn.
        return await (inheritedFence
          ? prepareRun(inheritedFence).then(() => gatedRun(inheritedFence))
          : this.queueOnChannel(this.queueChannelRef(spec.target, spec.targetPlatform), gatedRun, undefined, prepareRun));
      }
      // Isolated: own throwaway runtime, so it cannot collide with the thread's
      // live session and needn't queue. It therefore appears in NO channel queue
      // — `beginTurn` is the only thing that makes it visible to shutdown.
      const endTurn = this.beginTurn();
      try {
        return await settleWithTurnWatchdog(gatedRun, {
          timeoutMs: turnWatchdogTimeoutMs(
            this.config.TURN_TIMEOUT_SECONDS ?? 900
          ),
          label: `isolated dispatch ${spec.id}`,
          lastActivityAt: () => activity.at,
        });
      } catch (err) {
        if (err instanceof TurnWatchdogTimeoutError) {
          this.logger.error(
            { err, dispatch: spec.id, target: spec.target, timeoutMs: err.timeoutMs },
            "isolated dispatch watchdog expired; releasing the turn"
          );
        }
        throw err;
      } finally {
        endTurn();
      }
    } catch (err) {
      // #559: claim() already ran. A suspension thrown before session/prompt
      // used to leave the row active, and the watcher treats that as "SQL
      // owns suspension" — which was false. Shutdown still hands the row to
      // the next boot; a superseded fence cancels it. The operational sweep
      // is the net for a row this return did not reach.
      if (unstartedClaim && err instanceof DispatchSuspendedError) {
        const released = this.store.turnAttempts.releaseUnstartedClaim(unstartedClaim, err.suspension, err.reason);
        if (released === "stalled" && isStatelessHandoffWorker(spec)) {
          await this.renderPersistedAttemptCard(unstartedClaim);
        }
      }
      throw err;
    }
  }

  private async finishDispatchOnward(
    spec: DispatchSpec,
    result: InjectTurnResult,
    wasInterrupted: boolean
  ): Promise<void> {
    try {
      if (wasInterrupted) {
        this.logger.info(
          { dispatch: spec.id, target: spec.target, correlationId: spec.correlationId },
          "dispatch: onward delivery suppressed — turn was interrupted (#67)"
        );
      } else if (spec.chainId) {
        await this.runDispatchSettlementStep(
          spec.id,
          "chain-advance",
          () => this.advanceChain(spec, result.text, result.error)
        );
      } else if (spec.returnTo) {
        if (shouldInlineCardReportBack(spec)) {
          this.logger.info(
            { dispatch: spec.id, target: spec.target, returnTo: spec.returnTo },
            "dispatch: report-back inlined onto stateless handoff card"
          );
        } else {
          await this.runDispatchSettlementStep(
            spec.id,
            "report-back-claim",
            () => this.enqueueReportBack(spec, result.text, result.error)
          );
        }
      }
      const ledgerStatus = result.timedOut ? "timed_out" : result.error ? "failed" : "completed";
      await this.runDispatchSettlementStep(spec.id, "delegation-terminalize", async () => {
        this.store.updateDelegationStatus(spec.id, ledgerStatus);
      });
    } catch (err) {
      throw new DispatchTurnError(
        (err as Error)?.message ?? String(err),
        result.text,
        result.stopReason ?? "",
        result.timedOut ? "timed_out" : result.error ? "failed" : "completed",
        result.error,
        true,
        wasInterrupted
      );
    }
  }

  /**
   * Verified Thread Voice input deliberately enters the ordinary user-turn
   * pipeline. This is the single shared prompt builder: riders, harness speaker,
   * permissions, MCP servers, streaming text, live markers, and typed-message
   * interruption behavior therefore stay identical to a real Discord message.
   * `queueOnChannel` is the non-preemptive entry point — no generation bump and
   * no abort while a prior turn/playback owns the thread.
   */
  private async dispatchThreadVoice(
    spec: DispatchSpec
  ): Promise<{ output: string; stopReason: string }> {
    if (!this.voiceConsoleManager) throw new Error("Voice Console manager is not wired");
    if (
      !spec.authorId ||
      !spec.authorName ||
      (!spec.voiceConsoleBindingId && !spec.threadVoiceSessionId)
    ) {
      throw new Error("thread_voice dispatch is missing trusted speaker metadata");
    }
    const batch = this.store.getVoiceConsoleBatch(spec.id);
    const bindingId = spec.voiceConsoleBindingId ?? spec.threadVoiceSessionId!;
    const consoleId = spec.voiceConsoleId ?? batch?.binding.consoleId;
    if (
      !batch ||
      !batch.console ||
      batch.console.id !== consoleId ||
      batch.binding.id !== bindingId ||
      batch.binding.consoleId !== consoleId ||
      batch.binding.channelRef !== spec.target ||
      batch.authorId !== spec.authorId ||
      batch.authorName !== spec.authorName ||
      batch.prompt !== spec.prompt ||
      batch.segments.some(
        (segment) => segment.dispatchId !== spec.id ||
          segment.bindingId !== bindingId ||
          segment.authorId !== spec.authorId ||
          segment.authorName !== spec.authorName
      )
    ) {
      throw new Error("thread_voice dispatch metadata does not match its durable console batch");
    }

    const record = this.router.ensureSessionRecord({
      platform: PLATFORM,
      channelRef: spec.target,
      ...(batch.binding.parentRef ? { parentRef: batch.binding.parentRef } : {}),
      cwd: this.config.REPOS_ROOT,
    });
    try {
      this.store.recordDelegation({
        id: spec.id,
        kind: "thread_voice",
        sourceRef: null,
        targetRef: spec.target,
        worker: null,
        promptPreview: spec.prompt,
        correlationId: batch.console.id,
        status: "dispatched",
      });
    } catch (err) {
      this.logger.warn({ err, dispatch: spec.id }, "thread voice ledger record failed");
    }

    const synthetic: IncomingMessage = {
      channel: {
        platform: PLATFORM,
        id: spec.target,
        ...(batch.binding.parentRef ? { parentId: batch.binding.parentRef } : {}),
      },
      authorId: spec.authorId,
      authorName: spec.authorName,
      authorIsBot: false,
      text: spec.prompt,
    };
    try {
      if (this.quarantinedThreadVoiceDispatches.has(spec.id)) {
        throw new Error("thread_voice dispatch was quarantined before execution");
      }
      try {
        this.store.updateDelegationStatus(spec.id, "running", {
          ...(record.acpSessionId ? { acpSessionId: record.acpSessionId } : {}),
        });
      } catch { /* best effort */ }
      await this.queueOnChannel(this.queueChannelRef(spec.target, spec.targetPlatform), async (fence) => {
        if (this.quarantinedThreadVoiceDispatches.has(spec.id)) {
          throw new Error("thread_voice dispatch was quarantined while queued");
        }
        this.activeThreadVoiceDispatch.set(spec.target, spec.id);
        try {
          await this.handleIncomingMessageInner(synthetic, fence);
        } finally {
          if (this.activeThreadVoiceDispatch.get(spec.target) === spec.id) {
            this.activeThreadVoiceDispatch.delete(spec.target);
          }
        }
      });
      try { this.store.updateDelegationStatus(spec.id, "completed"); } catch { /* best effort */ }
      return { output: "", stopReason: "end_turn" };
    } catch (err) {
      try { this.store.updateDelegationStatus(spec.id, "failed"); } catch { /* best effort */ }
      throw err;
    } finally {
      this.quarantinedThreadVoiceDispatches.delete(spec.id);
      await this.voiceConsoleManager.markDispatchSettled(
        bindingId,
        spec.id
      );
    }
  }

  /** Fence one verified Thread Voice artifact without disturbing unrelated
   *  typed or dispatched work in the same channel. Called only when the
   *  DispatchWatcher reports that this exact id was already claimed. */
  async quarantineThreadVoiceDispatch(target: string, dispatchId: string): Promise<void> {
    this.quarantinedThreadVoiceDispatches.add(dispatchId);
    if (this.activeThreadVoiceDispatch.get(target) !== dispatchId) return;
    const speech = this.voiceConsoleSpeechByChannel.get(target);
    if (speech) await this.voiceConsole?.cancelVisibleTurn(speech);
    const record = this.store.getByChannel(PLATFORM, target);
    if (record) await this.router.abortTurn(record.id, { force: true });
  }

  /**
   * Headless ingest (#95): isolated silent scoring. No Discord posts unless
   * `target` is a snowflake (optional notifyThread). MCP is keyed by the
   * dispatch id, not a Discord session.
   */
  private async dispatchIngestEndpoint(
    spec: DispatchSpec
  ): Promise<{ output: string; stopReason: string }> {
    // #174: registered around the WHOLE body, not just `injectTurn`. The turn's
    // durable tail — the output post and the ledger status write below — runs
    // after the agent is done, and releasing before it would hide exactly that
    // work from the shutdown barrier. #246 extends that ownership to every
    // synchronous preflight above injectTurn as well.
    const endTurn = this.beginTurn();
    let agentId: string | undefined;
    let result: InjectTurnResult | undefined;
    let completed: { output: string; stopReason: string } | undefined;
    let failure: unknown;
    let resultSettlementFailed = false;
    let attempt: TurnAttempt | undefined;
    let lifecycle: InjectTurnOptions["lifecycle"];
    let outcomeOwned = false;
    let submittedThisAttempt = false;
    let previousAttempt: TurnAttempt | null | undefined;
    const attemptStore = this.store.turnAttempts;
    const isResume = spec.resume === true;
    try {
      previousAttempt = attemptStore.get(spec.id);
      if (this.restartCutoff) {
        throw DispatchSuspendedError.shutdown(spec.id, "restart cutoff reached before the ingest turn started");
      }
      const notifyId = isDiscordSnowflake(spec.target) ? spec.target : undefined;
      const endpoint = spec.correlationId ? this.store.getIngestEndpoint(spec.correlationId) : null;
      const presetName = endpoint?.preset ?? spec.preset;
      const preset = presetName
        ? this.store.getPresetByNameScoped(presetName, endpoint?.authoringParentRef ?? null)
        : null;

      // Establish the durable lifecycle row before any agent/catalog/spawn
      // preflight can fail. Re-entry with the exact id keeps the original row.
      try {
        if (!this.store.getDelegation(spec.id)) {
          this.store.recordDelegation({
            id: spec.id,
            kind: "ingest",
            sourceRef: null,
            targetRef: notifyId ?? null,
            worker: preset?.name ?? presetName ?? null,
            promptPreview: spec.prompt,
            correlationId: spec.correlationId ?? null,
            status: "dispatched",
          });
        }
      } catch (err) {
        this.logger.warn({ err, dispatch: spec.id }, "ingest: ledger record failed");
      }

      if (presetName && !preset) {
        throw new Error(`dispatch ${spec.id}: unknown preset "${presetName}"`);
      }
      const location = spec.location ?? endpoint?.location ?? LOCAL_LOCATION;
      agentId = preset?.agentId ?? spec.agentId ?? this.config.DEFAULT_AGENT;
      const restrictionChannelId = endpoint?.authoringParentRef ?? notifyId;
      // #308: protects public HTTP ingest before its synthetic turn starts;
      // deleting it lets an endpoint run outside its authoring-channel rule.
      const profile = this.router.resolveProfileForChannel(agentId, restrictionChannelId, location);
      if (!profile) {
        throw new Error(
          `dispatch ${spec.id}: ${this.router.unregisteredAgentMessage(agentId, `unknown agent "${agentId}" at "${location}"`)}`
        );
      }
      const cwd = preset?.repoPath ?? spec.cwd ?? this.config.REPOS_ROOT;
      const model = preset?.model ?? spec.model;
      const effort = preset?.effort ?? spec.effort;
      const synthetic: SessionRecord = {
        id: spec.id,
        platform: PLATFORM,
        channelRef: notifyId ?? spec.correlationId ?? spec.id,
        parentRef: endpoint?.authoringParentRef ?? null,
        agentId,
        acpSessionId: "",
        repoPath: cwd,
        configJson: JSON.stringify({
          ...(model ? { model } : {}),
          ...(effort ? { reasoningEffort: effort } : {}),
        }),
        createdUtc: spec.createdUtc,
        updatedUtc: spec.createdUtc,
      };
      this.ingestJobs.set(spec.id, synthetic);

      const authoring = endpoint ? await this.bindThreadRecord({
        platform: endpoint.platform, id: endpoint.authoringChannelRef,
        ...(endpoint.authoringParentRef ? { parentId: endpoint.authoringParentRef } : {}),
      }) : synthetic;
      const { riders } = resolveChannelPreset(this.config,
        authoring.parentRef ?? authoring.channelRef, authoring.channelRef);
      const prompt = withHarnessPreamble(applyPresetIdentity(spec.prompt, preset), riders);

      const isolatedSpawn = this.remoteDispatchSpawnOpts({
        spec,
        record: synthetic,
        effectiveSession: "isolated",
        workerLocation: location,
        profile,
        cwd,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      });
      const resumeSessionId = previousAttempt?.acpSessionId ?? undefined;
      if (isResume && !resumeSessionId) {
        throw DispatchSuspendedError.defect(spec.id,
          "resume requested but no ACP session id was ever recorded for this dispatch");
      }
      // #302/#421: prompted attempts are session-bound by the store. Ask the
      // initialized runtime whether it can load that exact id; provider and
      // location names are not capability signals.
      const identity = executionIdentity({
        agentId,
        location,
        session: "isolated",
        model: isolatedSpawn.model,
        effort: isolatedSpawn.effort,
        cwd,
        config: synthetic.configJson,
        // #302: ingest routing travels in the stored spec, which a
        // never-prompted resume replays verbatim and a prompted resume has
        // already acted on, so comparing it here only adds drift.
      });
      attemptStore.registerOwner(this.attemptBoot);
      attempt = attemptStore.claim(spec, identity, this.attemptBoot);
      lifecycle = {
        isCurrent: () =>
          !this.restartCutoff && Boolean(attempt && attemptStore.isCurrent(attempt)),
        onStdoutFallback: code => { if (attempt) this.recordStdoutFallback(attempt, code); },
        onSubmissionEvidence: evidence => { if (attempt) this.recordSubmissionEvidence(attempt, evidence); },
        onRemoteRecovery: (binding) => {
          if (!attempt || !attemptStore.recordRemoteRecovery(attempt, { ...binding, location })) {
            throw DispatchSuspendedError.superseded(spec.id,
              "remote recovery binding lost ingest ownership before prompt submission");
          }
        },
        onRemoteRecoveryReleased: (binding) => {
          if (!attempt || !attemptStore.releaseRemoteRecovery(attempt, { ...binding, location })) {
            throw DispatchSuspendedError.superseded(spec.id,
              "remote recovery handback lost ingest ownership after a pre-write failure");
          }
        },
        onRuntime: (pid, providerIdentity) => {
          try {
            if (!attempt) {
              throw DispatchSuspendedError.defect(spec.id, "no attempt was claimed for this ingest turn");
            }
            attemptStore.bindRuntime(attempt, pid, providerIdentity);
          } catch (bindErr) {
            throw DispatchSuspendedError.from(bindErr, spec.id, "binding the runtime to the attempt failed");
          }
        },
        beforePrompt: () => {
          try {
            if (this.restartCutoff) {
              throw DispatchSuspendedError.shutdown(spec.id, "restart cutoff reached before prompt submission");
            }
            if (!attempt) {
              throw DispatchSuspendedError.defect(spec.id, "no attempt was claimed for this ingest turn");
            }
            attemptStore.startPrompt(attempt);
            submittedThisAttempt = true;
            return this.beginSubmissionEvidence(attempt);
          } catch (promptErr) {
            throw DispatchSuspendedError.from(promptErr, spec.id, "recording prompt submission failed");
          }
        },
        onOutcome: (outcome) => {
          if (this.restartCutoff) {
            throw DispatchSuspendedError.shutdown(spec.id, "restart cutoff reached before the outcome was recorded");
          }
          if (!attempt) {
            throw DispatchSuspendedError.defect(spec.id, "no attempt was claimed for this ingest turn");
          }
          if (isResume && !submittedThisAttempt) {
            throw DispatchSuspendedError.defect(spec.id,
              "a resumed turn produced an outcome without this attempt submitting a prompt");
          }
          const workerStatus = outcome.timedOut
            ? "timed_out"
            : outcome.error || outcome.cancelled
              ? "failed"
              : "completed";
          const error = outcome.error ??
            (outcome.timedOut ? "ingest turn timed out" : outcome.cancelled ? "ingest turn was cancelled" : undefined);
          try {
            outcomeOwned = attemptStore.complete(attempt, {
              id: spec.id,
              target: spec.target,
              status: workerStatus === "completed" ? "completed" : "failed",
              output: outcome.text,
              stopReason: outcome.stopReason,
              ...(error ? { error, workerError: error } : {}),
              workerStatus,
              kind: "ingest",
              correlationId: spec.correlationId,
              finishedUtc: new Date().toISOString(),
            });
          } catch (completeErr) {
            throw DispatchSuspendedError.from(completeErr, spec.id, "recording the outcome failed");
          }
          if (!outcomeOwned) {
            throw DispatchSuspendedError.superseded(spec.id,
              "another attempt generation already recorded this dispatch's outcome");
          }
        },
        mayDeleteSession: () =>
          outcomeOwned || attemptStore.get(spec.id)?.state === "cancelled",
      };
      let outputTo: ChannelRef | undefined;
      if (notifyId) {
        const live = await this.threadLiveState(notifyId);
        if (this.restartCutoff) {
          throw DispatchSuspendedError.shutdown(spec.id, "restart cutoff reached while resolving the output thread");
        }
        if (live === "ok") {
          outputTo = { platform: PLATFORM, id: notifyId };
        }
      }
      if (this.choiceResults) {
        this.choiceResults.bindIngestWaiter(spec.id, {
          ...(notifyId ? { notifyThread: notifyId } : {}),
          endpoint,
        });
      }

      result = await this.injectTurn(null, isResume ? (await this.processRestartRender(previousAttempt!)).prompt : prompt, {
        session: "isolated",
        profile,
        ...(restrictionChannelId ? { restrictionChannelId } : {}),
        cwd,
        ...isolatedSpawn,
        strictModel: true,
        ...(resumeSessionId ? { resumeSessionId } : {}),
        lifecycle,
        ...(outputTo ? { outputTo } : {}),
        ...(spec.correlationId ? { correlationId: spec.correlationId } : {}),
        timeoutMs: this.config.TURN_TIMEOUT_SECONDS * 1000,
        onSession: (sessionId) => {
          if (!attempt) {
            throw DispatchSuspendedError.defect(spec.id, "no attempt was claimed for this ingest turn");
          }
          try {
            attemptStore.bind(attempt, sessionId);
          } catch (sessionErr) {
            throw DispatchSuspendedError.from(sessionErr, spec.id, "recording the ACP session id failed");
          }
          try {
            this.store.updateDelegationStatus(spec.id, "running", { acpSessionId: sessionId });
          } catch {
            /* best-effort */
          }
          this.choiceResults?.bindSession(sessionId, spec.id);
        },
        awaitIdle: true,
        logContext: { dispatch: spec.id, kind: "ingest" },
      });
      if (!outcomeOwned) lifecycle?.onOutcome(result);
      if (!result) throw new Error("ingest: injectTurn returned no result");
      if (outputTo) {
        await this.postDispatchOutput(outputTo, spec, result.text, result.error).catch((err) =>
          this.logger.warn({ err, dispatch: spec.id }, "ingest: notify post failed")
        );
      }
      if (result.timedOut) throw new Error(result.error ?? "ingest turn timed out");
      if (result.cancelled) throw new Error(result.error ?? "ingest turn was cancelled");
      if (result.error) throw new Error(result.error);
      completed = { output: result.text, stopReason: result.stopReason ?? "" };
    } catch (err) {
      failure = err;
      if (err instanceof ReauthParked && attempt && lifecycle && !outcomeOwned) {
        const parked = parkReauthAttempt(attemptStore, spec.id, err.park, previousAttempt?.promptStarted === true);
        if (parked) {
          await this.postReauthCard(spec.target, spec.id, err.park, err.message);
          failure = parked;
        }
      }
      if (!(failure instanceof DispatchSuspendedError) && lifecycle && !outcomeOwned) {
        try {
          lifecycle.onOutcome({
            text: result?.text ?? "",
            error: ingestFailureText(err),
          });
        } catch (ownerErr) {
          failure = ownerErr;
        }
      }
    } finally {
      let attemptState: TurnAttempt["state"] | undefined;
      try {
        attemptState = attemptStore.get(spec.id)?.state;
      } catch (stateErr) {
        if (attempt) failure = DispatchSuspendedError.from(stateErr, spec.id, "reading the final attempt state failed");
      }
      const cancelled = attemptState === "cancelled";
      const suspended = failure instanceof DispatchSuspendedError && !cancelled;
      const terminalFailure = cancelled ? new Error("cancelled by operator") : failure;
      // Result settlement owns every exit. Harvest and terminalization are
      // separate guarded steps so one failure cannot skip the other. A result
      // already accepted as `ok` remains immutable through later failures.
      if (!suspended && this.choiceResults) {
        if (!cancelled && result?.text) {
          try {
            const harvested = extractSeamResultFromText(result.text);
            if (harvested.ok) this.choiceResults.submitFromDispatch(spec.id, harvested.value);
          } catch (err) {
            failure ??= err;
          }
        }
        try {
          this.choiceResults.turnEnded(
            spec.id,
            terminalFailure
              ? { error: `ingest dispatch failed: ${ingestFailureText(terminalFailure)}` }
              : undefined
          );
        } catch (err) {
          resultSettlementFailed = true;
          failure ??= err;
        }
      }
      if (!suspended) {
        try {
          this.router.revokeMcpSession(spec.id);
        } catch (err) {
          failure ??= err;
        }
      }
      // Ledger terminalization is deliberately after HTTP result settlement.
      // If it fails, the watcher writes a done artifact and boot replay retries
      // only these completion effects; it never reruns the submitted input.
      if (!suspended && !resultSettlementFailed) {
        try {
          this.store.updateDelegationStatus(
            spec.id,
            result?.timedOut ? "timed_out" : failure ? "failed" : "completed"
          );
        } catch (err) {
          failure ??= err;
        }
      }
      this.ingestJobs.delete(spec.id);
      endTurn();
    }
    if (failure) throw failure;
    if (!completed) throw new Error("ingest: completed without a dispatch result");
    return completed;
  }

  private async threadLiveState(threadId: string): Promise<"ok" | "gone" | "archived"> {
    if (!this.adapter.getThreadLiveState) return "ok";
    try {
      const live = await this.adapter.getThreadLiveState({ platform: this.platformForChannel(threadId), id: threadId });
      if (live === undefined) return "gone";
      if (live.archived) return "archived";
      return "ok";
    } catch {
      return "ok";
    }
  }

  /**
   * DispatchWatcher branch for `kind: "compact"` (agent-triggered compaction).
   * Instead of injecting a turn, run the premium compaction pipeline on the
   * target thread via `compactThread`, then post the outcome as a result card
   * into that thread — reusing the same start-indicator panel, ledger, and
   * done-file plumbing every other dispatch gets, so the `▶`→`✅`/`❌` life-cycle
   * and the report-back-to-target are consistent with wake/watch.
   *
   * The actor is `spec.returnTo` (the caller thread the tool stamped); the target
   * is `spec.target`. Both are recorded on the ledger so a cross-thread
   * compaction (actor ≠ target) is an audited fact (guardrail: still allowed,
   * but never silent). A self-scoped compaction has actor == target.
   */
  private async dispatchCompact(spec: DispatchSpec): Promise<{ output: string; stopReason: string }> {
    const target = this.dispatchChannel(spec);
    const record = await this.bindThreadRecord(target, spec.cwd);
    const actor = spec.returnTo ?? spec.target;

    // Ledger the actor→target compaction (best-effort — never break the run).
    try {
      this.store.recordDelegation({
        id: spec.id,
        kind: "compact",
        sourceRef: actor,
        targetRef: spec.target,
        promptPreview: spec.prompt,
        correlationId: spec.correlationId ?? null,
        status: "dispatched",
      });
    } catch (err) {
      this.logger.warn({ err, dispatch: spec.id }, "compact-dispatch: ledger record failed");
    }

    const header = this.dispatchIndicatorHeader(spec, null);
    const startedAt = Date.now();
    const style = this.config.SEAM_DISPATCH_OUTPUT_STYLE ?? "messages";
    const statusPanelOn = this.config.SEAM_DISPATCH_STATUS_PANEL !== false;
    try { this.store.updateDelegationStatus(spec.id, "running"); } catch { /* best-effort */ }

    // STATUS PANEL (this feature): the "🗜 Compact" panel. Compaction runs its
    // own multi-agent pipeline rather than an injected turn, so there is no
    // agent-event stream to drive thinking/tools/context — the panel shows the
    // compaction lifecycle (Working → Done/Failed) with model/repo/elapsed. When
    // on, it supersedes the ▶ header on the summary message below. All the
    // config/profile reads stay inside this branch so the panel-off path is
    // untouched.
    const statusPanel = statusPanelOn
      ? await (async () => {
          const cfg = this.store.readConfig(record);
          const described = this.router.describeConfig(record);
          const compactProfile = this.router.getProfile(described.agent.value, described.location.value);
          return this.startDispatchStatusPanel(target, spec, {
            model: described.model?.value ?? cfg.model ?? this.choiceDefaultModel(record),
            ...(described.effort.value ? { effort: described.effort.value } : {}),
            cwd: this.effectiveCwd(record),
            ...(compactProfile ? { profile: compactProfile } : {}),
            isolated: false,
            ...(cfg.lastContextUsage
              ? {
                  cachedUsage: cfg.lastContextUsage,
                }
              : {}),
          });
        })()
      : undefined;
    if (statusPanel) statusPanel.status.setAction("Compacting…");

    // Start indicator: post the same slim indicator dispatchInjectTurn posts, so
    // the target thread shows the compaction is underway. Suppress the ▶ header
    // when the status panel already carries the "🗜 Compact" type. Best-effort.
    const showHeader = !statusPanel;
    const panelRef = await this.postDispatchStartIndicator(target, header, style, spec, showHeader);

    // Finalize the indicator into its terminal (done/error) state in place, so
    // the one message is the whole life-cycle (mirrors finalizeDispatchStream).
    // The compaction summary is short, so it always fits one plain message.
    const finalize = async (body: string, error?: string): Promise<void> => {
      if (!panelRef) return;
      try {
        if (style === "messages") {
          // With the status panel on, it carries the "🗜 Compact" type + terminal
          // state, so the summary message drops the ▶/✅/❌ header line.
          const doneHeader = header.replace(/^▶/, error ? "❌" : "✅");
          const headerBlock = showHeader ? `_${doneHeader}_\n\n` : "";
          const content = error
            ? `${headerBlock}❌ ${error.slice(0, 1500)}`
            : `${headerBlock}${body}`;
          await this.adapter.editMessage(panelRef, content.slice(0, DISCORD_MESSAGE_MAX));
          return;
        }
        const panel = this.dispatchStreamPanel({
          header,
          text: body,
          done: true,
          elapsedMs: Date.now() - startedAt,
          ...(error ? { error } : {}),
        });
        if (this.adapter.editPanel) await this.adapter.editPanel(panelRef, panel);
        else await this.adapter.editMessage(panelRef, serializePanelText(panel));
      } catch (err) {
        this.logger.warn({ err, dispatch: spec.id }, "compact-dispatch: finalize edit failed");
      }
    };

    try {
      const res = await this.compactThread(record, {
        ...(spec.compactSource ? { source: spec.compactSource } : {}),
        channel: target,
        onProgress: (m) => this.logger.debug({ dispatch: spec.id, compact: spec.target }, m),
      });
      // #179: state the attachment outcome explicitly, including the cases
      // where the binding was deliberately left alone. Silence used to be the
      // only signal that the seeded session had nothing pointing at it.
      let summary =
        `✅ Compacted into a new session \`${res.newSessionId}\` via the multi-agent pipeline ` +
        `(${res.stats.chunks} chunk(s)` +
        (res.analysisExecutor
          ? `, analysis ${res.analysisExecutor.displayName} · ${res.analysisExecutor.model}`
          : "") +
        `). ` +
        `${stripMarkdownEmphasis(describeAttachOutcome(res.attachment, { newId: res.newSessionId, sourceId: res.originalSessionId }))} ` +
        `Original \`${res.originalSessionId}\` is preserved (review or delete it from the session manager).`;
      await finalize(summary);
      await statusPanel?.finalize("Done", `Compacted (${res.stats.chunks} chunk(s))`).catch(() => {});
      // Attach the full premium report for review, alongside the panel.
      await this.sendResultFile(target, res.originalSessionId, res.reportMarkdown, "premium-compaction").catch(async err => {
        const warning = `Compaction succeeded, but its report was not delivered: ${err instanceof Error ? err.message : String(err)}`;
        summary += `\n\n⚠️ ${warning}`;
        this.logger.warn({ err, dispatch: spec.id }, "compact-dispatch: report delivery failed");
        await this.adapter.sendMessage(target, `⚠️ ${warning}`).catch(noticeError =>
          this.logger.warn({ err: noticeError, dispatch: spec.id }, "compact-dispatch: report warning delivery failed"));
      });
      try { this.store.updateDelegationStatus(spec.id, "completed"); } catch { /* best-effort */ }
      this.logger.info(
        { dispatch: spec.id, actor, target: spec.target, newSessionId: res.newSessionId, attachment: res.attachment },
        "compact-dispatch: completed"
      );
      return { output: summary, stopReason: "compacted" };
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      await finalize("", message);
      await statusPanel?.finalize("Failed", message.slice(0, 200)).catch(() => {});
      if (!panelRef) {
        // No indicator to carry the error — post a standalone failure line/card.
        if (style === "messages") {
          await this.adapter.sendMessage(target, `❌ ${message.slice(0, 1500)}`).catch(() => {});
        } else {
          await this.sendResultCard(target, "✨ Compaction failed", `❌ ${message.slice(0, 1500)}`, DISPATCH_ERROR_COLOR).catch(() => {});
        }
      }
      try { this.store.updateDelegationStatus(spec.id, "failed"); } catch { /* best-effort */ }
      this.logger.warn({ err, dispatch: spec.id, target: spec.target }, "compact-dispatch: failed");
      throw new Error(message);
    }
  }

  /** Report-back: enqueue a fresh dispatch that delivers a completed handoff's
   *  output into its `returnTo` thread, wrapped so the receiving agent knows it
   *  is a report-back and from where. Correlation-linked; kind = report_back.
   *  Idempotent on `correlationId` (#77): the ledger is the source of truth —
   *  a crash between this enqueue and the watcher's done-file commit used to
   *  re-run the worker and deliver twice. We claim the `report_back` ledger
   *  row first so a re-run sees it and skips.
   *
   *  Follow-up (not this patch): moving report-back enqueue to AFTER the
   *  done-file commit would close the window structurally, but it's a larger
   *  watcher/orchestrator contract change. Dedup is the smaller, safer fix. */
  private async enqueueReportBack(
    spec: DispatchSpec,
    output: string,
    error?: string
  ): Promise<void> {
    const returnTo = spec.returnTo;
    if (!returnTo || spec.reportBack === false || (returnTo === spec.target && spec.returnToPlatform === spec.targetPlatform)) return;
    const correlation = spec.correlationId ?? spec.id;
    const body = error
      ? `The worker did not complete cleanly: ${error}\n\n--- partial output ---\n${output}`
      : output;
    const wrapped = [
      `<seam-report-back correlation="${correlation}" ${spec.targetPlatform === "google-chat" ? "from-space" : "from-thread"}="${spec.targetPlatform === "google-chat" ? spaceTarget(spec.target) : spec.target}">`,
      body,
      `</seam-report-back>`,
      ``,
      `The worker you handed off to (${spec.targetPlatform === "google-chat" ? `Space ${spaceTarget(spec.target)}` : `thread ${spec.target}`}) has finished — its output is above. Continue based on it.`,
    ].join("\n");
    const id = randomUUID();
    const reportSpec: DispatchSpec = {
      id,
      target: returnTo,
      ...(spec.returnToPlatform ? { targetPlatform: spec.returnToPlatform } : {}),
      prompt: wrapped,
      session: "live",
      correlationId: correlation,
      kind: "report_back",
      // #153: the report-back card names the WORKER thread it came from, and
      // excerpts the ORIGINAL ask — its own `prompt` is the worker's wrapped
      // output, which would show the answer where the question belongs.
      originThreadRef: spec.target,
      ...(spec.targetPlatform ? { originPlatform: spec.targetPlatform } : {}),
      ...(spec.prompt ? { originPrompt: spec.prompt } : {}),
      createdUtc: new Date().toISOString(),
    };
    const enqueued = await this.claimAndEnqueueReportBack(correlation, reportSpec, {
      sourceRef: spec.target,
      targetRef: returnTo,
    });
    if (enqueued) {
      this.logger.info({ reportBack: id, returnTo, correlation }, "dispatch: report-back enqueued");
    }
  }

  /**
   * Claim a `report_back` ledger row for `correlationId` and enqueue `spec`.
   * Returns true if this call wrote/repaired the spec, false if a durable
   * artifact (or a terminal delivery row) already proves no write is needed.
   * The ledger write is committed BEFORE the spec lands so a crash in the
   * watcher window (after we return, before the done-file) still sees the claim.
   */
  private async claimAndEnqueueReportBack(
    correlationId: string,
    spec: DispatchSpec,
    refs: { sourceRef: string | null; targetRef: string | null }
  ): Promise<boolean> {
    const existingClaim = this.store.getReportBackByCorrelation(correlationId);
    if (existingClaim) {
      const artifact = await dispatchArtifactState(this.config.DATA_DIR, existingClaim.id,
        (id) => this.store.isDispatchCompleted(id));
      if (artifact) {
        this.logger.info(
          { correlationId, spec: existingClaim.id, artifact },
          "dispatch: report-back already has a durable artifact (#77)"
        );
        return false;
      }
      if (!["completed", "failed", "timed_out"].includes(existingClaim.status)) {
        // The DB claim is the durable outbox key. A crash can land after that
        // commit but before the pending file rename; reconstruct the complete
        // spec from the parent's done output and reuse the claimed id.
        await enqueueDispatchSpec(this.config.DATA_DIR, {
          ...spec,
          id: existingClaim.id,
          createdUtc: existingClaim.createdUtc,
        }, this.store.turnAttempts);
        this.store.updateDelegationStatus(existingClaim.id, "dispatched");
        this.logger.warn(
          { correlationId, spec: existingClaim.id },
          "dispatch: repaired report-back claim with missing queue artifact"
        );
        return true;
      }
      this.logger.info(
        { correlationId, spec: existingClaim.id, status: existingClaim.status },
        "dispatch: report-back already delivered (#77)"
      );
      return false;
    }
    const queued = await findQueuedReportBackSpec(this.config.DATA_DIR, correlationId);
    if (queued) {
      // Repair: a pre-#77 (or crash-between-enqueue-and-claim) spec is already
      // on disk. Backfill the ledger so later restarts don't depend on the file.
      this.store.tryRecordReportBack({
        id: queued.id,
        kind: "report_back",
        sourceRef: refs.sourceRef,
        targetRef: refs.targetRef,
        promptPreview: queued.prompt,
        correlationId,
        status: "dispatched",
      });
      this.logger.info(
        { correlationId, existing: queued.id },
        "dispatch: report-back skipped — spec already queued (#77)"
      );
      return false;
    }
    const claimed = this.store.tryRecordReportBack({
      id: spec.id,
      kind: "report_back",
      sourceRef: refs.sourceRef,
      targetRef: refs.targetRef,
      promptPreview: spec.prompt,
      correlationId,
      status: "dispatched",
    });
    if (!claimed) {
      this.logger.info(
        { correlationId, spec: spec.id },
        "dispatch: report-back skipped — lost the atomic claim (#77)"
      );
      return false;
    }
    await enqueueDispatchSpec(this.config.DATA_DIR, spec, this.store.turnAttempts);
    return true;
  }

  /**
   * Chain advance (#25): a dispatch carrying a `chainId` has completed. The
   * chain row is the durable source of truth — read it and drive the chain one
   * step forward:
   *  - on a hop error, mark the chain failed and tell the origin;
   *  - if hops remain, pipe THIS hop's output into the next hop as its input
   *    (fresh dispatch, same chainId, kind="forward");
   *  - if none remain, deliver the final output to the chain's `originRef`
   *    (a normal report-back) and `completeChain`.
   *
   * #77: a crash between this advance and the watcher's done-file used to
   * re-run the same hop and advance AGAIN (skip a worker, or double-deliver
   * the origin). We claim a hop-scoped `report_back` ledger row (keyed on
   * this spec's id — chain hops share `correlationId = chainId`, so that
   * key alone cannot distinguish hops) BEFORE mutating the chain, so a
   * re-run of the same hop is a no-op. The chain's origin delivery uses
   * the same report-back claim on `chainId`.
   */
  /**
   * Replay the DURABLE completion actions for a dispatch whose done-file exists
   * but whose ledger row never went terminal (#174).
   *
   * The worker is NOT rerun — its output comes from the done-file. Only the
   * three side effects the store owns are replayed, in the same order and
   * through the same DB-first entry points the live path uses, so the
   * report-back claim stays atomic and dedup is unchanged.
   *
   * Safe to call repeatedly: `claimAndEnqueueReportBack` refuses a correlation
   * that already has a ledger row, and `advanceChain` refuses a chain that is
   * not `running`.
   */
  async replayCompletedDispatch(result: DispatchResult, route: CompletionRoute): Promise<void> {
    const text = result.output ?? "";
    const workerError = result.workerError ?? (result.completionError ? undefined : result.error);
    const ledger = this.store.getDelegation(result.id);
    // The ROUTE is authoritative for the onward address, not the done-file.
    //
    // Keeping the route authoritative prevents a classifier/replay mismatch:
    // chain routes must carry their explicit chain id and report-back routes
    // their explicit destination. Legacy delivery-bearing files that lack both
    // are skipped before reaching this method rather than routed by guesswork.
    const routedChainId = route.action === "chain" ? route.chainId : result.chainId;
    const routedReturnTo = route.action === "report_back" ? route.returnTo : result.returnTo;
    // Rebuild only the fields the onward paths actually read.
    const attempt = this.store.turnAttempts.get(result.id);
    const spec: DispatchSpec = {
      id: result.id,
      target: result.target,
      ...(result.targetPlatform ?? attempt?.spec.targetPlatform ? { targetPlatform: result.targetPlatform ?? attempt?.spec.targetPlatform } : {}),
      ...(result.returnToPlatform ?? attempt?.spec.returnToPlatform ? { returnToPlatform: result.returnToPlatform ?? attempt?.spec.returnToPlatform } : {}),
      prompt: result.originPrompt ?? attempt?.spec.prompt ?? "",
      session: "live",
      createdUtc: new Date().toISOString(),
      ...(result.correlationId ? { correlationId: result.correlationId } : {}),
      ...(routedReturnTo ? { returnTo: routedReturnTo } : {}),
      ...(result.reportBack !== undefined ? { reportBack: result.reportBack } : {}),
      ...(routedChainId ? { chainId: routedChainId } : {}),
    };

    // ORDER IS LOAD-BEARING. The onward side effect must be durably claimed
    // BEFORE the worker row goes terminal, because the non-terminal row is the
    // only thing that brings us back here after a crash.
    //
    // Terminalizing first would recreate the exact bug this repairs: a crash
    // between the two steps leaves a terminal row with no report-back, the
    // next boot skips the done-file, and the answer is lost permanently.
    //
    // Crash-safety of this order:
    //   before onward       → row non-terminal, done-file present → replayed
    //   between the two     → row non-terminal → replayed; the report-back's
    //                         DB-first claim sees its own ledger row and
    //                         returns false, so no double delivery
    //   after terminalize   → row terminal → skipped, correctly
    // The ROUTE decides, not the presence of a field. `returnTo` is not a
    // delivery address on every kind — a compact spec stamps the ACTOR there,
    // and compact/ingest/thread_voice already delivered their own results — so
    // inferring "returnTo ⇒ report-back" here would invent a delivery the live
    // path never performs. Kinds that genuinely finish with nothing onward
    // (wake, watch, report_back, …) route to `terminalize` and fall straight
    // through. Anything whose delivery cannot be PROVEN never reaches this
    // method; `completionRoute` skips it and leaves the row non-terminal.
    if (route.action === "chain") {
      await this.advanceChain(spec, text, workerError);
    } else if (route.action === "report_back") {
      await this.enqueueReportBack(spec, text, workerError);
    }
    // No live panel survived to flip the worker's card; project the outcome.
    if (attempt) await this.renderPersistedAttemptCard(attempt);

    // #246: ingest's HTTP result is a completion side effect just like the
    // ledger transition. A definitive done artifact can settle a stranded
    // pending row without replaying the submitted prompt. Genuine uncertainty
    // (no done artifact) never reaches this method and remains pending.
    const kind = result.kind ?? ledger?.kind;
    if (kind === "ingest" && this.choiceResults) {
      const endpoint = result.correlationId
        ? this.store.getIngestEndpoint(result.correlationId)
        : null;
      const failed = result.status === "failed";
      if (text) {
        const harvested = extractSeamResultFromText(text);
        if (harvested.ok) this.choiceResults.submitFromDispatch(result.id, harvested.value);
      }
      this.choiceResults.turnEnded(
        result.id,
        failed
          ? {
              error: `ingest dispatch failed: ${ingestFailureText(
                workerError ?? result.error ?? "durable dispatch failure"
              )}`,
            }
          : endpoint?.thread
            ? { resultOptional: true }
            : undefined
      );
    }

    // Only now is the completion fully recorded. A throw above propagates to
    // the caller, which logs and leaves the row non-terminal for the next boot
    // — retrying is safe, dropping it is not.
    const ledgerStatus = result.workerStatus ?? (result.status === "completed" ? "completed" : "failed");
    this.store.updateDelegationStatus(result.id, ledgerStatus);
  }

  private async advanceChain(spec: DispatchSpec, output: string, error?: string): Promise<void> {
    const chainId = spec.chainId;
    if (!chainId) return;
    const chain = this.store.getChain(chainId);
    if (!chain) {
      this.logger.warn({ chainId, dispatch: spec.id }, "chain: advance for unknown chain");
      throw new Error(`chain ${chainId} not found for completed dispatch ${spec.id}`);
    }
    if (chain.status !== "running") {
      this.logger.info({ chainId, status: chain.status }, "chain: advance on non-running chain — ignored");
      return; // A prior replay already completed the chain.
    }

    // The plan row and chain pop commit in ONE SQLite transaction. Its stored
    // child id/worker are the authority on replay; never infer phase from the
    // mutated remaining-hop list.
    const plan = this.store.planChainHopCompletion({
      dispatchId: spec.id,
      chainId,
      failed: Boolean(error),
      promptPreview: spec.prompt,
    });
    if (!plan) throw new Error(`chain ${chainId} could not durably plan completion ${spec.id}`);

    if (plan.nextHop) {
      const next = buildChainHopSpec({
        id: plan.dispatchId,
        chainId,
        worker: plan.nextHop,
        prompt: output,
        originRef: plan.originRef,
      });
      const artifact = await dispatchArtifactState(this.config.DATA_DIR, plan.dispatchId,
        (id) => this.store.isDispatchCompleted(id));
      if (!artifact) await enqueueDispatchSpec(this.config.DATA_DIR, next, this.store.turnAttempts);
      this.logger.info(
        { chainId, dispatch: next.id, worker: plan.nextHop, repaired: !plan.created },
        "chain: next hop durably queued"
      );
      return;
    }

    const body = error
      ? `The chain broke at a hop: ${error}\n\n--- partial output ---\n${output}`
      : output;
    await this.enqueueChainDelivery(plan.originRef, chainId, body, plan.dispatchId);
    this.store.completeChain(chainId, error ? "failed" : "completed");
    this.logger.info(
      { chainId, originRef: plan.originRef, failed: Boolean(error) },
      "chain: terminal delivery durably queued"
    );
  }

  /** Deliver a chain's terminal output into its origin thread as a fresh live
   *  dispatch (correlation-linked to the chain). Deliberately carries NO
   *  `chainId`, so this delivery does not itself try to advance a chain.
   *  Written atomically via `enqueueDispatchSpec`. Idempotent on `chainId`
   *  via the same #77 report-back claim as a normal handoff report-back. */
  private async enqueueChainDelivery(
    originRef: string,
    chainId: string,
    body: string,
    deliveryId: string = randomUUID()
  ): Promise<void> {
    const id = deliveryId;
    const wrapped = [
      `<seam-chain-result chain="${chainId}">`,
      body,
      `</seam-chain-result>`,
      ``,
      `The multi-hop chain ${chainId} has finished — its final output is above.`,
    ].join("\n");
    // #153: this delivery's own prompt is the chain's wrapped RESULT, so carry
    // the chain's original ask for the card's Prompt field. A chain has many
    // hops and no single source thread, so no originThreadRef.
    const chainPrompt = this.store.getChain(chainId)?.promptPreview;
    const spec: DispatchSpec = {
      id,
      target: originRef,
      prompt: wrapped,
      session: "live",
      correlationId: chainId,
      kind: "report_back",
      ...(chainPrompt ? { originPrompt: chainPrompt } : {}),
      createdUtc: new Date().toISOString(),
    };
    const enqueued = await this.claimAndEnqueueReportBack(chainId, spec, {
      sourceRef: chainId,
      targetRef: originRef,
    });
    if (enqueued) {
      this.logger.info({ chainId, originRef, delivery: id }, "chain: origin delivery enqueued");
    }
  }

  /** Post a dispatch's captured output to the target thread — cards, or a file
   *  when it's too long. Best-effort: a Discord failure must not fail the
   *  dispatch, whose real result channel is the done-file. */
  private async postDispatchOutput(
    channel: ChannelRef,
    spec: DispatchSpec,
    text: string,
    error?: string
  ): Promise<void> {
    if (!error && this.preparedReplyAudio(spec.id)) {
      await this.sendTerminalAttemptDelivery(spec.id, channel, { kind: "message", text });
      return;
    }
    if (error) await this.postDispatchProse(channel, spec, "", error);
    await this.renderCapturedAgentText(channel, text,
      (prose) => prose.trim() || !error
        ? this.postDispatchProse(channel, spec, prose) : Promise.resolve(), spec);
  }

  private async postDispatchProse(
    channel: ChannelRef,
    spec: DispatchSpec,
    text: string,
    error?: string
  ): Promise<void> {
    const label = spec.correlationId ? `${spec.id} · ${spec.correlationId}` : spec.id;
    const style = this.config.SEAM_DISPATCH_OUTPUT_STYLE ?? "messages";
    try {
      if (style === "messages") {
        // Default: traditional plain assistant messages — like talking to the
        // bot directly. Errors stay a short visible plain line, not a big embed.
        if (error) {
          await this.adapter.sendMessage(channel, `❌ ${error.slice(0, 1500)}`);
        }
        const body = text.trim();
        if (!body) {
          if (!error) await this.adapter.sendMessage(channel, "✅ Done — no output.");
          return;
        }
        await this.postPlainChunks(
          channel,
          body,
          label,
          "dispatch",
          `✅ Done — full output attached (${body.length} chars).`
        );
        return;
      }

      // Opt-in "card" style: today's blue "📨 Dispatch" embeds (unchanged).
      if (error) {
        await this.sendResultCard(
          channel,
          "📨 Dispatch failed",
          `❌ ${error.slice(0, 1500)}`,
          0xe74c3c
        );
      }
      const body = text.trim();
      if (!body) {
        if (!error) {
          await this.sendResultCard(channel, "📨 Dispatch", "✅ Done — no output.", DISPATCH_COLOR);
        }
        return;
      }
      const chunks = this.chunkString(body, 3900);
      if (chunks.length <= 3) {
        for (let j = 0; j < chunks.length; j++) {
          const suffix = chunks.length > 1 ? ` (${j + 1}/${chunks.length})` : "";
          await this.sendResultCard(channel, `📨 Dispatch${suffix}`, chunks[j]!, DISPATCH_COLOR);
        }
      } else {
        await this.sendResultCard(
          channel,
          "📨 Dispatch",
          `✅ Done — full output attached (${body.length} chars).`,
          DISPATCH_COLOR
        );
        await this.sendResultFile(channel, label, body, "dispatch");
      }
    } catch (err) {
      this.logger.warn({ err, dispatch: spec.id }, "dispatch: posting output to thread failed");
    }
  }

  /** Title-prefix for a dispatched turn's status panel — the dispatch TYPE with
   *  an icon, e.g. "📨 Handoff", "⏰ Wake". The renderer appends the turn state,
   *  so the panel header reads "📨 Handoff · Working" → "📨 Handoff · Done". A
   *  hop carrying a chainId reads as "🔗 Chain" regardless of its kind, mirroring
   *  {@link dispatchKindLabel}. */
  private dispatchPanelTitle(kind: DelegationKind | undefined, chained: boolean): string {
    return dispatchPanelTitle(kind, chained);
  }

  /** Human label for a dispatch kind, used in the start indicator. A hop
   *  carrying a chainId reads as "chain" regardless of its kind. */
  private dispatchKindLabel(kind: DelegationKind | undefined, chained: boolean): string {
    if (chained) return "chain";
    switch (kind) {
      case "forward": return "forward";
      case "wake": return "wake fired";
      case "watch": return "watch fired";
      case "report_back": return "report-back";
      case "peek": return "peek";
      case "compact": return "compact";
      case "scheduled": return "scheduled";
      case "parked": return "parked prompt";
      case "choice": return "choice";
      case "ingest": return "ingest";
      case "migrate_self": return "self migration";
      case "handoff":
      default: return "handoff";
    }
  }

  /** Collapse a prompt to a single-line preview of at most `max` characters,
   *  using the ONE shared excerpt convention (#153) — word boundary, never
   *  mid-grapheme. No word cap here: the char cap is the whole budget. */
  private previewLine(s: string, max: number): string {
    return promptExcerpt(s, { words: 0, chars: max });
  }

  /**
   * The one "what is this, exactly" field every non-status observability card
   * carries — the queued-prompt card (#154) and the slash-steer card (#155).
   * Uses the same excerpt convention as the dispatched-turn panel (#153) so a
   * prompt reads identically wherever you meet it. An empty prompt yields no
   * field rather than an empty one.
   */
  private promptField(
    prompt: string,
    name = "Prompt"
  ): StructuredPanel["fields"] {
    const excerpt = promptExcerpt(prompt);
    return excerpt ? [{ name, value: excerpt, inline: false }] : [];
  }

  /**
   * Provenance for a dispatched turn's status card (#153): what the work is,
   * and where it came from.
   *
   * Everything redundant is dropped rather than rendered:
   *   - the source thread, when it IS the thread this card is posted in (an
   *     isolated preset worker runs in its delegator's own thread);
   *   - the source channel, when it matches this thread's channel — the common
   *     case, and pure noise on the card.
   *
   * Best-effort by construction: an unresolvable name is simply omitted, never
   * an error and never a raw snowflake.
   */
  private async resolveDispatchOrigin(
    spec: DispatchSpec,
    target: ChannelRef
  ): Promise<PanelOrigin | undefined> {
    const refs = dispatchOriginRefs(spec);
    const origin: PanelOrigin = {};
    const excerpt = promptExcerpt(refs.prompt);
    if (excerpt) origin.promptExcerpt = excerpt;

    if (refs.threadRef && (refs.threadRef !== target.id || (spec.originPlatform ?? spec.returnToPlatform ?? target.platform) !== target.platform)) {
      const sourcePlatform = spec.originPlatform ?? spec.returnToPlatform ?? this.platformForChannel(refs.threadRef);
      const sourceRecord = this.recordForChannel(refs.threadRef, sourcePlatform);
      const sourceRef = { platform: sourcePlatform, id: sourceRecord?.channelRef ?? refs.threadRef };
      const name = await this.adapter
        .getThreadName?.(sourceRef)
        .catch(() => undefined);
      if (name) origin.threadName = sourcePlatform === "google-chat" ? `Space ${name}` : name;
      const sourceParent = this.channelOfThread(sourceRef);
      if (sourceParent && sourceParent !== this.channelOfThread(target)) {
        const channelName = await this.adapter
          .getChannelName?.(sourceParent)
          .catch(() => undefined);
        if (channelName) origin.channelName = channelName;
      }
    }
    return hasOrigin(origin) ? origin : undefined;
  }

  /**
   * The channel a thread lives in: the ref's own `parentId` when the caller had
   * it, else the session record's `parentRef`.
   *
   * Load-bearing for the "omit redundant same-channel labels" rule (#153) — a
   * dispatch target is built from a bare thread id and carries no `parentId`,
   * so without this fallback every cross-thread card would compare against
   * `undefined`, decide the channels differ, and print exactly the noise the
   * issue asks us to drop.
   */
  private channelOfThread(ref: ChannelRef): string | undefined {
    if (ref.parentId) return ref.parentId;
    return this.store.getByChannel(ref.platform, ref.id)?.parentRef ?? undefined;
  }

  /** The start-indicator header line for a dispatch, e.g.
   *  `▶ handoff · thread <id> → <preview>` or `▶ watch fired · <preview>`.
   *  Kind-aware, with the source/caller shown when known (a preset name, or the
   *  report-back thread that handoff/forward default to the caller). */
  private dispatchIndicatorHeader(spec: DispatchSpec, preset: Preset | null): string {
    const label = this.dispatchKindLabel(spec.kind, !!spec.chainId);
    const preview = this.previewLine(dispatchDisplayPrompt(spec), 70);
    const source = preset
      ? `preset "${preset.name}"`
      : spec.returnTo
        ? spec.returnToPlatform === "google-chat" ? `Space ${spaceTarget(spec.returnTo)}` : `thread ${spec.returnTo}`
        : undefined;
    return source
      ? `▶ ${label} · ${source} → ${preview}`
      : `▶ ${label} · ${preview}`;
  }

  /** Tail of `s` bounded to the embed budget, prefixed with an ellipsis when
   *  truncated (we keep the freshest output visible while streaming). */
  private tailForPanel(s: string): string {
    if (s.length <= DISPATCH_STREAM_DESC_MAX) return s;
    return `…${s.slice(s.length - DISPATCH_STREAM_DESC_MAX)}`;
  }

  private statelessCardDelivery(target: ChannelRef, spec: DispatchSpec, card: string): [] | [DeliveryNonceOptions] {
    return target.platform === "google-chat" && isStatelessHandoffWorker(spec)
      ? [{ nonce: `${spec.id}-${card}`, enforceNonce: true, followBinding: false }]
      : [];
  }

  /** Post the slim start indicator for a dispatch into the target thread and
   *  return its message ref (the message that then streams/finalizes in place).
   *  In the default "messages" style this is a one-line italic plain indicator
   *  (`_▶ handoff · … → preview_`); in "card" style it's the legacy embed panel.
   *  Best-effort: a post failure must never break the turn — it just costs live
   *  visibility, so we log and return undefined. */
  private async postDispatchStartIndicator(
    target: ChannelRef,
    header: string,
    style: "messages" | "card",
    spec: DispatchSpec,
    showHeader = true,
    queueFence?: ChannelQueueFence
  ): Promise<MessageRef | undefined> {
    if (!this.queueFenceCurrent(queueFence)) return undefined;
    try {
      if (style === "messages") {
        // When the status panel carries the dispatch type, the streamed answer
        // omits the ▶ header — it starts as a bare "starting…" placeholder and
        // grows into a clean plain reply below the panel.
        return await this.adapter.sendMessage(
          target,
          showHeader ? `_${header}_` : "_starting…_"
        );
      }
      const startPanel = this.dispatchStreamPanel({ header, text: "", done: false, elapsedMs: 0 });
      return this.adapter.sendPanel
        ? await this.adapter.sendPanel(target, startPanel, ...this.statelessCardDelivery(target, spec, "worker-card"))
        : await this.adapter.sendMessage(target, serializePanelText(startPanel), ...this.statelessCardDelivery(target, spec, "worker-card"));
    } catch (err) {
      this.logger.warn({ err, dispatch: spec.id }, "dispatch: start-indicator post failed");
      return undefined;
    }
  }

  /**
   * Build, post, and arm the traditional live STATUS PANEL for a dispatched
   * turn — the same {@link TurnStatus} + {@link renderStatusPanel} the user-turn
   * path uses — titled with the dispatch TYPE. Returns the live panel (whose
   * `handleEvent` the caller wires into `injectTurn`'s `onEvent`), or undefined
   * when the panel is disabled or the initial post failed (best-effort: a panel
   * failure never breaks the dispatch — it just costs visibility).
   *
   * Context-window health is seeded here so the panel isn't blank before the
   * first `usage-update`: a LIVE dispatch reuses the target thread's cached
   * session usage; an ISOLATED dispatch starts blank and fills from the fresh
   * runtime's `usage-update` events during the turn. A catalog estimate never
   * raises an observed budget. Unknown usage is omitted.
   */
  private async startDispatchStatusPanel(
    target: ChannelRef,
    spec: DispatchSpec,
    resolved: {
      model: string;
      effort?: string;
      cwd: string;
      profile?: AgentAdapter;
      isolated: boolean;
      cachedUsage?: SessionConfigState["lastContextUsage"];
    },
    queueFence?: ChannelQueueFence,
    /** Reuse a resumed attempt's card, replacing only an unavailable message. */
    existingCard?: { channelId: string; messageId: string },
    waiting = false
  ): Promise<DispatchStatusPanel<MessageRef> | undefined> {
    if (!this.queueFenceCurrent(queueFence)) return undefined;
    const statusAttempt = this.store.turnAttempts.get(spec.id);
    const repoDisplay = this.repoDisplay(resolved.cwd);
    const destRecord = this.store.getByChannel(target.platform, target.id);
    const destDescribed = destRecord ? this.router.describeConfig(destRecord) : undefined;
    const modelContextFloor = resolved.profile
      ? this.modelCatalog.model(
          {
            agentId: destDescribed?.agent.value ?? resolved.profile.id,
            location: destDescribed?.location.value ?? "local",
          },
          resolved.model
        )?.context.effective ?? 0
      : 0;
    const visuals = this.plugins.statusCards.decorate({ state: waiting ? "Waiting" : "Working", agentId: resolved.profile?.id ?? destRecord?.agentId ?? "",
      provider: resolved.profile?.provider, profileBrand: resolved.profile?.brand, model: resolved.model,
      style: destDescribed ? statusCardStyleForRender(destDescribed) : "full", gifOn: destDescribed ? simpleCardGifForRender(destDescribed) : false });
    const dispatchGifUrl = visuals.thumbnail;
    const origin = await this.resolveDispatchOrigin(spec, target);
    const status = statusAttempt?.statusCardState?.status
      ? TurnStatus.restore(statusAttempt.statusCardState.status) : new TurnStatus({
      model: resolved.model,
      repoDisplay,
      ...(resolved.effort ? { effort: resolved.effort } : {}),
      titlePrefix: this.dispatchPanelTitle(spec.kind, !!spec.chainId),
      ...(origin ? { origin } : {}),
      style: visuals.style,
      brandIconURL: visuals.icon,
      authorName: resolved.profile?.displayName ?? resolved.profile?.id,
    });
    const admitted = !waiting && status.state === "Waiting";
    if (admitted) status.startedUtc = Date.now();
    status.setState(waiting ? "Waiting" : "Working");
    status.style = visuals.style ?? "full";
    status.brandIconURL = visuals.icon;
    status.setAction(waiting ? "Waiting for this thread's queued turn" : admitted ? "Started" : "Thinking…");
    // Seed context (live only). Invalidate on model mismatch, exactly like the
    // user-turn seed.
    if (!resolved.isolated && resolved.cachedUsage) {
      const u = resolved.cachedUsage;
      const identity = destRecord && this.contextBudgetIdentity(destRecord);
      if (identity && matchesContextBudget(u.budget, this.contextIdentityForModel(identity, resolved.model)) &&
          u.size > 0 && u.used >= 0) {
        status.contextUsedHighWater = Math.max(status.contextUsedHighWater, u.used);
        status.contextWindowSize ||= u.size;
        status.context = formatContextUsage(status.contextUsedHighWater, status.contextWindowSize);
      }
    }
    if (!status.contextWindowSize && modelContextFloor > 0) {
      status.contextWindowSize = modelContextFloor;
      if (status.contextUsedHighWater > 0) {
        status.context = formatContextUsage(status.contextUsedHighWater, modelContextFloor);
      }
    }
    const panel = new DispatchStatusPanel<MessageRef>(
      this.renderer,
      status,
      {
        // Ship the panel as a REAL embed card via sendPanel/editPanel — the
        // exact path handleIncomingMessageInner uses for a normal turn — so the
        // dispatched panel is visually identical and never touches plain message
        // content (embeds have no 2000-char limit, killing the 50035 error).
        // Fall back to sendMessage/editMessage(serializePanelText) ONLY when the
        // adapter lacks sendPanel/editPanel, mirroring the normal path.
        post: async (panel) => {
          if (!this.queueFenceCurrent(queueFence)) return undefined;
          try {
            if (existingCard) {
              const ref: MessageRef = {
                channel: { platform: target.platform, id: existingCard.channelId },
                id: existingCard.messageId,
              };
              try {
                if (this.adapter.editPanel) await this.adapter.editPanel(ref, panel);
                else await this.adapter.editMessage(ref, serializePanelText(panel));
                return ref;
              } catch (err) {
                this.logger.warn({ err, dispatch: spec.id }, "resumed status card unavailable; replacing it");
              }
            }
            const ref = this.adapter.sendPanel
              ? await this.adapter.sendPanel(target, panel, ...this.statelessCardDelivery(target, spec, "status-card"))
              : await this.adapter.sendMessage(target, serializePanelText(panel), ...this.statelessCardDelivery(target, spec, "status-card"));
            if (statusAttempt) this.store.turnAttempts.bindStatusCard(statusAttempt, {
              channelId: ref.channel.id, messageId: ref.id,
            }, existingCard);
            return ref;
          } catch (err) {
            this.logger.warn({ err, dispatch: spec.id }, "dispatch: status panel post failed");
            return undefined;
          }
        },
        edit: async (ref, panel) => {
          if (!this.queueFenceCurrent(queueFence)) return false;
          if (statusAttempt) {
            const latest = this.store.turnAttempts.get(statusAttempt.id);
            if (!latest || latest.generation !== statusAttempt.generation) return false;
          }
          try {
            if (this.adapter.editPanel) {
              await this.adapter.editPanel(ref, panel);
            } else {
              await this.adapter.editMessage(ref, serializePanelText(panel));
            }
            return true;
          } catch (err) {
            this.logger.warn({ err, dispatch: spec.id }, "dispatch: status panel edit failed");
            return false;
          }
        },
      },
      {
        debounceMs: STATUS_EDIT_DEBOUNCE_MS,
        observe: status => {
          if (statusAttempt && !terminalCardState(status.state)) this.store.turnAttempts.saveStatusCardState(statusAttempt, status.snapshot());
        },
        onEdited: snapshot => {
          if (statusAttempt && terminalCardState(snapshot.input.state)) this.store.turnAttempts.saveStatusCardState(statusAttempt, snapshot);
        },
        onError: err => this.logger.warn({ err, dispatch: spec.id }, "dispatch: status panel edit failed"),
      }
    );
    await panel.start();
    if (!panel.isLive) return undefined;
    if (waiting) {
      panel.stop();
      return panel;
    }
    const savedGifId = statusAttempt?.statusCardState?.gifMessageId;
    if (dispatchGifUrl || savedGifId) {
      const gifRef = savedGifId ? { channel: target, id: savedGifId } : await postSimpleCardGifMessage({
        url: dispatchGifUrl!,
        sendPanel: this.adapter.sendPanel
          ? (p) => this.adapter.sendPanel!(target, p)
          : undefined,
        sendMessage: (text) => this.adapter.sendMessage(target, text),
      });
      if (gifRef) {
        const attempt = statusAttempt;
        if (attempt) {
          if (!attempt.statusCard && panel.reference) this.store.turnAttempts.bindStatusCard(attempt, {
            channelId: panel.reference.channel.id, messageId: panel.reference.id });
          this.store.turnAttempts.saveStatusCardState(attempt, status.snapshot(), gifRef.id);
        }
        const innerFinalize = panel.finalize.bind(panel);
        panel.finalize = async (state, action) => {
          try {
            await innerFinalize(state, action);
          } finally {
            if (isSimpleCardGifTerminal(state)) {
              await deleteSimpleCardGifMessage({
                ref: gifRef,
                deleteMessage: this.adapter.deleteMessage
                  ? (ref) => this.adapter.deleteMessage!(ref)
                  : undefined,
              });
            }
          }
        };
      }
    }
    if (statusAttempt) {
      this.attemptStatusPanels.set(statusAttempt.id, panel);
      const stop = panel.stop.bind(panel);
      panel.stop = () => {
        stop();
        if (this.attemptStatusPanels.get(statusAttempt.id) === panel) this.attemptStatusPanels.delete(statusAttempt.id);
      };
    }
    return panel;
  }

  /** Finalize a "messages"-style streamed dispatch. The OUTPUT already streamed
   *  as fresh REAL messages via the {@link StreamingMessageRenderer} (the same
   *  flush pipeline a normal user turn uses — incremental messages at clean
   *  paragraph/fence boundaries, linebreaks + code fences intact), so here we only
   *  drain the tail, surface a visible error / empty-output line, and flip the ▶
   *  start indicator (when present — i.e. the status panel is off) to its terminal
   *  ✅/❌ glyph in place. Display-only: the report-back / done-file capture is the
   *  untouched `result.text`, delivered separately. */
  private async finalizeMessagesStream(
    target: ChannelRef,
    spec: DispatchSpec,
    renderer: StreamingMessageRenderer,
    result: InjectTurnResult,
    panelRef: MessageRef | undefined,
    header: string,
    showHeader: boolean
  ): Promise<void> {
    // Drain every remaining buffered message (and any unclosed trailing fence).
    await renderer.finalize();
    const requestedAudio = !result.error && !result.cancelled && this.preparedReplyAudio(spec.id);
    if (requestedAudio) {
      const recorded = this.store.turnAttempts.get(spec.id)?.deliveryPayload;
      await this.sendTerminalAttemptDelivery(spec.id, target, recorded ?? { kind: "message", text: "" });
    }
    // The streamed body may be partial or empty, so surface the outcome as its
    // own visible plain line — same UX the quiet postDispatchOutput path gives.
    if (result.error) {
      try {
        await this.adapter.sendMessage(target, `❌ ${result.error.slice(0, 1500)}`);
      } catch (err) {
        this.logger.warn({ err, dispatch: spec.id }, "dispatch: stream error line failed");
      }
    } else if (renderer.sentCount === 0 && !requestedAudio) {
      try {
        await this.adapter.sendMessage(target, "✅ Done — no output.");
      } catch (err) {
        this.logger.warn({ err, dispatch: spec.id }, "dispatch: stream no-output line failed");
      }
    }
    // Flip the ▶ start indicator to its terminal glyph in place. Only present
    // when the status panel is off; otherwise the panel carries the ✅/❌ state.
    if (panelRef && showHeader) {
      const doneHeader = header.replace(/^▶/, result.error ? "❌" : "✅");
      try {
        await this.adapter.editMessage(panelRef, `_${doneHeader}_`);
      } catch (err) {
        this.logger.warn({ err, dispatch: spec.id }, "dispatch: stream indicator finalize failed");
      }
    }
  }

  private async runDispatchSettlementStep<T>(
    dispatchId: string,
    step: string,
    run: () => Promise<T>,
    successOutcome: string | ((value: T) => string) = "completed"
  ): Promise<T> {
    const startedAt = Date.now();
    const slow = setTimeout(() => {
      this.logger.warn(
        { dispatch: dispatchId, step, durationMs: Date.now() - startedAt,
          outcome: "pending", timeoutMs: DISPATCH_SETTLEMENT_WARN_MS },
        "dispatch: settlement step still pending"
      );
    }, DISPATCH_SETTLEMENT_WARN_MS);
    slow.unref?.();
    try {
      const value = await run();
      this.logger.info(
        { dispatch: dispatchId, step, durationMs: Date.now() - startedAt,
          outcome: typeof successOutcome === "function" ? successOutcome(value) : successOutcome },
        "dispatch: settlement step"
      );
      return value;
    } catch (err) {
      this.logger.warn(
        { err, dispatch: dispatchId, step, durationMs: Date.now() - startedAt, outcome: "failed" },
        "dispatch: settlement step"
      );
      throw err;
    } finally {
      clearTimeout(slow);
    }
  }

  private async awaitBoundedDispatchSettlement(
    dispatchId: string,
    step: string,
    settlement: Promise<void>
  ): Promise<{ outcome: "completed" | "failed" | "timed_out"; durationMs: number; timeoutMs: number }> {
    const startedAt = Date.now();
    const guarded = settlement.then(
      () => ({ outcome: "completed" as const }),
      (err) => ({ outcome: "failed" as const, err })
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<{ outcome: "timed_out" }>((resolve) => {
      timer = setTimeout(() => resolve({ outcome: "timed_out" }), DISPATCH_SETTLEMENT_WARN_MS);
      timer.unref?.();
    });
    const result = await Promise.race([guarded, timedOut]);
    if (timer) clearTimeout(timer);
    const record = {
      dispatch: dispatchId,
      step,
      durationMs: Date.now() - startedAt,
      outcome: result.outcome,
      ...(result.outcome === "timed_out" ? { timeoutMs: DISPATCH_SETTLEMENT_WARN_MS } : {}),
    };
    if (result.outcome === "timed_out") {
      this.logger.warn(record, "dispatch: settlement step exceeded bound");
      void guarded.then((late) => {
        this.logger[late.outcome === "failed" ? "warn" : "info"](
          { dispatch: dispatchId, step, durationMs: Date.now() - startedAt,
            outcome: `${late.outcome}_late`, ...(late.outcome === "failed" ? { err: late.err } : {}) },
          "dispatch: settlement step"
        );
      });
    } else {
      this.logger[result.outcome === "failed" ? "warn" : "info"](
        { ...record, ...(result.outcome === "failed" ? { err: result.err } : {}) },
        "dispatch: settlement step"
      );
    }
    return { outcome: result.outcome, durationMs: record.durationMs, timeoutMs: DISPATCH_SETTLEMENT_WARN_MS };
  }

  /** Build the streaming/indicator panel for a dispatch. `done: false` renders
   *  the live view (header + streamed tail + cursor); `done: true` renders the
   *  terminal state (✅/❌ header + final body, or an overflow note when the full
   *  text was spilled to a file). This one panel is posted once and edited in
   *  place — the start indicator, the live stream, and the done card are all the
   *  same message. */
  private dispatchStreamPanel(opts: {
    header: string;
    text: string;
    done: boolean;
    elapsedMs: number;
    error?: string;
    fullAttached?: boolean;
    /** Stateless handoff card: 750-char rolling complete-line window. */
    rollingMaxChars?: number;
  }): StructuredPanel {
    const { header, text, done, elapsedMs, error, fullAttached, rollingMaxChars } = opts;
    const elapsedSec = Math.max(0, Math.round(elapsedMs / 1000));
    const title = !done
      ? header
      : error
        ? header.replace(/^▶/, "❌")
        : header.replace(/^▶/, "✅");
    const trimmed = text.trim();
    const footer = done ? `⏱ ${elapsedSec}s` : `⏱ ${elapsedSec}s · streaming…`;
    const color = error ? DISPATCH_ERROR_COLOR : DISPATCH_COLOR;
    const titleClamped = title.slice(0, 250);

    if (rollingMaxChars != null) {
      const windowed = rollingLineWindow(trimmed, rollingMaxChars);
      if (!done) {
        return {
          color,
          title: titleClamped,
          description: windowed ? windowed : "_starting…_",
          fields: [],
          footer,
        };
      }
      const fields: StructuredPanel["fields"] = [];
      if (error) {
        fields.push({ name: "Error", value: error.trim() || "failed" });
      }
      fields.push({
        name: "Result",
        value: windowed ? windowed : "_(no output)_",
      });
      return {
        color,
        title: titleClamped,
        fields,
        footer,
      };
    }

    let description: string;
    if (!done) {
      description = trimmed ? `${this.tailForPanel(trimmed)}…` : "_starting…_";
    } else if (error) {
      const partial = trimmed ? `\n\n${this.tailForPanel(trimmed)}` : "";
      description = `❌ ${error.slice(0, 800)}${partial}`;
    } else if (!trimmed) {
      description = "✅ Done — no output.";
    } else if (fullAttached) {
      description =
        `${this.tailForPanel(trimmed)}\n\n` +
        `_✅ Done — full output attached below (${trimmed.length} chars)._`;
    } else {
      description = trimmed;
    }
    return {
      color,
      title: titleClamped,
      description: description.slice(0, 4096),
      fields: [],
      footer,
    };
  }

  /** Finalize a streamed dispatch panel IN PLACE: spill the full body to a file
   *  when it overflows the embed (once — no duplicate card), record the terminal
   *  error/attachment state, then issue the last serialized edit that flips the
   *  panel to its done card. Never re-posts the whole body — that is what makes
   *  streaming replace, not duplicate, `postDispatchOutput`. */
  private async finalizeDispatchStream(
    target: ChannelRef,
    spec: DispatchSpec,
    streamPanel: StreamingPanel,
    streamState: {
      error?: string;
      attached: boolean;
      fullText?: string;
      overflow?: boolean;
      rollingMaxChars?: number;
    },
    result: InjectTurnResult
  ): Promise<void> {
    const body = (result.text ?? "").trim();
    if (result.error) streamState.error = result.error;
    streamState.fullText = body;
    const label = spec.correlationId ? `${spec.id} · ${spec.correlationId}` : spec.id;

    // Legacy env-card path: spill an overflowing body to a file once (no
    // duplicate card), then flip the embed panel to its done state in place.
    // The stateless 750-char rolling window never uses this 3800 spill — the
    // Result section is the window, and the full text lives on the done-file.
    if (streamState.rollingMaxChars == null && body.length > DISPATCH_STREAM_DESC_MAX) {
      try {
        await this.sendResultFile(target, label, body, "dispatch");
        streamState.attached = true;
      } catch (err) {
        this.logger.warn({ err, dispatch: spec.id }, "dispatch: stream overflow file send failed");
      }
    }
    await streamPanel.finalize();
  }

  /** Quiet or fallback publish of the stateless-handoff Done card. */
  private async publishStatelessHandoffCard(
    target: ChannelRef,
    spec: DispatchSpec,
    panelRef: MessageRef | undefined,
    header: string,
    startedAt: number,
    result: InjectTurnResult
  ): Promise<MessageRef | undefined> {
    let text = "";
    await this.renderCapturedAgentText(target, result.text ?? "", async (prose) => { text += prose; }, spec);
    const panel = this.dispatchStreamPanel({
      header,
      text,
      done: true,
      elapsedMs: Date.now() - startedAt,
      ...(result.error ? { error: result.error } : {}),
      rollingMaxChars: DISPATCH_CARD_WINDOW_CHARS,
    });
    try {
      if (panelRef) {
        if (this.adapter.editPanel) await this.adapter.editPanel(panelRef, panel);
        else await this.adapter.editMessage(panelRef, serializePanelText(panel));
        return panelRef;
      }
      return this.adapter.sendPanel
        ? await this.adapter.sendPanel(target, panel, ...this.statelessCardDelivery(target, spec, "worker-card"))
        : await this.adapter.sendMessage(target, serializePanelText(panel), ...this.statelessCardDelivery(target, spec, "worker-card"));
    } catch (err) {
      this.logger.warn({ err, dispatch: spec.id }, "dispatch: stateless card publish failed");
    }
  }

  /**
   * Isolated-schedule execution identity (#208).
   *
   * Agent / model / effort / cwd come from one `describeConfig` snapshot —
   * the same effective-config resolver live turns and `planRuntimeSpawn` use.
   * Per-schedule `model` / `cwd` overrides apply only after that snapshot.
   * There is no schedule-level agent override. Unknown or unregistered
   * effective agents fail closed; callers must not fall back to
   * `record.agentId`, raw `cfg.model`, or raw `record.repoPath`.
   *
   * Cwd is `described.cwd.value` (plus an explicit schedule override). This
   * method does not fork a second cwd precedence table. describeConfig is
   * the cwd owner (#207): a REPOS_ROOT creation default is not a session
   * overlay, so a thread-preset repo is what isolated fire inherits.
   */
  private resolveIsolatedScheduleIdentity(
    record: SessionRecord,
    overrides?: { model?: string | null; cwd?: string | null }
  ):
    | {
        ok: true;
        agentId: string;
        profile: AgentAdapter;
        location: string;
        model: string;
        effort: string | null;
        cwd: string;
      }
    | { ok: false; agentId: string; error: string } {
    const described = this.router.describeConfig(record);
    const agentId = described.agent.value;
    // #308: protects scheduled fires before their isolated job is announced;
    // deleting it lets a scheduled prompt bypass the shared agent resolver.
    let profile: AgentAdapter | undefined;
    try {
      profile = this.router.resolveProfileForChannel(
        agentId,
        record.parentRef ?? record.channelRef,
        described.location.value
      );
    } catch (err) {
      return { ok: false, agentId, error: err instanceof Error ? err.message : String(err) };
    }
    if (!profile) {
      return {
        ok: false,
        agentId,
        error: this.router.unregisteredAgentSessionMessage(agentId, `unknown agent ${agentId}`),
      };
    }
    const overrideModel = overrides?.model?.trim() ? overrides.model.trim() : null;
    const overrideCwd = overrides?.cwd?.trim() ? overrides.cwd.trim() : null;
    return {
      ok: true,
      agentId,
      profile,
      location: described.location.value,
      model: overrideModel ?? described.model.value,
      effort: described.effort.value,
      cwd: overrideCwd ?? described.cwd.value,
    };
  }

  private isolatedScheduleIdentityFields(identity: {
    agentId: string;
    location: string;
    model: string;
    cwd: string;
  }): StructuredPanel["fields"] {
    return [
      { name: "Agent", value: `\`${identity.agentId}\``, inline: true },
      { name: "Host", value: `\`${identity.location}\``, inline: true },
      { name: "Model", value: `\`${identity.model}\``, inline: true },
      { name: "Working dir", value: `\`${identity.cwd}\``, inline: true },
    ];
  }

  /** Manager `onFire` handler: run a scheduled prompt as an **isolated job** (own
   *  throwaway session, binding thread's *effective* agent/model/cwd, then any
   *  per-schedule model/cwd overrides) and post the output to the thread as
   *  blue cards. Owns last_run/last_status only — the manager owns next_run.
   *  Read-only w.r.t. the thread's live session. */
  async runScheduledPrompt(id: string, key = scheduledOccurrenceKey(id), manualResume = false,
    queueFence?: ChannelQueueFence, onReserved?: () => void): Promise<void> {
    const row = this.store.scheduledOccurrences.get(key.id)?.row ?? this.store.getScheduled(id);
    if (!row) return;
    // Direct/manual recovery callers have the same durable admission boundary
    // as the manager, including failure while registering local activity.
    if (!this.store.scheduledOccurrences.reserve(key, row)) {
      this.patchScheduledStatus(id, "skipped: still running"); return;
    }
    onReserved?.();
    // Register before the first asynchronous precondition check. Live mode is
    // also counted by queueOnChannel once admitted there, but this outer token
    // covers the otherwise invisible interval before queue registration.
    const endTurn = this.beginTurn();
    let endActivity = () => {};
    try {
      endActivity = (this.scheduledActivity ??= new ScheduledActivityRegistry()).begin({
        occurrenceId: key.id, scheduleId: row.id, name: row.name, platform: row.platform,
        channelRef: row.channelRef, parentRef: row.parentRef, mode: row.sessionMode,
      });
      await this.runDurableScheduledPrompt(row, key, manualResume, queueFence);
    } finally {
      try { endActivity(); } finally { endTurn(); }
    }
  }

  scheduleExecution(row: ScheduledPrompt): ScheduledExecutionIdentity {
    const record = this.router.ensureSessionRecord({ platform: row.platform, channelRef: row.channelRef,
      ...(row.parentRef ? { parentRef: row.parentRef } : {}), cwd: this.config.REPOS_ROOT });
    const d = this.router.describeConfig(record);
    const p = this.router.getProfile(d.agent.value, d.location.value);
    const { lastContextUsage: _usage, ...config } = this.store.readConfig(record);
    const model = row.sessionMode === "live" ? d.model.value : row.model?.trim() || d.model.value;
    const cwd = row.sessionMode === "live" ? d.cwd.value : row.cwd?.trim() || d.cwd.value;
    const fingerprint = executionIdentity({ agent: d.agent.value,
      location: d.location.value, model, effort: d.effort.value, cwd, config });
    return { agentId: d.agent.value, location: d.location.value, model, effort: d.effort.value, cwd, fingerprint };
  }

  /** Advance the cadence after a known agent exit without replaying its prompt. */
  reconcileScheduledOverlap(pending: ScheduledOccurrence, next: ScheduledOccurrenceKey, row: ScheduledPrompt): boolean {
    if (!pending.scheduledFor || !next.scheduledFor || pending.scheduledFor >= next.scheduledFor) return false;
    const attempt = this.store.turnAttempts.get(pending.id);
    if (attempt?.source !== "schedule" || attempt.state !== "suspended"
      || this.scheduledActivity?.snapshot().some(work => work.occurrenceId === attempt.id)) return false;
    if (attempt.stalledReason?.startsWith(REAUTH_COMPLETED_PREFIX) || isAwaitingReauth(attempt.stalledReason)
      || isBridgeWaitTimeout(attempt.stalledReason)) return false;
    const submission = attempt.submissions?.at(-1);
    if (row.sessionMode === "isolated" && pending.row.sessionMode === "isolated"
      && !attempt.remoteRecovery && !attempt.runtimeOwner
      && submission?.outcome === "failed" && submission.finishedUtc
      && submission.failure?.kind === "agent_exit" && submission.generation < attempt.generation) {
      const reason = "The agent exited and the recorded continuation stopped. The original prompt was not replayed.";
      if (!this.store.turnAttempts.cancel(attempt.id, reason, true, attempt)) return false;
      this.logger.warn({ scheduleId: row.id, occurrenceId: attempt.id, generation: attempt.generation, next: next.id },
        "scheduled: released an isolated occurrence after agent exit");
      this.sendScheduledOverlapNotice(pending.row, attempt.id,
        `An earlier run of **${row.name}** ended after its agent exited. Its submission receipt was retained. The next scheduled run can proceed.`);
      return true;
    }
    if (!attempt.stallNoticeUtc) {
      this.store.turnAttempts.markStalled(attempt.id, attempt.stalledReason ?? "An earlier occurrence is suspended");
      this.sendScheduledOverlapNotice(pending.row, attempt.id,
        `**${row.name}** missed its scheduled run because an earlier occurrence is still suspended.`, true);
    }
    return false;
  }

  private sendScheduledOverlapNotice(row: ScheduledPrompt, occurrenceId: string, message: string, blocked = false): void {
    void this.adapter.sendMessage({ platform: row.platform, id: row.channelRef,
      ...(row.parentRef ? { parentId: row.parentRef } : {}) }, `${message} Occurrence: \`${occurrenceId}\`.`,
      { nonce: deliveryNonce(`${occurrenceId}-overlap-${blocked ? "blocked" : "released"}`), enforceNonce: true })
      .then(() => { if (blocked) this.store.turnAttempts.markStallNoticeDelivered(occurrenceId); })
      .catch(err => this.logger.warn({ err, scheduleId: row.id, occurrenceId }, "scheduled overlap notice failed"));
  }

  private async runDurableScheduledPrompt(row: ScheduledPrompt, key: ScheduledOccurrenceKey, manualResume = false,
    queueFence?: ChannelQueueFence): Promise<void> {
    const saved = this.store.scheduledOccurrences.get(key.id);
    let prior = this.store.turnAttempts.get(key.id);
    if (saved && prior?.state === "completed") { await this.deliverScheduledCompletion(saved, prior); return; }
    if (saved?.settled) return;
    if (saved && prior?.state === "cancelled") { await this.settleScheduleCancellation(saved); return; }
    if (prior?.state === "suspended" && isAwaitingReauth(prior.stalledReason)) {
      if (!key.reauthTick || continueFailedOnSignIn(prior)
        || !acceptReauthWait(this.store.turnAttempts, prior.id, new Date(), "schedule-tick")) {
        this.patchScheduledStatus(row.id, reauthWaitingStatus(prior, row.timezone));
        return;
      }
      this.logger.info({ scheduleId: row.id, occurrenceId: prior.id, scheduledFor: key.reauthTick },
        "scheduled tick authorized one parked sign-in retry");
      prior = this.store.turnAttempts.get(key.id);
    }
    const reauthAccepted = prior?.stalledReason?.startsWith(REAUTH_COMPLETED_PREFIX) === true;
    if (saved && prior?.state === "suspended" && prior.remoteRecovery) {
      await this.adoptRemoteRecovery(prior);
      return;
    }
    const occurrence = this.store.scheduledOccurrences.prepare(key, row, row => this.scheduleExecution(row));
    if (!occurrence) { this.patchScheduledStatus(row.id, "skipped: still running"); return; }
    if (occurrence.settled) return;
    if (prior?.state === "completed") { await this.deliverScheduledCompletion(occurrence, prior); return; }
    if (prior?.state === "cancelled") { await this.settleScheduleCancellation(occurrence); return; }
    const executionRow = manualResume ? { ...occurrence.row, model: null, cwd: null } : occurrence.row;
    const execution = this.scheduleExecution(executionRow);
    const drift = compareExecutionIdentity(prior?.identity ?? occurrence.execution.fingerprint, execution.fingerprint, prior ? {
      promptStarted: prior.promptStarted,
      acpSessionId: prior.acpSessionId,
    } : undefined);
    if (!manualResume && !drift.match) {
      if (prior) this.store.turnAttempts.markStalled(prior.id, drift.reason);
      this.patchScheduledStatus(row.id, `retained: ${drift.reason}`);
      const parked = prior ? this.store.turnAttempts.get(prior.id) : null;
      if (parked) await this.notifyParkedTurn(parked);
      return;
    }
    if (this.restartCutoff) return;
    // `startPrompt` requires a recorded ACP id, so the feature flag is the only
    // pre-runtime gate. session/load capability is verified by the same strict
    // reattachment path used for human turns (#302).
    if (prior?.promptStarted && !manualResume && !reauthAccepted
      && !this.config.SEAM_TURN_RESUME_ENABLED) return;
    try {
      this.store.turnAttempts.registerOwner(this.attemptBoot);
      const attempt = this.store.turnAttempts.claim({ id: key.id, target: row.channelRef,
        prompt: row.promptText, session: row.sessionMode, kind: "scheduled", createdUtc: new Date().toISOString(),
        agentId: execution.agentId, location: execution.location, model: execution.model,
        cwd: execution.cwd, ...(execution.effort ? { effort: execution.effort } : {}),
      }, execution.fingerprint, this.attemptBoot, "schedule", manualResume);
      if (attempt.resumeLookupFailure?.waiting) this.indexResumeLookupFailure(attempt);
      try {
        const execute = () => this.runScheduledPromptInner(executionRow, {
          occurrence: { ...occurrence, row: executionRow, execution },
          attempt,
          operatorResume: manualResume,
          queueFence,
          // claim() rewrites updatedUtc and clears the stall reason. The
          // situation has to be read from the pre-claim row.
          ...(prior?.promptStarted ? { stopped: prior } : {}),
        });
        // Scheduled recovery is a separate boot producer from DispatchWatcher;
        // use the same start gate so it cannot recreate the boot-time stampede.
        await (prior?.promptStarted && !manualResume ? this.resumeScheduler.run(execute) : execute());
      } catch (err) {
        if (err instanceof ReauthParked) {
          const current = this.store.turnAttempts.get(attempt.id);
          if (current) {
            const parked = parkReauthAttempt(this.store.turnAttempts, attempt.id, err.park, prior?.promptStarted === true);
            if (parked) {
              await this.postReauthCard(row.channelRef, attempt.id, err.park, err.message);
              this.patchScheduledStatus(row.id, reauthWaitingStatus(this.store.turnAttempts.get(attempt.id)!, row.timezone));
              return;
            }
          }
        }
        if (err instanceof DispatchSuspendedError) {
          // #333: this used to branch on whether a reason happened to be
          // present, which quarantined exactly the five sites that had one and
          // silently suspended the other sixty. Every refusal carries a reason
          // now, so presence says nothing — the CLASS decides. A shutdown or a
          // superseded occurrence is somebody else's work and must stay
          // suspended without a quarantine record.
          if (err.suspension === "defect") {
            this.store.turnAttempts.markStalled(attempt.id, err.reason);
            this.patchScheduledStatus(row.id, `retained: ${err.reason}`);
            const parked = this.store.turnAttempts.get(attempt.id);
            if (parked) await this.notifyParkedTurn(parked);
          } else {
            this.store.turnAttempts.suspend(attempt.id, attempt.ownerBoot, attempt.generation);
            this.logger.debug({ id: attempt.id, suspension: err.suspension, reason: err.reason },
              "scheduled: occurrence handed off without operator action");
          }
          return;
        }
        if (!this.store.turnAttempts.isCurrent(attempt) || this.restartCutoff) return;
        if (this.store.turnAttempts.get(attempt.id)?.state !== "completed") {
          this.store.turnAttempts.complete(attempt, { id: attempt.id, target: row.channelRef,
            status: "failed", error: "scheduled execution failed", finishedUtc: new Date().toISOString() });
        }
        throw err;
      } finally {
        const terminal = this.store.turnAttempts.get(attempt.id);
        if (terminal?.generation === attempt.generation && terminal.ownerBoot === attempt.ownerBoot) {
          if (terminal.state === "cancelled") {
            const occurrence = this.store.scheduledOccurrences.get(attempt.id);
            if (occurrence && !occurrence.settled) await this.settleScheduleCancellation(occurrence);
          } else if (terminal.state === "completed") this.store.scheduledOccurrences.settle(attempt.id);
        }
      }
    } catch (err) {
      if (!(err instanceof DispatchSuspendedError)) throw err;
    }
  }

  private async settleScheduleCancellation(occurrence: ScheduledOccurrence): Promise<void> {
    if (occurrence.row.sessionMode === "live") await finishLiveTurn(this.config.DATA_DIR, {
      id: occurrence.id, status: "cancelled", channelRef: occurrence.row.channelRef,
      finishedUtc: new Date().toISOString(), reason: "durable cancellation" });
    this.store.scheduledOccurrences.settle(occurrence.id);
  }

  /** Delivery-only recovery. Disable/delete stops future ticks, not an already
   * admitted occurrence or its captured output. Never rerun a provider here. */
  private async deliverScheduledCompletion(occurrence: ScheduledOccurrence, attempt: TurnAttempt): Promise<void> {
    this.scheduledActivity?.phase(occurrence.id, "output");
    if (!attempt.outcome) return;
    if (!occurrence.execution) return; // unknown identity is not permission to reconstruct it
    if (!attempt.deliveryDone) {
      const row = occurrence.row;
      const target: ChannelRef = { platform: row.platform,
        id: row.sessionMode === "live" ? row.channelRef : row.targetChannel || row.channelRef };
      if (await this.checkResumePreconditions(target) !== "ok") return;
      const settleDelivery = async (
        resolution: "delivered" | "abandoned" | "uncertain",
        reason?: string
      ): Promise<void> => {
        this.patchScheduledStatus(
          row.id,
          resolution === "delivered"
            ? this.scheduledOutcomeStatus(attempt.outcome)
            : `${resolution === "uncertain" ? "retained" : "abandoned"}: ${reason ?? "delivery unresolved"}`
        );
        this.store.scheduledOccurrences.settle(occurrence.id);
        if (row.sessionMode === "live") {
          await finishLiveTurn(this.config.DATA_DIR, {
            id: occurrence.id,
            status: resolution === "delivered"
              ? "completed"
              : resolution === "uncertain" ? "failed" : "abandoned",
            channelRef: row.channelRef,
            finishedUtc: new Date().toISOString(),
            ...(reason ? { reason } : {}),
          });
        }
      };
      if (attempt.deliveryAbandonedReason) {
        await settleDelivery("abandoned", attempt.deliveryAbandonedReason);
        return;
      }
      if (attempt.deliveryUncertainReason) {
        await settleDelivery("uncertain", attempt.deliveryUncertainReason);
        return;
      }
      if (attempt.deliveryNonce) {
        const resolution = await this.recoverRecordedDelivery(attempt, target);
        if (resolution === "deferred") return;
        const recovered = this.store.turnAttempts.get(attempt.id);
        await settleDelivery(
          resolution,
          recovered?.deliveryAbandonedReason ?? recovered?.deliveryUncertainReason ?? undefined
        );
        return;
      }
      // Protects live scheduled streams whose final nonce was never planned;
      // deleting it can replay a full answer after some chunks were visible.
      if (row.sessionMode === "live") {
        this.store.turnAttempts.abandonDelivery(
          attempt.id,
          "completed live schedule has no terminal nonce receipt; partial delivery cannot be excluded"
        );
        await settleDelivery(
          "abandoned",
          "completed live schedule has no terminal nonce receipt; partial delivery cannot be excluded"
        );
        return;
      }
      // Protects old send-without-receipt attempts from unsafe replay; deleting
      // this check can duplicate a pre-upgrade scheduled result.
      if (!attempt.deliveryProtocol) {
        this.store.turnAttempts.abandonDelivery(
          attempt.id,
          "completed scheduled output predates nonce-backed delivery receipts"
        );
        await settleDelivery(
          "abandoned",
          "completed scheduled output predates nonce-backed delivery receipts"
        );
        return;
      }
      const result = attempt.outcome;
      if (result.status === "failed") {
        await this.sendResultCard(
          target,
          `⏰ ${row.name} — failed`,
          result.error ?? "Scheduled execution failed.",
          0xe74c3c,
          row.sessionMode === "isolated" ? this.isolatedScheduleIdentityFields(occurrence.execution) : [],
          attempt.id
        );
      } else await this.postScheduledVisibleResult(target, row.id, row.name, result.output ?? "", row.outputType,
        row.sessionMode === "isolated" ? this.isolatedScheduleIdentityFields(occurrence.execution) : [], occurrence.id,
        row.sessionMode === "isolated" ? occurrence.execution : undefined);
      this.store.turnAttempts.markDeliveryDone(attempt.id);
      this.patchScheduledStatus(row.id, this.scheduledOutcomeStatus(result));
    }
    this.store.scheduledOccurrences.settle(occurrence.id);
    if (occurrence.row.sessionMode === "live") await finishLiveTurn(this.config.DATA_DIR, {
      id: occurrence.id, status: "completed", channelRef: occurrence.row.channelRef, finishedUtc: new Date().toISOString() });
  }

  private async runScheduledPromptInner(row: ScheduledPrompt, owned?: {
    occurrence: PreparedScheduledOccurrence;
    attempt: TurnAttempt;
    stopped?: RecoveryAttemptSource;
    operatorResume?: boolean;
    queueFence?: ChannelQueueFence;
  }): Promise<void> {
    const assertOwned = (): void => {
      if (!owned) return;
      if (this.restartCutoff) {
        throw DispatchSuspendedError.shutdown(owned.attempt.id,
          "restart cutoff reached before the scheduled turn finished");
      }
      if (!this.store.turnAttempts.isCurrent(owned.attempt)) {
        throw DispatchSuspendedError.superseded(owned.attempt.id,
          "a newer attempt generation owns this scheduled occurrence");
      }
      const drift = compareExecutionIdentity(owned.occurrence.execution.fingerprint,
        this.scheduleExecution(row).fingerprint, {
          promptStarted: owned.attempt.promptStarted,
          acpSessionId: owned.attempt.acpSessionId,
        });
      if (!owned.operatorResume && !drift.match) throw DispatchSuspendedError.defect(owned.attempt.id, drift.reason);
    };
    assertOwned();
    const id = row.id;
    const bindingThread: ChannelRef = {
      platform: row.platform,
      id: row.channelRef,
      ...(row.parentRef ? { parentId: row.parentRef } : {}),
    };
    // Output goes to the configured target channel, or the schedule's own thread.
    const target: ChannelRef = row.sessionMode !== "live" && row.targetChannel
      ? { platform: row.platform, id: row.targetChannel }
      : bindingThread;
    const skip = (cause: string): void => {
      if (!owned) return;
      const a = owned.attempt;
      if (a.promptStarted) {
        throw DispatchSuspendedError.defect(a.id, cause);
      }
      if (!this.store.turnAttempts.complete(a, { id: a.id, target: row.channelRef,
        status: "completed", output: "", finishedUtc: new Date().toISOString() })) {
        throw DispatchSuspendedError.superseded(a.id,
          "another attempt generation already recorded this occurrence's outcome");
      }
      this.store.turnAttempts.markDeliveryDone(a.id);
    };

    const lookupExpired = (): boolean => {
      assertOwned();
      const failure = owned?.attempt.resumeLookupFailure;
      if (!owned?.operatorResume && failure?.waiting
        && (this.config.SEAM_TURN_RESUME_ENABLED !== true
          || Date.now() >= Date.parse(failure.firstFailedUtc) + 15 * 60_000)) {
        this.store.turnAttempts.markStalled(owned!.attempt.id, failure.cause);
        return true;
      }
      return false;
    };
    // 1. Can we post to the output target? run / skip-locked / drop-deleted.
    if (typeof this.adapter.getThreadLiveState === "function") {
      if (lookupExpired()) return;
      let state: { locked: boolean; archived: boolean } | undefined;
      try {
        state = await this.adapter.getThreadLiveState(target);
      } catch (err) {
        if (lookupExpired()) return;
        if (owned?.attempt.promptStarted && !owned.operatorResume) {
          const cause = this.resumeLookupFailure(err);
          this.store.turnAttempts.markStalled(owned.attempt.id, cause);
          const parked = this.store.turnAttempts.get(owned.attempt.id)!;
          this.recordAutomaticResumeLookupFailure(parked, err);
          this.patchScheduledStatus(id, `retained: ${cause}`);
          await this.notifyParkedTurn(parked);
          return;
        }
        this.logger.warn({ id, err }, "scheduled: target state check failed (transient); skipping");
        this.patchScheduledStatus(id, "skipped: target unreachable");
        skip(err instanceof Error ? err.message : String(err));
        return;
      }
      if (lookupExpired()) return;
      if (owned?.attempt.resumeLookupFailure?.waiting) {
        this.store.turnAttempts.resolveResumeLookupFailure(owned.attempt);
        this.resumeLookupRetries?.delete(owned.attempt.id);
      }
      if (state === undefined) {
        if (target.id === row.channelRef) {
          // The schedule's own (binding) thread is gone — drop the schedule.
          this.logger.info({ id, channel: row.channelRef }, "scheduled: thread deleted; dropping schedule");
          this.store.deleteScheduled(id);
          this.scheduledManager?.disarm(id);
        } else {
          this.patchScheduledStatus(id, "skipped: target deleted");
        }
        skip(`target thread ${target.id} was deleted`);
        return;
      }
      if (state.locked) {
        this.patchScheduledStatus(id, "skipped: target locked");
        skip(`target thread ${target.id} is locked`);
        return;
      }
    }

    assertOwned();
    // 1b. Live mode (M3): run as a real turn *inside* the bound thread. Synthesize
    //     an IncomingMessage and drive it through the same FIFO + turn pipeline a
    //     user message uses, so it streams identically — status panel, live text,
    //     FenceStream, auto-compaction, permission prompts — for free (D-below).
    //     No announce card (D6), no model/cwd/target/output knobs (D1): the
    //     thread's persistent runtime governs the turn. A scheduled fire carries
    //     no files (#158) — the prompt stands alone or points at a runbook.
    if (row.sessionMode === "live") {
      // Archived-but-unlocked threads: no announce card reopens it now (D6), but
      // the turn's own first message (the status panel) lands in the thread and
      // Discord auto-unarchives on a new message — so it reopens implicitly.
      const marker = `⏰ *Scheduled: ${row.name}*`;
      const synthetic: IncomingMessage = {
        channel: bindingThread,
        authorId: row.createdBy,
        authorIsBot: false,
        text: `${marker}\n\n${row.promptText}`,
      };
      let aborted = false;
      try {
        if (owned) this.scheduledActivity?.phase(owned.attempt.id, "queued");
        // D2: queue behind user turns / other schedules on this channel; never
        // pre-empt. `queueOnChannel` (not `handleIncomingMessage`) — the latter
        // would bump the generation and abort whatever is running.
        const run = async (fence: ChannelQueueFence) => {
          if (owned) this.scheduledActivity?.phase(owned.attempt.id, "startup");
          // D4: a user message arriving mid-turn bumps this channel's generation
          // and force-aborts our turn. `handleIncomingMessageInner` swallows the
          // cancellation and returns void (D5), so detect the abort by comparing
          // the generation across the turn rather than from a return value.
          const genAtStart = this.channelGenerations.get(this.queueChannelRef(row.channelRef, row.platform)) ?? 0;
          if (owned) await this.handleIncomingMessageInner(synthetic, fence, owned.attempt, owned.operatorResume);
          else await this.handleIncomingMessageInner(synthetic, fence);
          aborted = (this.channelGenerations.get(this.queueChannelRef(row.channelRef, row.platform)) ?? 0) > genAtStart;
        };
        await (owned?.queueFence ? run(owned.queueFence) : this.queueOnChannel(this.queueChannelRef(row.channelRef, row.platform), run));
        // D4: record the abort; do NOT auto-retry (it would fight the user).
        // The inner path records the owned outcome before returning.
        if (owned) {
          // The inner finalizer can return after shutdown detached its runtime.
          if (this.restartCutoff) throw DispatchSuspendedError.shutdown(owned.attempt.id,
            "restart cutoff reached before the scheduled turn finished");
          const done = this.store.turnAttempts.get(owned.attempt.id)!;
          if (done.state === "active") {
            throw DispatchSuspendedError.superseded(done.id,
              "the scheduled occurrence is still active under another owner");
          }
          if (done.state === "suspended") {
            if (isAwaitingReauth(done.stalledReason)) {
              this.patchScheduledStatus(id, reauthWaitingStatus(done, row.timezone));
              return;
            }
            throw DispatchSuspendedError.defect(done.id,
              "the scheduled turn returned without settling its attempt");
          }
          this.patchScheduledStatus(id, done.state === "cancelled" ? "aborted: user turn"
            : this.scheduledOutcomeStatus(done.outcome, "live turn failed"));
        } else this.patchScheduledStatus(id, aborted ? "aborted: user turn" : "ok");
      } catch (err) {
        if (owned && err instanceof DispatchSuspendedError) throw err;
        const emsg = err instanceof Error ? err.message : String(err);
        this.patchScheduledStatus(id, `error: ${emsg.slice(0, 200)}`);
      }
      return;
    }

    // 2. Re-read the live session and resolve agent / model / cwd from the
    //    binding thread's *effective* configuration (`describeConfig`), then
    //    apply per-schedule model/cwd overrides. Do not freeze thread config
    //    at schedule-create time, and do not read stale `record.agentId` /
    //    `cfg.model` / `record.repoPath` columns. Live-mode returns above and
    //    never takes this path.
    const record = this.router.ensureSessionRecord({
      platform: row.platform,
      channelRef: row.channelRef,
      ...(row.parentRef ? { parentRef: row.parentRef } : {}),
      cwd: this.config.REPOS_ROOT,
    });
    const live = this.store.get(record.id) ?? record;
    const identity = this.resolveIsolatedScheduleIdentity(live, {
      model: row.model,
      cwd: row.cwd,
    });
    if (!identity.ok) {
      this.patchScheduledStatus(id, `error: ${identity.error}`);
      if (isGrokDisabled(identity.agentId, this.config.GROK_ENABLED)) {
        if (owned && !this.store.turnAttempts.complete(owned.attempt, { id: owned.attempt.id,
          target: row.channelRef, status: "failed", error: identity.error, finishedUtc: new Date().toISOString() })) {
          throw DispatchSuspendedError.superseded(owned.attempt.id, "another generation owns this occurrence");
        }
        await this.sendResultCard(target, `⏰ ${row.name} — failed`, identity.error, 0xe74c3c, [], owned?.attempt.id);
        if (owned) this.store.turnAttempts.markDeliveryDone(owned.attempt.id);
        return;
      }
      skip(identity.error);
      return;
    }
    const { profile, agentId, cwd, model, effort } = identity;
    const location = owned?.occurrence.execution.location ?? identity.location;
    const identityFields = this.isolatedScheduleIdentityFields({ agentId, location, model, cwd });

    // 3. Announce card — stays as a permanent run record (also auto-reopens an
    //    archived-but-unlocked thread). Not edited later. Fields match the
    //    agent/model/cwd actually passed to the isolated runtime.
    const running: StructuredPanel = {
      color: SCHEDULED_COLOR,
      title: `⏰ Running scheduled: ${row.name}`,
      fields: [
        { name: "Schedule", value: `${describeCron(row.cron)} (${row.timezone})` },
        ...identityFields,
      ],
      footer: `id ${id} · output: ${row.outputType}`,
    };
    try {
      if (this.adapter.sendPanel) await this.adapter.sendPanel(target, running);
      else await this.adapter.sendMessage(target, `⏰ Running scheduled prompt "${row.name}"…`);
    } catch (err) {
      this.logger.warn({ id, err }, "scheduled: announce card failed");
    }

    // 4. Run isolated + capture. The prompt is the whole payload (#158): a
    //    schedule carries no files, so there is nothing to load, partition or
    //    stage. Substantial instructions belong in a repository runbook the
    //    prompt asks the agent to read.
    assertOwned();
    const result = await this.runIsolatedScheduledJob({
      profile,
      record: live,
      cwd,
      model,
      ...(effort ? { effort } : {}),
      channel: target,
      promptText: row.promptText,
      ...(owned ? { owned } : {}),
    });

    // 5. Post result as NEW message(s) + record status. Result cards carry
    //    the same identity the isolated runtime actually received.
    if (owned) this.scheduledActivity?.phase(owned.attempt.id, "output");
    if (result.error) {
      this.patchScheduledStatus(id, `error: ${result.error.slice(0, 200)}`);
      await this.sendResultCard(
        target,
        `⏰ ${row.name} — failed`,
        `❌ ${result.error.slice(0, 1500)}`,
        0xe74c3c,
        identityFields,
        owned?.attempt.id
      );
    } else {
      this.patchScheduledStatus(id, "ok");
      await this.postScheduledVisibleResult(target, id, row.name, result.text, row.outputType, identityFields,
        owned?.occurrence.id, { location, cwd });
    }
    if (owned) this.store.turnAttempts.markDeliveryDone(owned.attempt.id);
    await this.maybeSpeakCapturedTurn(target, result, owned?.attempt.id);
  }

  /** Non-streamed scheduled output still participates in the one shared
   * visible-prose speech boundary. Schedule chrome and failures stay silent. */
  private async postScheduledVisibleResult(
    target: ChannelRef,
    scheduleId: string,
    name: string,
    text: string,
    outputType: "card" | "messages",
    identityFields: StructuredPanel["fields"] = [],
    occurrenceId?: string,
    job?: { location: string; cwd: string }
  ): Promise<void> {
    const speech = text.trim()
      ? this.voiceConsole?.beginVisibleTurn(target.id, `scheduled:${scheduleId}:${Date.now()}`) ?? null
      : null;
    if (speech) this.voiceConsole?.acceptVisibleAgentText(speech, 1, text);
    try {
      await this.postScheduledResult(target, name, text, outputType, identityFields, occurrenceId, job);
    } finally {
      if (occurrenceId) this.scheduledActivity?.phase(occurrenceId, "cleanup");
      if (speech) {
        await this.voiceConsole?.finishVisibleTurn(speech).catch((err) =>
          this.logger.warn(
            { err, bindingId: speech.bindingId, turnId: speech.turnId },
            "scheduled Voice Console speech drain failed"
          )
        );
      }
      await this.voiceConsole?.markBindingActivitySettled(target.id).catch((err) =>
        this.logger.warn(
          { err, channelRef: target.id, scheduleId },
          "scheduled Voice Console binding settlement failed"
        )
      );
    }
  }

  /** Spawn a throwaway runtime on the occurrence's host, run its prompt, collect the
   *  text, forward any files the agent produced to the thread, then tear down
   *  and delete the temp session (so it doesn't clutter `/seam sessions`). */
  private async runIsolatedScheduledJob(args: {
    profile: AgentAdapter;
    record: SessionRecord;
    cwd: string;
    model?: string;
    effort?: string;
    channel: ChannelRef;
    promptText: string;
    owned?: {
      occurrence: PreparedScheduledOccurrence;
      attempt: TurnAttempt;
      /** Pre-claim row. `claim` clears the stall reason before the story is built. */
      stopped?: RecoveryAttemptSource;
    };
  }): Promise<InjectTurnResult> {
    const { profile, cwd, model, effort, channel, promptText } = args;
    const owned = args.owned;
    const attempt = owned?.attempt;
    const assertCurrent = attempt ? this.runtimeAcquisitionFence(attempt.id, attempt) : undefined;
    assertCurrent?.();
    const record = args.record.parentRef ? args.record : await this.bindThreadRecord({
      platform: args.record.platform, id: args.record.channelRef,
    });
    assertCurrent?.();
    const resume = attempt?.promptStarted === true;
    const location = owned?.occurrence.execution.location
      ?? this.router.describeConfig(record).location.value;
    let submitted = false;
    let completed = false;
    // Target = the binding thread's session (what the job belongs to);
    // outputTo = where the run reports, which may be a different channel when
    // the schedule sets an explicit target.
    const options: InjectTurnOptions = {
      session: "isolated",
      ...(attempt ? { correlationId: attempt.id } : {}),
      profile,
      cwd,
      location,
      ...(owned ? {
        strictModel: true,
        ...(attempt?.acpSessionId ? { resumeSessionId: attempt.acpSessionId } : {}),
        onSession: (sessionId: string) => this.store.turnAttempts.bind(attempt!, sessionId),
        lifecycle: {
          isCurrent: () => !this.restartCutoff && this.store.turnAttempts.isCurrent(attempt!),
          startupRecovery: {
            assertCurrent: assertCurrent!,
            waitForReconnect: async (cause, transportReady) => {
              assertCurrent!();
              this.logger.warn({ id: attempt!.id, err: cause, outcomeUnknown: cause.outcomeUnknown },
                "scheduled: slot configuration interrupted; retaining the same held slot");
              await this.waitForTurnHost(attempt!.id, location, undefined,
                async () => { await this.adapter.sendMessage(channel, "Reconnecting to session…"); }, transportReady);
              assertCurrent!();
            },
          },
          onStdoutFallback: (code: string) => this.recordStdoutFallback(attempt!, code),
          onSubmissionEvidence: (evidence: SubmissionEvidence) => this.recordSubmissionEvidence(attempt!, evidence),
          onRemoteRecovery: (binding) => {
            if (!this.store.turnAttempts.recordRemoteRecovery(attempt!, { ...binding, location })) {
              throw DispatchSuspendedError.superseded(attempt!.id,
                "remote recovery binding lost schedule ownership before prompt submission");
            }
          },
          onRemoteRecoveryReleased: (binding) => {
            if (!this.store.turnAttempts.releaseRemoteRecovery(attempt!, { ...binding, location })) {
              throw DispatchSuspendedError.superseded(attempt!.id,
                "remote recovery handback lost schedule ownership after a pre-write failure");
            }
          },
          onRuntime: (pid: number | undefined, providerIdentity?: string) => this.store.turnAttempts.bindRuntime(attempt!, pid, providerIdentity),
          beforePrompt: () => {
            if (this.restartCutoff) {
              throw DispatchSuspendedError.shutdown(attempt!.id,
                "restart cutoff reached before prompt submission");
            }
            this.store.turnAttempts.startPrompt(attempt!); submitted = true;
            this.scheduledActivity?.phase(attempt!.id, "provider");
            return this.beginSubmissionEvidence(attempt!);
          },
          onOutcome: (outcome: InjectTurnResult) => {
            if (this.restartCutoff) {
              throw DispatchSuspendedError.shutdown(attempt!.id,
                "restart cutoff reached before the outcome was recorded");
            }
            if (outcome.cause && this.recoverActiveRemoteTurn(attempt!, outcome.cause)) {
              throw DispatchSuspendedError.superseded(attempt!.id, "the bridge owner is being recovered in its recorded session");
            }
            if (!this.store.turnAttempts.isCurrent(attempt!)) {
              throw DispatchSuspendedError.superseded(attempt!.id,
                "a newer attempt generation owns this scheduled occurrence");
            }
            if (resume && !submitted) {
              throw DispatchSuspendedError.defect(attempt!.id,
                "a resumed turn produced an outcome without this attempt submitting a prompt");
            }
            if (outcome.cancelled) {
              this.store.turnAttempts.cancel(attempt!.id);
              throw DispatchSuspendedError.superseded(attempt!.id, "the scheduled turn was cancelled");
            }
            completed = this.store.turnAttempts.complete(attempt!, { id: attempt!.id, target: record.channelRef,
              status: outcome.error ? "failed" : "completed", output: outcome.text, error: outcome.error,
              stopReason: outcome.stopReason, finishedUtc: new Date().toISOString() });
            if (!completed) {
              throw DispatchSuspendedError.superseded(attempt!.id,
                "another attempt generation already recorded this occurrence's outcome");
            }
          },
          mayDeleteSession: () => completed || this.store.turnAttempts.get(attempt!.id)?.state === "cancelled",
          onCleanup: () => this.scheduledActivity?.phase(attempt!.id, "cleanup"),
        },
      } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      outputTo: channel,
      // Scheduled isolated turns belong to the authoring session. Reuse its
      // token-scoped Seam-MCP server so tool-mediated vision can inspect only
      // that session's staged files; never mint or rotate a second token.
      mcpServers: this.router.reuseMcpServers(record.id),
      timeoutMs: this.config.TURN_TIMEOUT_SECONDS * 1000,
      // Drain trailing SerialQueue text before returning, so a scheduled job's
      // output isn't truncated (compaction already drains; #19 preserved the old
      // no-drain behavior here, but dropping trailing text is a real bug).
      awaitIdle: true,
      logContext: { scheduled: "run", location, agentId: profile.id },
    };
    const result = await this.injectTurn(
      record,
      resume ? (await this.processRestartRender(owned?.stopped ?? owned?.attempt ?? attempt!)).prompt
        : withHarnessPreamble(promptText,
            resolveChannelPreset(this.config, record.parentRef ?? record.channelRef, record.channelRef).riders),
      options,
    );
    return result;
  }

  /** Post captured output as fresh message(s) — blue cards or plain chunked
   *  messages per `outputType`; overflow → a single file attachment. Never edits
   *  the running card (it stays as a run record). */
  private async postScheduledResult(
    channel: ChannelRef,
    name: string,
    text: string,
    outputType: "card" | "messages",
    identityFields: StructuredPanel["fields"] = [],
    deliveryAttemptId?: string,
    job?: { location: string; cwd: string }
  ): Promise<void> {
    let prose = "";
    await this.renderCapturedAgentText(channel, text, async (part) => { prose += part; }, undefined, undefined, job);
    if (prose.trim() || !text.trim()) {
      await this.postScheduledProse(channel, name, prose, outputType, identityFields, deliveryAttemptId);
    }
  }

  private async postScheduledProse(
    channel: ChannelRef,
    name: string,
    text: string,
    outputType: "card" | "messages",
    identityFields: StructuredPanel["fields"] = [],
    deliveryAttemptId?: string
  ): Promise<void> {
    const body = text.trim();
    if (deliveryAttemptId) {
      let terminalPayload: DurableDeliveryPayload;
      if (!body) {
        terminalPayload = {
          kind: "panel",
          panel: {
            color: SCHEDULED_COLOR,
            title: `⏰ ${name}`,
            description: "✅ Done — no output.",
            fields: identityFields,
          },
        };
      } else if (outputType === "messages") {
        const chunks = this.chunkString(body, 1900);
        if (chunks.length <= 8) {
          terminalPayload = { kind: "message", text: chunks.at(-1)! };
        } else if (this.adapter.sendFile) {
          const filename = `scheduled-${name.replace(/[^\w.-]+/g, "_") || "output"}.md`;
          terminalPayload = {
            kind: "file",
            file: {
              dataBase64: Buffer.from(body, "utf8").toString("base64"),
              filename,
              mimeType: "text/markdown",
            },
          };
        } else {
          terminalPayload = { kind: "message", text: chunks.at(-1)! };
        }
      } else {
        const chunks = this.chunkString(body, 3900);
        if (chunks.length <= 3) {
          const index = chunks.length - 1;
          const suffix = chunks.length > 1 ? ` (${index + 1}/${chunks.length})` : "";
          terminalPayload = {
            kind: "panel",
            panel: {
              color: SCHEDULED_COLOR,
              title: `⏰ ${name}${suffix}`,
              description: chunks[index]!,
              fields: identityFields,
            },
          };
        } else if (this.adapter.sendFile) {
          const filename = `scheduled-${name.replace(/[^\w.-]+/g, "_") || "output"}.md`;
          terminalPayload = {
            kind: "file",
            file: {
              dataBase64: Buffer.from(body, "utf8").toString("base64"),
              filename,
              mimeType: "text/markdown",
            },
          };
        } else {
          terminalPayload = { kind: "message", text: this.chunkString(body, 1900).at(-1)! };
        }
      }
      // Protects the interval before a multi-message result reaches its last
      // create call; deleting this pre-plan can leave a partial send ambiguous.
      this.store.turnAttempts.prepareDelivery(deliveryAttemptId, channel.id, terminalPayload);
    }
    if (!body) {
      await this.sendResultCard(
        channel,
        `⏰ ${name}`,
        "✅ Done — no output.",
        SCHEDULED_COLOR,
        identityFields,
        deliveryAttemptId
      );
      return;
    }

    if (outputType === "messages") {
      await this.postPlainChunks(
        channel,
        body,
        name,
        "scheduled",
        `⏰ **${name}** — output attached (${body.length} chars).`,
        deliveryAttemptId
      );
      return;
    }

    // card output
    const chunks = this.chunkString(body, 3900);
    if (chunks.length <= 3) {
      for (let j = 0; j < chunks.length; j++) {
        const suffix = chunks.length > 1 ? ` (${j + 1}/${chunks.length})` : "";
        await this.sendResultCard(
          channel,
          `⏰ ${name}${suffix}`,
          chunks[j]!,
          SCHEDULED_COLOR,
          identityFields,
          j === chunks.length - 1 ? deliveryAttemptId : undefined
        );
      }
    } else {
      await this.sendResultCard(channel, `⏰ ${name}`, `✅ Done — full output attached (${body.length} chars).`, SCHEDULED_COLOR, identityFields);
      await this.sendResultFile(channel, name, body, "scheduled", deliveryAttemptId);
    }
  }

  private chunkString(s: string, max: number): string[] {
    const out: string[] = [];
    for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max));
    return out;
  }

  /** Post `body` (assumed non-empty, already trimmed) as traditional plain
   *  messages: chunk at 1900 chars and send each as its own `sendMessage`; if it
   *  would take more than 8 messages, send a one-line note and attach the whole
   *  body as a single file instead. Shared by the scheduled "messages" output and
   *  the default plain dispatch / report-back rendering — the "messages"-style
   *  overflow path. Reuses `chunkString` + `sendResultFile` (no bespoke chunking). */
  private async postPlainChunks(
    channel: ChannelRef,
    body: string,
    fileName: string,
    filePrefix: string,
    overflowNote: string,
    deliveryAttemptId?: string
  ): Promise<void> {
    const chunks = this.chunkString(body, 1900);
    if (chunks.length <= 8) {
      for (let index = 0; index < chunks.length; index += 1) {
        const text = chunks[index]!;
        if (index === chunks.length - 1 && deliveryAttemptId) {
          await this.sendTerminalAttemptDelivery(deliveryAttemptId, channel, {
            kind: "message",
            text,
          });
        } else {
          await this.adapter.sendMessage(channel, text);
        }
      }
    } else {
      await this.adapter.sendMessage(channel, overflowNote);
      await this.sendResultFile(channel, fileName, body, filePrefix, deliveryAttemptId);
    }
  }

  /** Split attachments into those the model reads inline (text + supported
   *  images → `inline`) and the rest (PDF/Office/HEIC/binary), which are staged
   *  to a temp path the agent opens with its file tools and described in `hint`.
   *  Shared by the live-turn path and the scheduled fire runner so both handle
   *  non-inlineable files identically. Works for https CDN and data: URLs.
   *
   *  `agentHasVision` is the agent's ACP-advertised `promptCapabilities.image`.
   *  When it's explicitly `false` (e.g. the Grok CLI's `agent stdio` bridge,
   *  which reports image:false even though grok-4.5 has vision), standard images
   *  can't be sent as prompt image blocks — mapAttachmentsToBlocks would degrade
   *  them to a useless `attachment://<name>` resource link with no bytes. So we
   *  stage them like other binaries instead, giving the agent a real file path
   *  its own tools can open. When vision is present (`true`) or unknown
   *  (`undefined`, e.g. the scheduled path with no live runtime), images stay
   *  inline as before. */
  private async writeAttachmentToHost(
    location: string,
    cwd: string,
    filename: string,
    bytes: Uint8Array
  ): Promise<{ path: string }> {
    if (!this.bridgeHub) throw new Error("bridge hub is not ready");
    return this.bridgeHub.writeAttachment(location, cwd, filename, bytes);
  }

  /**
   * In-memory `data:` URLs for attachments only the adapter can read, so every
   * existing `fetch(a.url)` consumer works unchanged. Never persisted. One that
   * can't be read is dropped and reported with its real cause.
   */
  private async materializeAttachments(
    attachments: ReadonlyArray<MessageAttachment>,
  ): Promise<{ attachments: MessageAttachment[]; rejected: RejectedAttachment[] }> {
    const STAGE_MAX = 100 * 1024 * 1024;
    const results = await Promise.all(attachments.map(async (a) => {
      // A multiplexer exposes other platforms' downloader; public URLs stay unchanged.
      if (!a.platform && /^(https?:|data:)/.test(a.url)) return { attachment: a };
      if (a.size > STAGE_MAX) {
        return { rejected: { filename: a.filename, reason: `too large to download (${a.size} B)` } };
      }
      try {
        const bytes = await this.adapter.downloadAttachment!(a);
        const type = a.contentType ?? "application/octet-stream";
        return { attachment: { ...a, url: `data:${type};base64,${bytes.toString("base64")}`, size: bytes.length } };
      } catch (err) {
        this.logger.warn({ err, filename: a.filename }, "attachment download failed");
        return { rejected: { filename: a.filename, reason: `download failed: ${errorMessage(err)}` } };
      }
    }));
    return {
      attachments: results.flatMap(r => r.attachment ? [r.attachment] : []),
      rejected: results.flatMap(r => r.rejected ? [r.rejected] : []),
    };
  }

  private async partitionAndStageAttachments(
    attachments: ReadonlyArray<MessageAttachment>,
    agentHasVision?: boolean,
    toolVision = false,
    stagingOwnerId?: string,
    hostWriter?: (filename: string, bytes: Buffer) => Promise<string>,
    embeddedContext?: boolean
  ): Promise<{ inline: MessageAttachment[]; hint: string | null }> {
    const STAGE_MAX = 100 * 1024 * 1024; // don't fill /tmp with huge files
    const inline: MessageAttachment[] = [];
    const stagedLines: string[] = [];
    const randomBatch = randomUUID().slice(0, 8);
    const batchId =
      toolVision && stagingOwnerId
        ? `${stagedAttachmentOwnerKey(stagingOwnerId)}-${randomBatch}`
        : randomBatch;
    for (const a of attachments) {
      // Voice notes are transcribed into the prompt; never stage or inline audio.
      if (isVoiceNoteAttachment(a)) continue;
      if (isInlineableForAgent(a.contentType ?? "", a.filename, agentHasVision, {
        size: a.size,
        embeddedContext,
      })) {
        inline.push(a);
        continue;
      }
      const toolImage =
        toolVision &&
        ((a.contentType ?? "").toLowerCase().startsWith("image/") ||
          /\.(?:png|jpe?g|webp)$/i.test(a.filename));
      const maxBytes = toolImage ? MAX_BYTES_PER_ATTACHMENT : STAGE_MAX;
      if (a.size > maxBytes) {
        stagedLines.push(`- \`${a.filename}\` — too large to stage (${a.size} B)`);
        continue;
      }
      try {
        const res = await fetch(a.url);
        if (!res.ok) throw new Error(`download ${res.status} ${res.statusText}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > maxBytes) {
          stagedLines.push(`- \`${a.filename}\` — too large to stage (${buf.length} B)`);
          continue;
        }
        const dest = hostWriter
          ? await hostWriter(`${batchId}-${a.filename}`, buf)
          : await stageAttachment(a.filename, buf, batchId);
        if (!hostWriter && toolImage && stagingOwnerId) {
          await authorizeStagedImage(stagingOwnerId, dest, buf);
        }
        stagedLines.push(`- \`${a.filename}\` → \`${dest}\``);
      } catch (err) {
        this.logger.warn({ err, filename: a.filename }, "failed to stage attachment");
        stagedLines.push(`- \`${a.filename}\` — could not be downloaded`);
      }
    }
    if (stagedLines.length === 0) return { inline, hint: null };
    if (!hostWriter) void sweepStagedAttachments();
    const one = stagedLines.length === 1;
    const action = `read ${one ? "it" : "them"} with your file tools`;
    const location = hostWriter
      ? "on the agent host"
      : "to a temporary directory (auto-cleaned after ~48h)";
    const hint =
      `\n\n_The following file${one ? " was" : "s were"} saved ${location} — ` +
      `${action}, and copy into the workspace anything you need to keep:_\n` +
      stagedLines.join("\n");
    return { inline, hint };
  }

  private async sendResultCard(
    channel: ChannelRef,
    title: string,
    description: string,
    color: number,
    fields: StructuredPanel["fields"] = [],
    deliveryAttemptId?: string
  ): Promise<void> {
    const p: StructuredPanel = { color, title, description, fields };
    if (deliveryAttemptId) {
      await this.sendTerminalAttemptDelivery(deliveryAttemptId, channel, {
        kind: "panel",
        panel: p,
      });
    } else if (this.adapter.sendPanel) await this.adapter.sendPanel(channel, p);
    else {
      const rows = fields.map((f) => `${f.name}: ${f.value}`).join("\n");
      await this.adapter.sendMessage(
        channel,
        rows ? `${title}\n${description}\n${rows}` : `${title}\n${description}`
      );
    }
  }

  private async sendResultFile(
    channel: ChannelRef,
    name: string,
    body: string,
    prefix = "scheduled",
    deliveryAttemptId?: string
  ): Promise<void> {
    const filename = `${prefix}-${name.replace(/[^\w.-]+/g, "_") || "output"}.md`;
    if (this.adapter.sendFile) {
      const data = Buffer.from(body, "utf8");
      if (deliveryAttemptId) {
        await this.sendTerminalAttemptDelivery(deliveryAttemptId, channel, {
          kind: "file",
          file: { dataBase64: data.toString("base64"), filename, mimeType: "text/markdown" },
        });
      } else {
        await this.adapter.sendFile(channel, { data, filename, mimeType: "text/markdown" });
      }
    } else {
      const chunks = this.chunkString(body, 1900);
      for (let index = 0; index < chunks.length; index += 1) {
        const text = chunks[index]!;
        if (index === chunks.length - 1 && deliveryAttemptId) {
          await this.sendTerminalAttemptDelivery(deliveryAttemptId, channel, {
            kind: "message",
            text,
          });
        } else {
          await this.adapter.sendMessage(channel, text);
        }
      }
    }
  }

  private scheduledOutcomeStatus(outcome: DispatchResult | null | undefined, fallback = "scheduled execution failed"): string {
    return outcome?.status === "failed" ? `error: ${(outcome.error ?? fallback).slice(0, 200)}` : "ok";
  }

  /** Update last_run/last_status, preserving next_run (manager-owned). */
  private patchScheduledStatus(id: string, status: string): void {
    const fresh = this.store.getScheduled(id);
    if (!fresh) return;
    this.store.upsertScheduled({ ...fresh, lastStatus: status, lastRunUtc: new Date().toISOString() });
  }

  /**
   * Attach the shared card lifecycle (#159) to an interactive card's collector.
   *
   * Every `createMessageComponentCollector` in this file is paired with exactly
   * one of these, so every *settling* path — terminal, transition, timeout —
   * goes through one implementation and no card can end while still showing
   * enabled controls. A repeatable rebuild that already has the clicking
   * interaction in hand may still paint via `c.update(...)`, which acks and
   * repaints in a single round trip; that is a render detail, not a second
   * lifecycle, and it cannot outlive a settle because the collector is closed.
   * Rendering is best-effort: a 15-minute-expired interaction token must not
   * take the action itself down with it.
   */
  private attachListLifecycle(
    i: ChatInputCommandInteraction | MessageComponentInteraction,
    // discord.js declares `on` as a set of event overloads, so the lifecycle
    // takes the structural subset it actually needs and re-widens internally.
    collector: { stop(reason?: string): void },
    expired: (reason: string) => CardView
  ): CardLifecycle {
    // #179: ONE FIFO for every render this card will ever make — progress
    // frames, refreshes, settles and the collector's own expiry.
    //
    // Two bugs live in the gap between issuing an edit and Discord acking it.
    // Ordering: a progress frame issued at T=0 and a terminal completion issued
    // at T=1 are two independent REST calls, so under per-route backoff the
    // progress edit can land last and the operator's final view is a stale
    // "compacting…". Observability: a fire-and-forget `void lifecycle.refresh`
    // is invisible to shutdown, so the store can close while an edit is in
    // flight. Serialising and tracking here fixes both for every card at once,
    // rather than one call site at a time.
    //
    // NOTHING may wrap a whole job in `renderQueue.run` — a job renders from
    // inside, and a nested `run` on the same queue waits for a tail that
    // contains itself. Only leaf renders are queued.
    const renderQueue = new SerialQueue();
    return attachCardLifecycle(collector as StoppableCollector, {
      render: (view) =>
        // Tracked copy for shutdown; the ORIGINAL is returned so a caller that
        // needs to see a dead interaction token (`renderSettledResult`) still
        // does, instead of getting the swallowed one.
        this.trackedCardWork(
          renderQueue.run(async () => {
            await replyToInteraction(i, view as InteractionEditReplyOptions);
          })
        ),
      expired,
      onError: (err, phase, reason) => {
        this.logger.debug({ err, phase, reason }, "card lifecycle render skipped");
      },
      // `handleEnd` is triggered by an event, so it is fire-and-forget like the
      // jobs below; track the whole settle, not just its render.
      track: (settling) => this.trackCardJob(settling),
    });
  }

  /**
   * Fire-and-forget work launched from an interactive card (#179).
   *
   * A premium compaction, a rebuild, an AI summary, a migration and the import
   * modal all run for minutes after their button handler returns — they have
   * to, or the collector could not answer anything else meanwhile. They were
   * launched as bare `void (async () => …)()`, which has two costs: an
   * exception escaping the block is an unhandled rejection, and NOTHING can
   * tell whether the card's result has landed. The second cost is why the only
   * available test for "did the expired card stay inert?" was a timer.
   */
  private readonly cardJobs = new Set<Promise<void>>();

  /**
   * Track `work` for shutdown and hand the ORIGINAL promise back.
   *
   * The tracked copy swallows errors so the drain always completes; the
   * returned one does not, so a caller that must react to a failure — a dead
   * interaction token, say — still can. Same shape as `runInbound` (#174), and
   * for the same reason: tracking is not an error boundary.
   */
  private trackedCardWork(work: Promise<void>): Promise<void> {
    this.trackCardJob(work);
    return work;
  }

  /** Register an already-running card promise. Never rejects to the caller. */
  private trackCardJob(work: Promise<void>): void {
    const tracked = work
      .catch((err) => {
        this.logger.error({ err }, "card job failed");
      })
      .finally(() => {
        this.cardJobs.delete(tracked);
      });
    this.cardJobs.add(tracked);
  }

  /** Launch a card job. `.then(work)` so a SYNCHRONOUS throw is caught too. */
  private runCardJob(work: () => Promise<void>): void {
    this.trackCardJob(Promise.resolve().then(work));
  }

  /** How many card jobs are still running. */
  get pendingCardJobCount(): number {
    return this.cardJobs.size;
  }

  /**
   * Resolve once every card job — including a collector expiry's own render —
   * has settled.
   *
   * Runs to a fixpoint: a settling job can register another (a completion that
   * expires the card). Callers must bound it; there is no internal cap, because
   * a cap would let this report "finished" with work still running.
   */
  async settleCardJobs(): Promise<void> {
    while (this.cardJobs.size > 0) {
      await Promise.allSettled([...this.cardJobs]);
    }
  }

  /**
   * Deliver a LONG JOB's result to the card it was launched from (#179).
   *
   * Three things can be true by the time a premium compaction finishes, and
   * the old code handled none of them:
   *
   *   1. the card is still live — paint the result WITH its controls, through
   *      the lifecycle, so a `Back` button always has a collector behind it;
   *   2. the 10-minute collector already expired — paint the result INERT. The
   *      operator still gets the answer they paid for; what they must not get
   *      is a `Back to Manage` button that can only answer "interaction
   *      failed". A raw `editReply({ components: [backRow] })` here was the
   *      #159 regression this issue reports;
   *   3. the interaction TOKEN is dead too (Discord expires it at 15 minutes,
   *      independently of the collector) — every edit above throws, so fall
   *      back to a plain message in the thread rather than losing the result.
   *
   * Returns which of the three happened, so callers (and tests) can assert it.
   */
  private async settleLongJobCard(opts: {
    lifecycle: CardLifecycle;
    /** The result card, controls included. Stripped automatically when settled. */
    view: CardView;
    /**
     * `"terminal"` settles the card component-free even while the collector is
     * live — for jobs whose result ENDS the card (a migration rebinds the
     * thread; there is nothing left to go Back to). `"repeatable"` keeps the
     * controls while the collector can still answer them.
     */
    mode?: "repeatable" | "terminal";
    /** Lifecycle reason recorded for a terminal settle. */
    reason?: string;
    /** Where to post if the card cannot be edited at all. */
    channel: ChannelRef | null;
    /** WHICH fixed sentence the thread gets — never free text. See the table. */
    fallback: {
      kind: CardFallbackKind;
      outcome: "ok" | "failed";
      recordId?: string;
      userId?: string;
    };
    /**
     * Content that would otherwise die with the card — an AI summary exists
     * nowhere else once the card is gone. PARKED for private collection, never
     * posted: see `postCardFallback`.
     */
    fallbackFile?: { filename: string; body: string };
  }): Promise<"live" | "inert" | "fallback"> {
    // A terminal result settles the card FIRST and renders second, deliberately
    // not through `lifecycle.terminal`: that helper swallows its own render
    // error and reports success, so a dead interaction token would look like a
    // delivered card. `dispose` stops the collector and blocks every later
    // settle without rendering anything, which leaves the render — and its
    // failure — visible to the fallback below.
    if (opts.mode === "terminal" && !opts.lifecycle.settled) {
      await opts.lifecycle.dispose(opts.reason ?? "job-complete");
    }

    const settled = opts.lifecycle.settled;
    let renderFailure: string | undefined;
    const noteRenderError = (err: unknown) => { renderFailure = err instanceof Error ? err.message : String(err); };
    const paint = async (view: CardView): Promise<boolean> => {
      const shaped = completionView(view, { settled, expiredNote: LONG_JOB_CARD_EXPIRED_NOTE });
      if (!settled) {
        // `refresh` is a no-op once the card has settled, so this cannot
        // resurrect controls even if expiry lands between the check and here.
        return opts.lifecycle.refresh(shaped, noteRenderError);
      }
      try {
        // Bypasses the settle guard on purpose — `refresh` paints CONTROLS and
        // is correctly inert here, but the operator's RESULT still has to
        // arrive. Errors propagate so a dead token reaches the fallback.
        await opts.lifecycle.renderSettledResult(shaped);
        return true;
      } catch (err) {
        noteRenderError(err);
        this.logger.debug({ err }, "long job: settled-card render failed");
        return false;
      }
    };

    // An unreadable/oversized report attachment must not cost the operator the
    // result card itself — retry once without it, as the old handlers did.
    const attempts: CardView[] =
      opts.view.files && opts.view.files.length > 0
        ? [opts.view, { ...opts.view, files: [] }]
        : [opts.view];
    for (const attempt of attempts) {
      if (attempt !== opts.view && renderFailure !== undefined) {
        attempt.content = [attempt.content, `⚠️ File was not attached: ${renderFailure}`].filter(Boolean).join("\n");
      }
      if (await paint(attempt)) return settled ? "inert" : "live";
    }

    await this.postCardFallback(opts.channel, opts.fallback, opts.fallbackFile);
    return "fallback";
  }

  /**
   * Tell the THREAD that a card action finished, when the card itself is
   * unreachable (#179).
   *
   * The sentence is chosen from a fixed table, never composed. The card this
   * replaces was ephemeral — only the operator saw it — while the thread is
   * not, so nothing may be widened just because a token expired. A session id
   * names a stored conversation; an exception message can carry file paths,
   * prompt fragments or credentials. Neither is available to this function by
   * construction, which is a stronger guarantee than remembering to redact.
   *
   * Content the operator would otherwise lose still rides along as a FILE —
   * that is the result they asked for, not incidental metadata about it.
   */
  private async postCardFallback(
    channel: ChannelRef | null,
    fallback: {
      kind: CardFallbackKind;
      outcome: "ok" | "failed";
      /** Who may collect the parked result, and from where. */
      recordId?: string;
      userId?: string;
    },
    file?: { filename: string; body: string }
  ): Promise<void> {
    // The RESULT is parked privately; only a fixed, contentless sentence goes
    // to the thread. The card was ephemeral — visible to one operator — and a
    // timeout is not consent to publish its contents to the whole channel.
    // There is no code path from `file` to `sendMessage`/`sendFile` here, which
    // is a stronger guarantee than remembering to redact.
    let parked = false;
    let parkAttempted = false;
    if (file && fallback.recordId && fallback.userId) {
      parkAttempted = true;
      parked =
        (await this.cardResults.put({
          recordId: fallback.recordId,
          userId: fallback.userId,
          label: fallback.kind,
          filename: file.filename,
          body: file.body,
        })) !== null;
    }
    if (!channel || !this.adapter.sendMessage) return;
    const text = CARD_FALLBACK_TEXT[fallback.kind][fallback.outcome];
    try {
      await this.adapter.sendMessage(
        channel,
        parked
          ? `${text}\n${CARD_RESULT_PARKED_NOTICE}`
          : parkAttempted
            ? `${text}\n${CARD_RESULT_REJECTED_NOTICE}`
            : text
      );
    } catch (err) {
      this.logger.warn({ err, kind: fallback.kind }, "card fallback notice failed");
    }
  }

  /**
   * Hand back anything parked for THIS operator on THIS thread (#179).
   *
   * Called when the browser opens, which is the authenticated moment: the
   * operator ran the command themselves, and the reply is ephemeral, so the
   * result returns to exactly the audience it was generated for. Best-effort —
   * a delivery failure must not stop the browser from opening.
   */
  private async deliverParkedCardResults(
    i: ChatInputCommandInteraction | BrowserReply,
    recordId: string
  ): Promise<number> {
    let parked: ClaimedCardResult[];
    try {
      parked = await this.cardResults.claim(recordId, i.user.id);
    } catch (err) {
      this.logger.warn({ err, recordId }, "parked card results could not be read");
      return 0;
    }
    let delivered = 0;
    for (const claim of parked) {
      const entry = claim.entry;
      try {
        await i.followUp({
          content: `📦 A result from an earlier session-browser action, held for you: **${entry.label}**.`,
          files: [
            new AttachmentBuilder(Buffer.from(entry.body, "utf8"), { name: entry.filename }),
          ],
          flags: MessageFlags.Ephemeral,
        });
      } catch (err) {
        await this.cardResults.release(claim).catch((releaseErr) =>
          this.logger.warn(
            { err: releaseErr, recordId, entry: entry.id },
            "parked card result release failed"
          )
        );
        this.logger.warn({ err, recordId, entry: entry.id }, "parked card result delivery failed");
        continue;
      }
      delivered++;
      const acknowledged = await this.cardResults.acknowledge(claim).catch((err) => {
        this.logger.warn({ err, recordId, entry: entry.id }, "parked card result ack failed");
        return false;
      });
      if (!acknowledged) {
        this.logger.warn({ recordId, entry: entry.id }, "parked card result ack ownership was lost");
      }
    }
    return delivered;
  }

  /**
   * A builder card's first response, on either a fresh interaction or one the
   * caller already deferred.
   *
   * #159: the list Edit buttons acknowledge the component interaction *before*
   * freezing the listing, so the builder they open inherits an already-deferred
   * interaction. Replying or deferring a second time on that interaction throws
   * (`InteractionAlreadyReplied`), which would leave the operator with a frozen
   * list and no editor at all.
   */
  private async respondInitial(
    i: ChatInputCommandInteraction | MessageComponentInteraction,
    payload: InteractionEditReplyOptions
  ): Promise<void> {
    if (i.deferred || i.replied) {
      await replyToInteraction(i, payload);
      return;
    }
    await replyToInteraction(i, { ...payload, flags: MessageFlags.Ephemeral } as never);
  }

  private async cmdModels(i: ChatInputCommandInteraction): Promise<void> {
    if (!this.config.SEAM_CONFIG_ADMIN_USER_IDS?.has(i.user.id)) {
      await replyToInteraction(i, { content: "🔒 `/seamadmin models` is config-admin-only.", flags: MessageFlags.Ephemeral });
      return;
    }
    const action = i.options.getSubcommand(true);
    if (action === "list") {
      const patterns = this.modelCatalog.hideList?.list() ?? [];
      await replyToInteraction(i, { content: patterns.length ? `Hidden model patterns:\n${patterns.map((pattern) => `• \`${pattern}\``).join("\n")}` : "No models are hidden.", flags: MessageFlags.Ephemeral });
      return;
    }
    const built = this.configMutation.buildModelHideProposal({ action: action as "hide" | "unhide", pattern: i.options.getString("pattern", true) });
    const message = built.ok ? built.proposal.apply({ id: i.user.id, name: i.user.username }).message : built.error;
    await replyToInteraction(i, { content: message, flags: MessageFlags.Ephemeral });
  }

  private async cmdCatalogRefresh(i: ChatInputCommandInteraction): Promise<void> {
    const admins = this.config.SEAM_CONFIG_ADMIN_USER_IDS;
    if (admins && admins.size > 0 && !admins.has(i.user.id)) {
      await replyToInteraction(i, { content: "🔒 `/seamadmin catalog refresh` is config-admin-only.", flags: MessageFlags.Ephemeral });
      return;
    }
    const requested = i.options.getString("agent", true).trim();
    const acceptReduction = i.options.getBoolean("accept-reduction") === true;
    const refreshSources = i.options.getBoolean("refresh-sources") === true;
    // #236: the bypass is bounded to ONE explicit binding. `agent:all` with
    // accept-reduction would let a single click admit every simultaneous fleet
    // reduction — exactly the blast radius the quarantine exists to prevent.
    if (acceptReduction && requested === "all") {
      await replyToInteraction(i, {
        content:
          "🔒 `accept-reduction:true` requires one explicit `agent@host`; it cannot be combined with `all`. " +
          "Accept each quarantined binding individually.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await replyToInteraction(i, {
      content: `🔄 Refreshing model catalog \`${requested}\`…` +
        (acceptReduction ? " (accepting a quarantined reduction)" : ""),
    });
    const results = requested === "all"
      ? await this.modelCatalog.refreshAll("manual", {})
      : [await this.modelCatalog.refresh((() => {
          const parsed = parseAgentAtLocation(requested);
          return { agentId: parsed.agentId, location: parsed.location };
        })(), "manual", { acceptReduction, actor: i.user.id })];
    const lines = results.map((result) => {
      const generation = `${result.previousGeneration ?? "none"} → ${result.generation ?? "none"}`;
      const detail = result.ok
        ? `${result.result}; +${result.added} −${result.removed} ~${result.changed}`
        : result.generation === null
          ? `${result.result}; candidate not published; catalog remains warming/unavailable`
          : `${result.result}; candidate not published; previous snapshot retained`;
      return [
        `**${result.binding.agentId}@${result.binding.location}** — ${detail}`,
        `generation ${generation}; source ${result.source ?? "unavailable"}; fetched ${result.fetchedAt ?? "n/a"}`,
        ...(result.scope ? [`scope ${result.scope}`] : []),
        ...(result.sourceVersion || result.cliVersion
          ? [`provider/CLI ${[result.sourceVersion, result.cliVersion].filter(Boolean).join(" / ")}`]
          : []),
        // #236: a quarantined reduction is not a failure — say what was held
        // back and exactly how to admit it, or nobody can act on it. An
        // ACCEPTED reduction stays visible in the response as an override.
        ...(result.acceptedReduction && result.reduction
          ? [
              `⚠️ operator-accepted reduction — removed ${result.reduction.removed.join(", ")}` +
                (result.acceptedBy ? ` (accepted by <@${result.acceptedBy}>)` : ""),
            ]
          : result.reduction
            ? [
                `⛔ held back: ${result.reduction.rule} rule — removes ${result.reduction.removed.join(", ")}`,
                `to admit: repeat this refresh unchanged to confirm, or re-run with \`accept-reduction:true\``,
              ]
            : []),
        ...(result.error ? [`failure: ${result.error}`] : []),
      ].join("\n");
    });
    if (refreshSources && this.refreshModelIntelligence) {
      const intelligence = await this.refreshModelIntelligence(true);
      lines.push([
        `**model intelligence** — ${intelligence.result}; generation ${intelligence.generation ?? "none"}; ` +
          `policy ${intelligence.matchingPolicyVersion ?? "unknown"}`,
        `AA ${intelligence.sources["artificial-analysis"].status} (snapshot ${intelligence.sources["artificial-analysis"].snapshot ?? "none"}); ` +
          `GitHub pricing ${intelligence.sources["github-copilot-pricing"].status} (snapshot ${intelligence.sources["github-copilot-pricing"].snapshot ?? "none"})`,
        `coverage ${intelligence.coverage.benchmarkMatched}/${intelligence.coverage.models} benchmarked; ` +
          `${intelligence.coverage.pricingMatched}/${intelligence.coverage.models} priced; next ${intelligence.nextRunAt ?? "not armed"}`,
        `AA attempt/success ${intelligence.sources["artificial-analysis"].lastAttemptAt ?? "never"} / ` +
          `${intelligence.sources["artificial-analysis"].lastSuccessAt ?? "never"}; GitHub attempt/success ` +
          `${intelligence.sources["github-copilot-pricing"].lastAttemptAt ?? "never"} / ` +
          `${intelligence.sources["github-copilot-pricing"].lastSuccessAt ?? "never"}`,
        ...intelligence.diagnostics.slice(0, 3).map((detail) => `diagnostic: ${detail}`),
      ].join("\n"));
    }
    await replyToInteraction(i, {
      content: `🗂️ Model catalog refresh finished.\n\n${lines.join("\n\n").slice(0, 1950)}`,
    });
  }

  /** `/seamadmin restrictions` — immediate, audited runtime channel allowlists.
   * This keeps the operator-only surface on the same stamped config-admin gate
   * as catalog/rebuild rather than introducing a second authorization path. */
  private async cmdAgentChannelRestrictions(i: ChatInputCommandInteraction): Promise<void> {
    const admins = this.config.SEAM_CONFIG_ADMIN_USER_IDS;
    if (admins && admins.size > 0 && !admins.has(i.user.id)) {
      await replyToInteraction(i, {
        content: "🔒 `/seamadmin restrictions` is config-admin-only.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const sub = i.options.getSubcommand(true);
    if (sub === "list") {
      const rules = this.configMutation.listAgentChannelRestrictions();
      await replyToInteraction(i, {
        content: rules.length === 0
          ? "No agent channel restrictions are active."
          : [
              "Active agent channel restrictions:",
              ...rules.map(
                (rule) =>
                  `• Agent \`${rule.agentId}\` — allowed only in ${rule.allowedChannelIds.map((id) => `<#${id}>`).join(", ")}`
              ),
            ].join("\n"),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const agentId = i.options.getString("agent", true).trim();
    if (!agentId || /\s|@/.test(agentId)) {
      await replyToInteraction(i, {
        content: "Provide one configured agent id (without a host suffix).",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const actor = { id: i.user.id, name: i.user.username };
    if (sub === "clear") {
      const cleared = this.configMutation.clearAgentChannelRestriction({ agentId, actor });
      if (!cleared.ok) {
        await replyToInteraction(i, { content: `Restriction was not cleared: ${cleared.error}`, flags: MessageFlags.Ephemeral });
        return;
      }
      await replyToInteraction(i, {
        content: cleared.cleared
          ? `Cleared the channel rule for agent \`${agentId}\` (audit \`${cleared.auditId}\`).`
          : `Agent \`${agentId}\` has no active channel rule.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub !== "set") {
      await replyToInteraction(i, { content: `Unknown restrictions subcommand: ${sub}`, flags: MessageFlags.Ephemeral });
      return;
    }
    const rawChannels = i.options.getString("channels", true);
    const allowedChannelIds = [...new Set(rawChannels.split(",").map((value) => {
      const trimmed = value.trim();
      const mention = /^<#(\d+)>$/.exec(trimmed);
      return mention?.[1] ?? trimmed;
    }).filter(isDiscordSnowflake))];
    if (allowedChannelIds.length === 0) {
      await replyToInteraction(i, {
        content: "Provide at least one Discord channel id (or a comma-separated #channel mention).",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const written = this.configMutation.setAgentChannelRestriction({
      agentId,
      allowedChannelIds,
      actor,
    });
    if (!written.ok) {
      await replyToInteraction(i, { content: `Restriction was not saved: ${written.error}`, flags: MessageFlags.Ephemeral });
      return;
    }
    await replyToInteraction(i, {
      content:
        `Agent \`${written.rule.agentId}\` is now allowed only in ` +
        `${written.rule.allowedChannelIds.map((id) => `<#${id}>`).join(", ")} ` +
        `(audit \`${written.auditId}\`).`,
      flags: MessageFlags.Ephemeral,
    });
  }

  /** Download a Discord attachment's bytes (the CDN URL is valid now and
   *  expires in ~24h, so anything we keep has to be fetched immediately). */
  private async downloadAttachmentBytes(url: string): Promise<Buffer> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * Create a thread under the parent channel. Invoked inside a thread → sibling
   * (adapter.createThread walks up). Shared by `/seam new` and `/seam preset thread`.
   * When `addUserId` is set, add that user to the new thread so it shows in
   * their nav; on add failure, post a bare mention as fallback (happy path is silent).
   */
  private async createChildThread(
    parentChannelId: string,
    name: string,
    addUserId?: string
  ): Promise<ChannelRef> {
    if (!this.adapter.createThread) {
      throw new Error("This platform does not support creating threads.");
    }
    const parent: ChannelRef = { platform: PLATFORM, id: parentChannelId };
    const thread = await this.adapter.createThread(parent, name);
    if (addUserId) await this.addChildThreadMember(thread, addUserId);
    return thread;
  }

  private async addChildThreadMember(thread: ChannelRef, addUserId: string): Promise<void> {
    if (this.adapter.addThreadMember) {
      try {
        await this.adapter.addThreadMember(thread, addUserId);
      } catch (err) {
        this.logger.warn(
          { err, thread: thread.id, userId: addUserId },
          "addThreadMember failed; falling back to mention"
        );
        try {
          await this.adapter.sendMessage(thread, `<@${addUserId}>`);
        } catch (mentionErr) {
          this.logger.warn(
            { err: mentionErr, thread: thread.id },
            "thread member mention fallback failed"
          );
        }
      }
    }
  }

  /** Bind a session record to a just-created thread (same path as `/seam new`). */
  private bindSessionToThread(thread: ChannelRef): SessionRecord {
    return this.router.ensureSessionRecord({
      platform: thread.platform,
      channelRef: thread.id,
      ...(thread.parentId ? { parentRef: thread.parentId } : {}),
      cwd: this.config.REPOS_ROOT,
    });
  }

  private async cmdNew(i: ChatInputCommandInteraction): Promise<void> {
    if (!this.adapter.createThread) {
      await replyToInteraction(i, {
        content: "This platform does not support creating threads.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const name = i.options.getString("name") ?? "seam";
    if (!i.channelId) {
      await replyToInteraction(i, { content: "No channel.", flags: MessageFlags.Ephemeral });
      return;
    }
    const request = this.configSetRequest(i);
    const configured = request.json !== null || request.supplied.length > 0;
    if (request.rebuild) {
      await replyToInteraction(i, {
        content: "`rebuild:true` requires an existing thread with Discord history; `/seam new` does not clone history.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    let validated: { ok: true; prepared: PreparedConfigSet } | undefined;
    if (configured) {
      const invokingChannel = i.channel as
        | { isThread?: () => boolean; parentId?: string | null }
        | null
        | undefined;
      const intendedParentId = invokingChannel?.isThread?.()
        ? (invokingChannel.parentId ?? i.channelId)
        : i.channelId;
      const previewChannel: ChannelRef = {
        platform: PLATFORM,
        id: `__seam-new-preview__:${randomUUID()}`,
        parentId: intendedParentId,
      };
      const preview = this.router.previewSessionRecord({
        platform: PLATFORM,
        channelRef: previewChannel.id,
        parentRef: intendedParentId,
        cwd: this.config.REPOS_ROOT,
      });
      const result = await this.prepareConfigSet(preview, previewChannel, request);
      if (!result.ok) {
        await replyToInteraction(i, result.message);
        return;
      }
      validated = result;
    }

    // All deterministic configuration checks have passed. From here on a
    // Discord creation or persistence failure is reported with the thread link
    // when one exists; a user-visible thread is never silently deleted.
    let thread: ChannelRef;
    try {
      thread = await this.createChildThread(i.channelId, name);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn({ err }, "/seam new thread creation failed");
      await replyToInteraction(i, `Could not create thread: ${message}`);
      return;
    }

    try {
      const record = this.bindSessionToThread(thread);
      if (validated) {
        const applied = await this.applyPreparedConfigSet(
          record,
          thread,
          request,
          validated.prepared,
          { id: i.user.id, name: i.user.displayName ?? i.user.username },
          // A new row has no ACP runtime/session to retire. Applying once here
          // prevents the create-then-config double-forge this command replaces.
          { retireRuntime: false, applyName: false }
        );
        if (!applied.ok) {
          const actual = this.store.get(record.id) ?? record;
          let actualSummary = "session state unavailable";
          try {
            actualSummary = this.configSetSummary(this.router.describeConfig(actual));
          } catch {
            /* keep the narrower initialization error */
          }
          this.logger.warn(
            { threadId: thread.id, error: applied.message },
            "configured /seam new persistence failed"
          );
          await replyToInteraction(i,
            `Created thread <#${thread.id}>, but configuration was not applied: ` +
              `${applied.message}${applied.rollbackError} Actual: ${actualSummary}.`
          );
          return;
        }
        await this.identityEffects.flush(record.id);
        await replyToInteraction(i,
          `Created and configured thread <#${thread.id}>. Effective: ` +
            `${this.configSetSummary(applied.effective)}.`
        );
        return;
      }

      // No config arguments preserves #157's visual editor workflow.
      await this.identityEffects.flush(record.id);
      await replyToInteraction(i, `Created thread <#${thread.id}> and initialized it.`);
      const opened = await this.openConfigEditorCard(thread, i.user.id);
      if (!opened) {
        await this.adapter
          .sendMessage(
            thread,
            "Run `/seam config repo` here to pick a working repo, then send a message to begin."
          )
          .catch(() => {});
      }
    } catch (err) {
      this.logger.warn({ err, threadId: thread.id }, "auto-init after /seam new failed");
      try {
        const detail = err instanceof Error ? err.message : String(err);
        await replyToInteraction(i, configured
          ? `Created thread <#${thread.id}>, but its session could not be initialized, so the ` +
            `requested configuration was not confirmed: ${detail}. Run \`/seam config init\` there to recover.`
          : `Created thread <#${thread.id}>. Run \`/seam config init\` there to begin.`
        );
      } catch {
        /* already replied */
      }
    } finally {
      await this.addChildThreadMember(thread, i.user.id);
    }
  }

  private async tryScopedConfigField(i: ChatInputCommandInteraction, field: ConfigSetFieldName, option: string): Promise<boolean> {
    const channel = this.channelRefFromInteraction(i);
    if (!channel) return false;
    const value = i.options.getString(option);
    if (configTarget(channel, i.options.getString("scope")).kind === "thread" && value !== INHERIT_VALUE && value !== "inherit") return false;
    await this.configUi.ready;
    return this.configUi.ui.cmdScopedField(this.configUi.interaction(i), field, option);
  }

  private async cmdRepo(i: ChatInputCommandInteraction): Promise<void> {
    if (await this.tryScopedConfigField(i, "repo", "path")) return;
    const record = this.recordFromInteraction(i);
    const channel = this.channelRefFromInteraction(i);
    if (!record || !channel) {
      await replyToInteraction(i, {
        content: "Use `/seam config repo` from inside a thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const scope = (i.options.getString("scope") ?? "thread") as "session" | "thread" | "channel";
    const requested = i.options.getString("path");
    const reply = async (content: string, ephemeral = true) => {
      if (i.deferred || i.replied) await replyToInteraction(i, content);
      else await replyToInteraction(i, { content, flags: ephemeral ? MessageFlags.Ephemeral : undefined });
    };
    if (!requested) {

      await replyToInteraction(i, "Posting repo picker…");
      const picked = await this.promptRepoPath(channel, {
        title: "🗂️ Choose a working repo",
        includeInherit: scope !== "session",
      });
      if (!picked) {
        await replyToInteraction(i,
          "Timed out — run `/seam config repo` again, or pass `path:`."
        );
        return;
      }
      const applied = await this.applyRepoAtScope(record, channel, picked, scope, {
        id: i.user.id,
        name: i.user.username,
      });
      if (!applied.ok) {
        await replyToInteraction(i, `Could not set repo: ${applied.error}`);
        return;
      }
      await replyToInteraction(i, applied.message);
      return;
    }
    const applied = await this.applyRepoAtScope(record, channel, requested, scope, {
      id: i.user.id,
      name: i.user.username,
    });
    if (!applied.ok) {
      await reply(`Invalid path: ${applied.error}`);
      return;
    }
    await reply(applied.message);
  }

  /** Thread repo edits; channel defaults use the shared config UI facade. */
  private async applyRepoAtScope(
    record: SessionRecord,
    channel: ChannelRef,
    requested: string,
    scope: "session" | "thread" | "channel",
    actor: { id: string; name: string }
  ): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
    if (scope === "thread") return this.getConfigApplyPlan().applyRepoChange(channel, record, requested, actor);
    if (requested === INHERIT_VALUE) {
      if (scope === "session") {
        return { ok: false, error: "Session scope has no inherit — pass a path." };
      }
      const written = this.configMutation.applyThreadOverlay({
        threadId: record.channelRef,
        ...(record.parentRef ? { parentRef: record.parentRef } : {}),
        changes: { cwd: null },
        actor,
      });
      if (!written.ok) return written;
      this.getConfigApplyPlan().clearLegacyOverrides(record, { cwd: null });
      return { ok: true, message: "Thread-preset repo overlay cleared." };
    }

    let resolved: string;
    try {
      resolved = await this.resolveRequestedRepoPath(channel, requested);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
    const location = resolveThreadLocation(this.config, channel.id);
    const root = this.bridgeHub?.get(location)?.host.workspaceRoot;
    if (root && !isWithinRoot(resolved, root)) {
      return {
        ok: false,
        error: `Repo \`${resolved}\` is outside host \`${location}\` workspace root (\`${root}\`).`,
      };
    }

    const applied = await this.applyPickedRepo(channel, resolved);
    if (!applied.ok) return applied;
    return {
      ok: true,
      message: `Repo set to \`${this.repoDisplay(applied.record.repoPath ?? resolved)}\`. Next message starts a fresh session.`,
    };
  }

  private async cmdModel(i: ChatInputCommandInteraction): Promise<void> {
    if (await this.tryScopedConfigField(i, "model", "id")) return;
    const channel = this.channelRefFromInteraction(i);
    if (!channel) {
      await replyToInteraction(i, { content: "Use inside a thread.", flags: MessageFlags.Ephemeral });
      return;
    }
    const record = this.router.ensureSessionRecord({
      platform: channel.platform,
      channelRef: channel.id,
      ...(channel.parentId ? { parentRef: channel.parentId } : {}),
      cwd: this.config.REPOS_ROOT,
    });
    const id = i.options.getString("id");
    if (!id) {
      // No id given — render the cache-only catalog. Picker reads never start
      // an agent or touch provider files/network.
      const live = this.store.get(record.id) ?? record;
      const described = this.router.describeConfig(live);
      const current = described.model.value;
      const binding = { agentId: described.agent.value, location: described.location.value };
      const displayCurrent = `\`${current}\`${this.modelCatalog.isHidden?.(binding, current) ? " (hidden)" : ""}`;
      if (!this.adapter.sendChoicePicker) {
        await replyToInteraction(i, {
          content: `Current model: ${displayCurrent}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const lookup = this.modelCatalog.lookup(binding);
      const models = this.modelCatalog.models(binding, { current });

      if (models.length === 0) {
        await replyToInteraction(i,
          `Current model: ${displayCurrent}\n_(catalog is ${lookup.state}; refresh with \`/seamadmin catalog refresh\`.)_`
        );
        return;
      }
      await replyToInteraction(i, `Current model: ${displayCurrent}. Posting picker…`);
      await this.adapter.sendChoicePicker(channel, {
        panel: {
          color: 0x5865f2,
          title: "🧠 Choose a model",
          fields: [{ name: "Current", value: displayCurrent, inline: true }],
        },
        choices: [{ value: INHERIT_VALUE, label: "Use channel default" }, ...models.map((m) => ({
          value: m.id,
          label: m.displayName,
          description: m.id,
        }))],
        authorizedUserIds: mayConfigureUserIds(this.config),
        commit: async (pickedChoice, username) => {
          const result = await this.applyModelChange(channel, record, pickedChoice.value);
          if (!result.ok) {
            return {
              ok: false,
              error: result.error,
              failurePanel: {
                color: 0xed4245,
                title: "❌ Model not changed",
                fields: [
                  { name: "Current", value: displayCurrent, inline: true },
                  { name: "Requested", value: `\`${pickedChoice.value}\``, inline: true },
                  { name: "Error", value: result.error.slice(0, 1024) },
                ],
                footer: `Attempted by ${username}`,
              },
            };
          }
          return {
            ok: true,
            successPanel: modelSelectionConfirmationPanel(current, pickedChoice.value === INHERIT_VALUE ? this.router.describeConfig(this.store.get(record.id) ?? record).model.value : pickedChoice.value, username),
          };
        },
      });
      return;
    }

    await this.applyModelChange(channel, record, id, i);
  }

  /**
   * Persist session model + thread overlay as one failure-atomic transaction
   * (#191), then optionally live-apply. Success is emitted only after the
   * effective spawn model matches. Overlay/write/reload/mismatch failures
   * roll both stores back.
   */
  private async applyModelChange(
    channel: ChannelRef,
    record: SessionRecord,
    id: string,
    interaction?: ChatInputCommandInteraction
  ): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
    const respond = async (msg: string): Promise<void> => {
      if (interaction) {
        if (interaction.deferred) {
          await replyToInteraction(interaction, { content: msg });
        } else if (!interaction.replied) {
          await replyToInteraction(interaction, { content: msg, flags: MessageFlags.Ephemeral });
        } else {
          await this.adapter.sendMessage(channel, msg);
        }
      } else {
        await this.adapter.sendMessage(channel, msg);
      }
    };
    const actor = interaction
      ? { id: interaction.user.id, name: interaction.user.displayName ?? interaction.user.username }
      : { id: null, name: null };
    if (id === INHERIT_VALUE) {
      const effective = await this.getConfigApplyPlan().clearThreadOverrides(channel, ["model", "effort"], actor);
      const message = `Using channel model: ${effective.model.value} (from ${effective.model.source}).`;
      await respond(message);
      return { ok: true, message };
    }
    return this.getRuntimeTransition().applyModelChange(channel, record, id, actor, respond);
  }

  private async cmdMode(i: ChatInputCommandInteraction): Promise<void> {
    const record = this.recordFromInteraction(i);
    if (!record) {
      await replyToInteraction(i, { content: "Use inside a thread.", flags: MessageFlags.Ephemeral });
      return;
    }
    const id = i.options.getString("id", true);
    await this.getRuntimeTransition().setMode(record, id);
    await replyToInteraction(i, { content: `Mode set to \`${id}\`.`, flags: MessageFlags.Ephemeral });
  }

  private async cmdRole(i: ChatInputCommandInteraction): Promise<void> {
    if (await this.tryScopedConfigField(i, "role", "value")) return;
    const record = this.recordFromInteraction(i);
    if (!record) {
      await replyToInteraction(i, { content: "Use inside a thread.", flags: MessageFlags.Ephemeral });
      return;
    }
    const raw = i.options.getString("value");
    if (raw === null) {
      const current = this.router.describeConfig(record).role;
      await replyToInteraction(i, {
        content: `Role: ${current.value ? `\`${current.value}\`` : "*(none)*"} (from ${current.source}).`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const role = raw.trim() && raw.trim().toLowerCase() !== "auto" ? raw.trim() : null;
    const scope = (i.options.getString("scope") ?? "thread") as "session" | "thread" | "channel";
    const actor = { id: i.user.id, name: i.user.displayName ?? i.user.username };
    if (scope === "thread") {
      const result = this.configMutation.applyThreadOverlay({
        threadId: record.channelRef,
        ...(record.parentRef ? { parentRef: record.parentRef } : {}),
        changes: { role },
        actor,
      });
      if (!result.ok) {
        await replyToInteraction(i, { content: result.error, flags: MessageFlags.Ephemeral });
        return;
      }
      const cfg = this.store.readConfig(record);
      delete cfg.role;
      this.persistConfig(record, cfg);
      await this.identityEffects.flush(record.id);
    } else {
      const cfg = this.store.readConfig(record);
      if (role) cfg.role = role;
      else delete cfg.role;
      this.persistConfig(record, cfg);
      await this.identityEffects.flush(record.id);
    }
    const effective = this.router.describeConfig(this.store.get(record.id) ?? record).role;
    await replyToInteraction(i, {
      content: `Role ${role ? `set to \`${role}\`` : "cleared"}. Effective: ${effective.value ?? "none"} (from ${effective.source}).`,
      flags: MessageFlags.Ephemeral,
    });
  }

  private async cmdEffort(i: ChatInputCommandInteraction): Promise<void> {
    if (await this.tryScopedConfigField(i, "effort", "level")) return;
    const record = this.recordFromInteraction(i);
    if (!record) {
      await replyToInteraction(i, { content: "Use inside a thread.", flags: MessageFlags.Ephemeral });
      return;
    }
    const level = i.options.getString("level");
    // Capability is model-specific and comes only from the operational catalog.
    const described = this.router.describeConfig(record);
    const current = described.effort.value ?? "default";
    const catalogModel = this.modelCatalog.model(
      { agentId: described.agent.value, location: described.location.value },
      described.model.value
    );
    if (!catalogModel) {
      await replyToInteraction(i, {
        content: `The model catalog for \`${described.agent.value}@${described.location.value}\` is warming/unavailable.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const supported = catalogModel.effort.choices.map((choice) => choice.id);
    if (catalogModel.effort.mechanism === "none" || catalogModel.effort.mechanism === "modelBaked") {
      const msg =
        catalogModel.effort.mechanism === "modelBaked"
          ? `Effort for \`${described.agent.value}\` is part of the **model** choice — pick a high/med/low model variant with \`/seam config model\`.`
          : `The active agent (\`${described.agent.value}\`) doesn't support a reasoning-effort setting.`;
      await replyToInteraction(i, { content: msg, flags: MessageFlags.Ephemeral });
      return;
    }
    const effortChoices = catalogEffortChoices(supported).slice(0, 25);
    const supportedList = supported.map((l) => `\`${l}\``).join(", ");
    const applyAndReport = async (nextLevel: string): Promise<{ ok: true } | { ok: false; error: string }> => {
      try {
        if (nextLevel === INHERIT_VALUE) await this.getConfigApplyPlan().clearThreadOverrides(this.channelRefFromInteraction(i)!, ["effort"], { id: i.user.id, name: i.user.username });
        else await this.applyEffortChange(record, nextLevel);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        this.logger.warn({ err, threadId: record.channelRef }, "effort change failed");
        await replyToInteraction(i, `Could not set reasoning effort: ${error}`);
        return { ok: false, error };
      }
      const applied = nextLevel === INHERIT_VALUE ? this.router.describeConfig(this.store.get(record.id) ?? record).effort : null;
      const timing = this.router.hasPendingRuntimeTransition(record.id)
        ? "saved; applies when the current reply finishes."
        : "applies on your next message.";
      await replyToInteraction(i, applied
        ? `Reasoning effort: \`${applied.value ?? "default"}\` (from ${applied.source}) — ${timing}`
        : `Reasoning effort set to \`${nextLevel}\` — ${timing}`);
      return { ok: true };
    };

    // No argument → interactive picker (falling back to a text report when the
    // adapter has no picker support).
    if (!level) {
      const channel = this.channelRefFromInteraction(i);
      if (!channel || !this.adapter.sendChoicePicker) {
        const body =
          described.effort.value
            ? `Reasoning effort: \`${described.effort.value}\`.`
            : `Reasoning effort is **unset** — the agent uses its own default. Set with \`/seam config effort level:<${supported.join("|")}>\`.`;
        await replyToInteraction(i, { content: body, flags: MessageFlags.Ephemeral });
        return;
      }

      await replyToInteraction(i, `Current effort: \`${current}\`. Posting picker…`);
      await this.adapter.sendChoicePicker(channel, {
        panel: {
          color: 0x5865f2,
          title: "🧠 Choose reasoning effort",
          fields: [{ name: "Current", value: `\`${current}\``, inline: true }],
        },
        choices: [{ value: INHERIT_VALUE, label: "Use channel default" }, ...effortChoices],
        authorizedUserIds: mayConfigureUserIds(this.config),
        commit: (pickedChoice) => applyAndReport(pickedChoice.value),
        successPanel: (pickedChoice, username) => ({
          color: 0x57f287,
          title: "✅ Effort changed",
          fields: [
            { name: "Previous", value: `\`${current}\``, inline: true },
            { name: "New", value: `\`${pickedChoice.value === INHERIT_VALUE ? this.router.describeConfig(this.store.get(record.id) ?? record).effort.value ?? "default" : pickedChoice.value}\``, inline: true },
          ],
          footer: `Changed by ${username} — applies on the next message`,
        }),
      });
      return;
    }

    // Explicit level: validate against what THIS agent supports. The slash
    // command registers the full 5-level list statically, so an agent with a
    // narrower range (e.g. Codex: low/medium/high) must reject xhigh/max here.
    if (!supported.includes(level)) {
      await replyToInteraction(i, {
        content: `\`${level}\` isn't supported by \`${described.agent.value}\` — choose one of: ${supportedList}.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await applyAndReport(level);
  }

  /** Persist the effort and invalidate the live runtime so the next turn
   *  recreates/resumes the session with the new effort applied. */
  private async applyEffortChange(record: SessionRecord, level: string): Promise<void> {
    await this.getRuntimeTransition().applyEffortChange(record, level);
  }

  private async cmdRecover(i: ChatInputCommandInteraction): Promise<void> {
    const admins = this.config.SEAM_CONFIG_ADMIN_USER_IDS;
    if (admins && !admins.has(i.user.id)) {
      await replyToInteraction(i, {
        content: "🔒 `/seamadmin recover` is config-admin-only.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const thread = await this.normalizeAutocompleteSubmission(
      i,
      null,
      "recover",
      "thread",
      i.options.getString("thread", true)
    );
    if (!/^\d+$/.test(thread)) {
      await replyToInteraction(i, { content: "Thread must be a Discord thread id.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (i.options.getString("mode", true) !== "force") {
      await replyToInteraction(i, "Elapsed-time auto recovery is removed. Inspect the thread, then explicitly choose mode:force to recover it.");
      return;
    }
    const result = await this.recoverChannel(thread, "force", {
      id: i.user.id,
      name: this.interactionSpeakerName(i),
    });
    await replyToInteraction(i, `${result.ok ? "🛠️" : "ℹ️"} ${result.message}`);
  }

  private async cmdCanary(i: ChatInputCommandInteraction): Promise<void> {
    const admins = this.config.SEAM_CONFIG_ADMIN_USER_IDS;
    if (admins && !admins.has(i.user.id)) {
      await replyToInteraction(i, {
        content: "🔒 `/seamadmin canary` is config-admin-only.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!this.canaryRunner) {
      await replyToInteraction(i, {
        content: "The canary is not configured on this deployment.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const target = i.options.getString("target", true);
    if (target !== "staging" && target !== "self") {
      await replyToInteraction(i, {
        content: `Unknown canary target: ${target}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    try {
      const result = await this.canaryRunner(target);
      await replyToInteraction(i, formatCanaryResult(result));
    } catch (error) {
      await replyToInteraction(i,
        `Canary could not start: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async cmdBridgeRestart(i: ChatInputCommandInteraction): Promise<void> {
    const staged = stageRestartSentinel(this.config.DATA_DIR);
    if (!staged.staged) {
      await replyToInteraction(i, {
        content: "A restart request is already pending.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    this.store.recordConfigMutation({
      id: `restart-${randomUUID()}`,
      tier: "operator",
      actorId: i.user.id,
      actorName: this.interactionSpeakerName(i),
      scope: "bot",
      summary: "Staged controller restart",
      beforeJson: JSON.stringify({ pending: false }),
      afterJson: JSON.stringify({ pending: true }),
    });
    await replyToInteraction(i, {
      content: "♻️ Controller restart staged. Running turns will reattach.",
      flags: MessageFlags.Ephemeral,
    });
  }

  /**
   * Cancel this thread's turn (graceful), or escalate via options (#78):
   *   - no opts            → today's cancel (this thread, graceful)
   *   - `force:true`       → today's abort (this thread, escalate to force-kill)
   *   - `scope:all`        → today's kill (killAll, bot-wide)
   * Option bodies stay in cmdAbort / cmdKill so the handlers stay identical.
   */
  private async cmdCancel(i: ChatInputCommandInteraction): Promise<void> {
    const scope = i.options.getString("scope");
    if (scope === "all") return this.cmdKill(i);
    const force = i.options.getBoolean("force") ?? false;
    if (force) return this.cmdAbort(i);
    const record = this.recordFromInteraction(i);
    if (!record) {
      await replyToInteraction(i, { content: "Use inside a thread.", flags: MessageFlags.Ephemeral });
      return;
    }

    const result = await this.cancelChannel({ platform: record.platform, id: record.channelRef });
    if ("error" in result) {
      await replyToInteraction(i,
        `🟡 Cancel requested, but not confirmed: ${result.error instanceof Error ? result.error.message : String(result.error)}. ` +
        "Work may still be running. Use `/seam cancel force:true` to force it.");
      return;
    }
    const { parked, cancelled, outcome, queue } = result;
    await replyToInteraction(i,
      outcome === "idle"
        ? cancelled.cancelled
          ? `🛑 ${cancelled.starting ? "Cancelled the turn while it was still starting." : "Turn cancelled."}${parked ? " Also cancelled the queued prompt." : ""}`
          : parked
          ? this.parkedCancelMessage(parked)
          : queue.state === "wedged"
            ? `No ACP turn is active, but the channel queue has ${queue.queued} durable item(s) without an observed active owner. An admin can inspect it and run \`/seamadmin recover thread:${record.channelRef} mode:force\`.`
            : queue.state === "queued"
              ? `No ACP turn is active, but ${queue.queued} durable item(s) remain queued. Nothing was discarded.`
              : "No active turn."
        : outcome === "unacknowledged"
          ? `🟡 Cancel requested, but not confirmed: the cancel signal did not complete within ${CANCEL_SIGNAL_TIMEOUT_MS / 1000}s. Work may still be running. Use \`/seam cancel force:true\` to force it.${parked ? " Also cancelled the queued prompt." : ""}`
        : `🟡 Cancel sent. If the turn doesn't stop shortly, use \`/seam cancel force:true\` to force it.${
            parked ? " Also cancelled the queued prompt." : ""
          }`
    );
  }

  /** Explicit cancellation clears queued work before signalling the runtime. */
  async cancelChannel(channel: ChannelRef) {
    const record = this.router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id,
      ...(channel.parentId ? { parentRef: channel.parentId } : {}), cwd: this.config.REPOS_ROOT });
    const parked = await this.clearParkedForChannel(record.channelRef, undefined, record.platform);
    const cancelled = await this.clearTurnMarkersForChannel(record.channelRef, "cancelled", { platform: record.platform });
    let outcome: Awaited<ReturnType<SessionRouter["abortTurn"]>>;
    try {
      outcome = await this.router.abortTurn(record.id, { force: false });
    } catch (error) {
      return { parked, cancelled, error };
    }
    return { parked, cancelled, outcome, queue: this.inspectChannelQueue(record.channelRef) };
  }

  /** Escalating: cancel first, and if the turn is still running after a short
   *  grace period (a hung turn ignoring the cancel), force-kill the agent
   *  process. The acpSessionId is preserved so the next message resumes cleanly. */
  private async cmdAbort(i: ChatInputCommandInteraction): Promise<void> {
    const record = this.recordFromInteraction(i);
    if (!record) {
      await replyToInteraction(i, { content: "Use inside a thread.", flags: MessageFlags.Ephemeral });
      return;
    }
    const consoleSpeech = this.voiceConsoleSpeechByChannel.get(record.channelRef);
    if (consoleSpeech) await this.voiceConsole?.cancelVisibleTurn(consoleSpeech);
    await this.voiceConsoleControl?.cancelBindingSpeech(record.channelRef).catch((err) =>
      this.logger.warn({ err, channelRef: record.channelRef }, "force cancel binding speech failed")
    );
    const parked = await this.clearParkedForChannel(record.channelRef, undefined, record.platform);
    const cancelled = await this.clearTurnMarkersForChannel(record.channelRef, "cancelled", { platform: record.platform });
    if (!this.router.hasRuntime(record.id)) {
      const queue = this.inspectChannelQueue(record.channelRef);
      await replyToInteraction(i, {
        content: cancelled.cancelled
          ? `🛑 ${cancelled.starting ? "Cancelled the turn while it was still starting." : "Turn cancelled."}${parked ? " Also cancelled the queued prompt." : ""}`
          : parked
          ? this.parkedCancelMessage(parked)
          : queue.state === "wedged"
            ? `No ACP runtime is active, but the channel queue has ${queue.queued} durable item(s) without an observed active owner. Force-cancel cannot discard them; an admin can inspect it and use \`/seamadmin recover thread:${record.channelRef} mode:force\`.`
            : queue.state === "queued"
              ? `No ACP runtime is active; ${queue.queued} durable item(s) remain queued.`
              : "No active turn.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const outcome = await this.router.abortTurn(record.id, { force: true });
    const parkedNote = parked ? ` ${this.parkedCancelMessage(parked)}` : "";
    await replyToInteraction(i,
      outcome === "idle"
        ? cancelled.cancelled
          ? `🛑 ${cancelled.starting ? "Cancelled the turn while it was still starting." : "Turn cancelled."}${parkedNote}`
          : parked
          ? this.parkedCancelMessage(parked)
          : "No active turn."
        : outcome === "killed"
          ? `🔪 Turn was hung — force-killed the agent. Your next message resumes the session.${parkedNote}`
          : `🛑 Active turn aborted.${parkedNote}`
    );
  }

  /** Nuclear: force-kill EVERY active agent session the bot is running,
   *  INCLUDING this thread — a slash command isn't an LLM turn, so it runs even
   *  when the current thread's turn is wedged, and that wedged turn is usually
   *  exactly what you're trying to kill. Session ids are preserved, so every
   *  killed session resumes cleanly on its next message. */
  private async cmdKill(i: ChatInputCommandInteraction): Promise<void> {

    await Promise.all(
      [...this.voiceConsoleSpeechByChannel.values()].map((handle) =>
        this.voiceConsole?.cancelVisibleTurn(handle)
      )
    );
    await this.voiceConsoleControl?.stopAllForGlobalCancel("global cancel");
    // #89 D8: drop parked rows BEFORE killing so turn-end fire cannot run them.
    const parked = await this.clearAllParked();
    // #76: command-layer clear of EVERY marker (killAll → invalidate →
    // dispose). Involuntary deaths (onDead, SIGTERM) do not take this path.
    await this.clearAllTurnMarkers("cancelled");
    const killed = await this.router.killAll();
    const parkedNote =
      parked.length === 0
        ? ""
        : ` Also cleared ${parked.length} parked prompt${parked.length === 1 ? "" : "s"}.`;
    await replyToInteraction(i,
      killed === 0
        ? parked.length === 0
          ? "No active sessions to kill."
          : `📥 Cleared ${parked.length} parked prompt${parked.length === 1 ? "" : "s"} waiting for offline hosts.`
        : `🔪 Force-killed ${killed} active session(s) — including this thread. Each resumes on its next message.${parkedNote}`
    );
  }

  /**
   * Command-layer marker clear for one thread. Writes the terminal state
   * BEFORE removing the live marker / running spec (writeDone ordering).
   * Must NOT be called from dispose()/invalidate()/onDead.
   */
  private async clearTurnMarkersForChannel(
    channelRef: string,
    status: "cancelled",
    opts?: { preserveDispatch?: boolean; cancelLiveOnly?: boolean; platform?: string }
  ): Promise<{ cancelled: boolean; starting: boolean }> {
    let cancelled = false;
    let starting = false;
    const platform = opts?.platform ?? this.platformForChannel(channelRef);
    const markerId = this.liveTurnByChannel.get(channelRef);
    const markerAttempt = markerId ? this.store.turnAttempts.get(markerId) : undefined;
    const liveId = markerAttempt && this.platformForAttempt(markerAttempt) !== platform ? undefined : markerId;
    const liveDispatchId = this.activeLiveDispatch.get(this.queueChannelRef(channelRef, platform));
    if (opts?.cancelLiveOnly) {
      const attemptId = liveDispatchId ?? liveId;
      if (attemptId) {
        const attempt = this.store.turnAttempts.get(attemptId);
        cancelled = this.store.turnAttempts.cancel(attemptId);
        starting = cancelled && attempt?.promptStarted === false;
      }
    } else if (!opts?.preserveDispatch) {
      for (const state of ["active", "suspended"] as const) {
        for (const a of this.store.turnAttempts.list(state)) {
          // A normal user turn replaces the active live schedule, not an
          // independent isolated occurrence or a schedule still queued behind it.
          if (a.source === "schedule" && (a.spec.session === "isolated" || this.liveTurnByChannel.get(channelRef) !== a.id)) continue;
          if (a.spec.target === channelRef && this.platformForAttempt(a) === platform && this.store.turnAttempts.cancel(a.id)) {
            cancelled = true;
            starting ||= !a.promptStarted;
          }
        }
      }
    }
    if (!opts?.cancelLiveOnly && !opts?.preserveDispatch && this.store.cancelUnstartedUserBatches(platform, channelRef)) {
      cancelled = true;
      starting = true;
    }
    const now = new Date().toISOString();
    if (liveId) this.liveTurnByChannel.delete(channelRef);
    const markers = await this.liveTurnInventory();
    for (const m of markers) {
      if ((m.channelRef !== channelRef && m.id !== liveId) || (this.store.get(m.sessionRecordId)?.platform ?? this.platformForChannel(m.channelRef)) !== platform) continue;
      if (opts?.preserveDispatch && m.inboundMessageId && this.store.turnAttempts.get(m.id)) continue;
      await finishLiveTurn(this.config.DATA_DIR, {
        id: m.id,
        status,
        channelRef: m.channelRef,
        finishedUtc: now,
        reason: "cancelled by operator",
      }).catch((err) =>
        this.logger.warn({ err, id: m.id }, "live-turn marker cancel failed")
      );
      if (!this.store.turnAttempts.get(m.id)) cancelled = true;
    }
    if (opts?.cancelLiveOnly && liveDispatchId) {
      const settled = await this.dispatchWatcher
        ?.cancelRunning({ id: liveDispatchId })
        .catch((err) =>
          this.logger.warn({ err, channelRef, dispatch: liveDispatchId }, "active dispatch cancellation failed")
        );
      cancelled = Boolean(settled?.length) || cancelled;
    } else if (!opts?.preserveDispatch) {
      const settled = await this.dispatchWatcher
        ?.cancelRunning({ target: this.queueChannelRef(channelRef, platform) })
        .catch((err) =>
          this.logger.warn({ err, channelRef }, "dispatch cancelRunning failed")
        );
      cancelled = Boolean(settled?.length) || cancelled;
    }
    return { cancelled, starting };
  }

  /** `/seam cancel scope:all` — finalize every live marker and running spec. */
  private async clearAllTurnMarkers(status: "cancelled"): Promise<void> {
    for (const state of ["active", "suspended"] as const) {
      for (const a of this.store.turnAttempts.list(state)) this.store.turnAttempts.cancel(a.id);
    }
    const now = new Date().toISOString();
    this.liveTurnByChannel.clear();
    const markers = await this.liveTurnInventory();
    for (const m of markers) {
      await finishLiveTurn(this.config.DATA_DIR, {
        id: m.id,
        status,
        channelRef: m.channelRef,
        finishedUtc: now,
        reason: "cancelled by operator (scope:all)",
      }).catch((err) =>
        this.logger.warn({ err, id: m.id }, "live-turn marker cancel-all failed")
      );
    }
    await this.dispatchWatcher?.cancelRunning().catch((err) =>
      this.logger.warn({ err }, "dispatch cancelRunning (all) failed")
    );
  }

  private async checkResumePreconditions(target: ChannelRef, onLookupFailure?: (err: unknown) => void): Promise<ResumePrecondition> {
    if (typeof this.adapter.getThreadLiveState !== "function") return "ok";
    try {
      const state = await this.adapter.getThreadLiveState(target);
      if (state === undefined) return "deleted";
      if (state.locked) return "locked";
      if (state.archived) return "archived";
      return "ok";
    } catch (err) {
      this.logger.warn({ err, target }, "resume target lookup failed; work retained");
      onLookupFailure?.(err);
      return "unreachable";
    }
  }

  private resumeLookupFailure(err: unknown): string {
    return `target lookup failed temporarily: ${err instanceof Error ? err.message : String(err)}`;
  }

  private indexResumeLookupFailure(attempt: TurnAttempt): void {
    const failure = attempt.resumeLookupFailure;
    if (!failure?.waiting || Date.now() - Date.parse(failure.firstFailedUtc) >= 15 * 60_000) return;
    const retries = this.resumeLookupRetries ??= new Map();
    if (retries.get(attempt.id)?.generation !== attempt.generation) {
      const next = { generation: attempt.generation, nextCheck: Date.now() + 60_000,
        expiresAt: Date.parse(failure.firstFailedUtc) + 15 * 60_000 };
      retries.set(attempt.id, Object.assign(retries.get(attempt.id) ?? next, next));
    }
  }

  private loadResumeLookupRetries(): void {
    if (this.resumeLookupRetriesLoaded) return;
    this.resumeLookupRetriesLoaded = true;
    for (const attempt of this.store.turnAttempts.listResumeLookupFailures()) this.indexResumeLookupFailure(attempt);
  }

  private recordAutomaticResumeLookupFailure(attempt: TurnAttempt, err: unknown): void {
    const failure = this.store.turnAttempts.recordResumeLookupFailure(attempt, this.resumeLookupFailure(err));
    if (failure) this.indexResumeLookupFailure({ ...attempt, resumeLookupFailure: failure });
  }

  private checkAutomaticResumePreconditions(attempt: TurnAttempt, target: ChannelRef): Promise<ResumePrecondition> {
    return this.checkResumePreconditions(target, err => this.recordAutomaticResumeLookupFailure(attempt, err));
  }

  /** No lookup work means no SQL or platform calls on the reconciliation tick. */
  private retryResumeLookups(): void {
    if (this.restartCutoff || this.config.SEAM_TURN_RESUME_ENABLED !== true || !this.resumeLookupRetries?.size) return;
    for (const [id, retry] of this.resumeLookupRetries) {
      if (Date.now() >= retry.expiresAt) {
        if (retry.running) {
          const attempt = this.store.turnAttempts.get(id);
          if (attempt?.source === "schedule" && attempt.state === "active"
            && attempt.generation === retry.generation && attempt.ownerBoot === this.attemptBoot
            && attempt.resumeLookupFailure?.waiting) {
            this.store.turnAttempts.markStalled(id, attempt.resumeLookupFailure.cause);
          }
        }
        this.resumeLookupRetries.delete(id);
        continue;
      }
      if (retry.running || Date.now() < retry.nextCheck) continue;
      retry.nextCheck = Date.now() + 60_000;
      retry.running = true;
      this.trackContinuation(this.retryResumeLookup(id, retry).catch(err => {
        this.logger.warn({ err, attempt: id }, "automatic resume lookup check failed");
      }).finally(() => { retry.running = false; }));
    }
  }

  private async retryResumeLookup(id: string, retry: { generation: number; expiresAt: number }): Promise<void> {
    const attempt = this.store.turnAttempts.get(id);
    const failure = attempt?.resumeLookupFailure;
    if (!attempt || attempt.state !== "suspended" || attempt.generation !== retry.generation
      || !failure?.waiting || isAwaitingReauth(attempt.stalledReason)
      || (attempt.stalledReason !== failure.reason && attempt.stalledReason !== failure.cause)) {
      this.resumeLookupRetries?.delete(id);
      return;
    }
    // Schedules own target selection and archived-thread policy in their executor.
    if (attempt.source === "schedule") {
      const refusal = await this.continueSuspendedTurn(id, false);
      if (refusal) this.logger.info({ attempt: id, refusal }, "lookup retry remains suspended");
      return;
    }
    let lookupError: unknown;
    const pre = await this.checkResumePreconditions(
      { platform: this.platformForAttempt(attempt), id: attempt.spec.target }, err => { lookupError = err; });
    if (this.restartCutoff || this.config.SEAM_TURN_RESUME_ENABLED !== true || Date.now() >= retry.expiresAt) return;
    const current = this.store.turnAttempts.get(id);
    if (!current || current.state !== "suspended" || current.generation !== attempt.generation
      || current.ownerBoot !== attempt.ownerBoot || !current.resumeLookupFailure?.waiting
      || (current.stalledReason !== failure.reason && current.stalledReason !== failure.cause)) {
      this.resumeLookupRetries?.delete(id);
      return;
    }
    if (pre === "unreachable") { this.recordAutomaticResumeLookupFailure(current, lookupError); return; }
    this.store.turnAttempts.resolveResumeLookupFailure(current);
    this.resumeLookupRetries?.delete(id);
    if (pre !== "ok") {
      if (current.source === "inbound" && !current.remoteRecovery
        && (!current.stalledReason || current.stalledReason.startsWith(REAUTH_COMPLETED_PREFIX))) {
        this.store.turnAttempts.markStalled(id, `not resumed after a restart (${pre})`);
      }
      await this.notifyParkedTurn(this.store.turnAttempts.get(id) ?? current);
      return;
    }
    const refusal = await this.continueSuspendedTurn(id, false);
    if (refusal) this.logger.info({ attempt: id, refusal }, "lookup recovered; continuation remains suspended");
  }

  private async postResumeNotice(channelRef: string, text: string, deliveryChannel?: ChannelRef): Promise<void> {
    try {
      await this.adapter.sendMessage?.(
        deliveryChannel ?? { platform: this.platformForChannel(channelRef), id: channelRef },
        text
      );
    } catch (err) {
      this.logger.warn({ err, channelRef }, "resume notice failed");
    }
  }

  private async abandonLiveMarker(marker: LiveTurnMarker, reason: string): Promise<void> {
    if (marker.scheduleOccurrenceId) {
      if (this.store.turnAttempts.cancel(marker.scheduleOccurrenceId, reason)) this.store.scheduledOccurrences.settle(marker.scheduleOccurrenceId);
    }
    if (marker.inboundMessageId) {
      this.store.turnAttempts.cancel(marker.id, reason);
      this.store.settleInboundExecution(marker.inboundMessageId);
    }
    const maxAge =
      this.config.SEAM_TURN_RESUME_MAX_AGE_SECONDS ?? TURN_RESUME_MAX_AGE_SECONDS;
    await finishLiveTurn(this.config.DATA_DIR, {
      id: marker.id,
      status: "abandoned",
      channelRef: marker.channelRef,
      finishedUtc: new Date().toISOString(),
      reason,
    });
    if (reason !== "thread deleted") {
      await this.postResumeNotice(marker.channelRef, abandonedNotice(reason, maxAge));
    }
    this.logger.info({ id: marker.id, reason, channel: marker.channelRef }, "live-turn abandoned");
  }

  private async abandonDispatchSpec(spec: { id: string; target: string }, reason: string): Promise<void> {
    const maxAge =
      this.config.SEAM_TURN_RESUME_MAX_AGE_SECONDS ?? TURN_RESUME_MAX_AGE_SECONDS;
    await this.dispatchWatcher?.abandonRunning(spec.id, reason);
    try {
      this.store.updateDelegationStatus(spec.id, "abandoned");
    } catch {
      /* best-effort */
    }
    if (reason !== "thread deleted") {
      await this.postResumeNotice(spec.target, abandonedNotice(reason, maxAge));
    }
    this.logger.info({ id: spec.id, reason, target: spec.target }, "dispatch resume abandoned");
  }

  /**
   * Re-fire an interrupted live human turn. Copies the live branch of
   * `runScheduledPromptInner`: synthetic IncomingMessage → queueOnChannel →
   * handleIncomingMessageInner, abort detected via channelGenerations.
   * Does NOT use handleIncomingMessage (would bump generation / pre-empt)
   * and does NOT use injectTurn (captures instead of streaming).
   */
  private async refireLiveTurn(marker: LiveTurnMarker): Promise<void> {
    const channel: ChannelRef = {
      platform: this.platformForChannel(marker.channelRef),
      id: marker.channelRef,
      ...(marker.parentRef ? { parentId: marker.parentRef } : {}),
    };
    const render = await this.processRestartRender(this.liveRestartSource(marker));
    this.stagedRecovery.set(marker.channelRef, render);
    try {
      await this.adapter.sendMessage?.(channel, render.note);
    } catch (err) {
      this.logger.warn({ err, id: marker.id }, "live-turn resume announce failed");
    }
    const synthetic: IncomingMessage = {
      channel,
      authorId: marker.authorId ?? "system",
      authorIsBot: false,
      text: render.prompt,
    };
    this.pendingLiveResume.set(marker.channelRef, marker);
    try {
      await this.queueOnChannel(marker.channelRef, async (fence) => {
        const genAtStart = this.channelGenerations.get(this.queueChannelRef(marker.channelRef)) ?? 0;
        await this.handleIncomingMessageInner(synthetic, fence);
        const aborted =
          (this.channelGenerations.get(this.queueChannelRef(marker.channelRef)) ?? 0) > genAtStart;
        if (aborted) {
          this.logger.info({ id: marker.id }, "live-turn resume aborted by user");
        }
      });
    } catch (err) {
      this.pendingLiveResume.delete(marker.channelRef);
      this.logger.warn({ err, id: marker.id }, "live-turn resume failed");
    } finally {
      this.stagedRecovery.delete(marker.channelRef);
    }
  }

  /** Pre-claim attempt when this marker has one; otherwise the session directory. */
  private liveRestartSource(marker: LiveTurnMarker): RecoveryAttemptSource {
    const attempt = this.store.turnAttempts.get(marker.id);
    if (attempt) return attempt;
    const record = this.store.get(marker.sessionRecordId);
    return {
      promptStarted: true,
      location: marker.location,
      spec: record?.repoPath ? { cwd: record.repoPath } : undefined,
    };
  }

  /** Only local sessions inherit this checkout's default-branch facts. */
  private async processRestartRender(source: RecoveryAttemptSource): Promise<RecoveryRender> {
    const facts = recoveryFactsFromAttempt(source);
    if (facts.cwd && isLocalLocation(facts.location)) {
      const head = await readDefaultBranchHead(facts.cwd);
      if (head) facts.defaultBranch = head;
    }
    return recoveryStory(facts);
  }

  private recoverActiveRemoteTurn(attempt: TurnAttempt, error: unknown): boolean {
    const kind = readErrorClassification(error)?.errorKind;
    if (kind !== "agent_exit" && kind !== "host_oom" && kind !== "connection_closed") return false;
    const current = this.store.turnAttempts.get(attempt.id);
    if (this.restartCutoff || !current?.promptStarted || !current.remoteRecovery
      || !this.store.turnAttempts.isCurrent(attempt)) return false;
    if (!this.store.turnAttempts.suspend(attempt.id, this.attemptBoot)) return false;
    this.logger.warn({ err: error, attempt: attempt.id, location: current.remoteRecovery.location,
      slot: current.remoteRecovery.slot }, "active turn lost its child; recovering the recorded session");
    void this.adoptRemoteRecovery(this.store.turnAttempts.get(attempt.id)!).catch(err =>
      this.logger.warn({ err, attempt: attempt.id }, "active remote recovery adoption deferred"));
    return true;
  }

  private async adoptRemoteRecovery(attempt: TurnAttempt): Promise<boolean> {
    if (!attempt.remoteRecovery) return false;
    if (await this.handBackReauthRecovery(attempt)) return true;
    if (this.adoptingRemoteResults.has(attempt.id)) return true;
    if (attempt.spec.session !== "live" && !this.bridgeHub?.muxFor(attempt.remoteRecovery.location)) {
      return this.adoptRemoteRecoveryOwned(attempt);
    }

    this.adoptingRemoteResults.add(attempt.id);
    const run = () => this.adoptRemoteRecoveryOwned(attempt);
    if (attempt.spec.session === "live") {
      void this.queueOnChannel(this.queueChannelRef(attempt.spec.target, this.platformForAttempt(attempt)), async (fence) => {
        while (!this.restartCutoff) {
          const current = this.store.turnAttempts.get(attempt.id);
          if (!current || current.state !== "suspended" || current.generation !== attempt.generation) return;
          if (!current.remoteRecovery) {
            if (current.stalledReason?.startsWith(REAUTH_COMPLETED_PREFIX)
              || isAwaitingReauth(current.stalledReason)) return;
            // Continue at the admission already held, ahead of queued successors.
            await this.requestLostRemoteContinuation(current, attempt.remoteRecovery!, fence);
            const next = this.store.turnAttempts.get(attempt.id);
            if (next?.state !== "suspended" || !next.remoteRecovery) return;
            attempt = next;
            continue;
          }
          await this.adoptRemoteRecoveryOwned(current);
          const next = this.store.turnAttempts.get(attempt.id);
          if (next?.state !== "suspended" || this.restartCutoff) return;
          if (!next.remoteRecovery) continue;
          await new Promise<void>(resolve => this.deferRemoteRecoveryAdoption(next, resolve));
        }
      }, {
        lastActivityAt: () => {
          const record = this.recordForChannel(attempt.spec.target, this.platformForAttempt(attempt));
          const runtime = record && this.router.getRuntime(record.id);
          const observed = this.bridgeHub?.slotHealthFor?.(attempt.remoteRecovery!.location)
            ?.find(row => row.slot === attempt.remoteRecovery!.slot)?.recovery;
          return Math.max(...[
            Date.parse(attempt.remoteRecovery!.delegatedUtc),
            record ? Date.parse(record.updatedUtc) : NaN,
            runtime?.lastActivityAtMs ?? NaN,
            isRemoteRecoverySnapshot(observed) && observed.submissionId === attempt.remoteRecovery!.submissionId
              ? Date.parse(observed.updatedUtc) : NaN,
          ].filter(Number.isFinite));
        },
        onWatchdog: async error => {
          let cause = `${error.message}; the bridge owner has not reported a terminal result. `
            + "The outcome is unknown; the session and its owner are retained.";
          const binding = attempt.remoteRecovery!;
          const mux = this.bridgeHub?.muxFor(binding.location);
          try {
            if (mux) await mux.sendCmd("reconcileRung1Recovery", {
              slot: binding.slot, submissionId: binding.submissionId, acpSessionId: binding.acpSessionId,
            });
          } catch (err) {
            cause += ` Checking the owner failed: ${err instanceof Error ? err.message : String(err)}`;
          }
          await this.observeRemoteRecoveryStall(attempt, cause);
        },
      }).catch((err) => {
        this.logger.warn({ err, attempt: attempt.id }, "remote recovery queue ownership failed");
      }).finally(() => {
        this.adoptingRemoteResults.delete(attempt.id);
      });
      return true;
    }
    // The bridge keeps working; its terminal result must not hold boot admission.
    this.trackContinuation(run().then(() => undefined).catch(err => {
      this.logger.warn({ err, attempt: attempt.id }, "isolated recovery adoption failed; bridge owner retained");
    }).finally(() => {
      this.adoptingRemoteResults.delete(attempt.id);
    }));
    return true;
  }

  private async observeRemoteRecoveryStall(attempt: TurnAttempt, cause: string): Promise<void> {
    if (this.restartCutoff) return;
    const current = this.store.turnAttempts.get(attempt.id);
    if (!current || current.state !== "suspended" || current.generation !== attempt.generation
      || current.remoteRecovery?.submissionId !== attempt.remoteRecovery?.submissionId
      || !current.remoteRecovery || isAwaitingReauth(current.stalledReason)) return;
    const changed = this.store.turnAttempts.markStalled(current.id, cause);
    const stalled = this.store.turnAttempts.get(current.id)!;
    if (!changed && stalled.stallNoticeUtc) return;
    this.logger.warn({ attempt: current.id, location: current.remoteRecovery.location,
      slot: current.remoteRecovery.slot, cause }, "bridge-owned turn has an unknown outcome; posting retained actions");
    await this.notifyParkedTurn(stalled);
  }

  /** Adopt the recorded bridge submission; never substitute a local retry. */
  private async adoptRemoteRecoveryOwned(attempt: TurnAttempt): Promise<boolean> {
    const binding = attempt.remoteRecovery;
    if (!binding) return false;
    if (await this.handBackReauthRecovery(attempt)) return true;
    const mux = this.bridgeHub?.muxFor(binding.location);
    if (!mux) {
      this.deferRemoteRecoveryAdoption(attempt);
      this.logger.info({ attempt: attempt.id, location: binding.location },
        "remote recovery retained until its bridge reconnects");
      return true;
    }
    let snapshot;
    try {
      const reply = await mux.sendCmd("listSlots", {}) as { health?: Array<{
        slot?: unknown; alive?: unknown; attached?: unknown; recovery?: unknown; outputAckedThrough?: number;
      }> };
      snapshot = reply.health?.find(row => row.slot === binding.slot
        && isRemoteRecoverySnapshot(row.recovery)
        && row.recovery.submissionId === binding.submissionId
        && row.recovery.acpSessionId === binding.acpSessionId
        && (row.alive === true || row.recovery.phase === "succeeded" || row.recovery.phase === "exhausted")) as {
          recovery: import("@seam/adapters").RemoteRecoverySnapshot;
          alive?: boolean;
          attached?: boolean;
          outputAckedThrough?: number;
          session?: { agentId: string };
        } | undefined;
    } catch (err) {
      this.deferRemoteRecoveryAdoption(attempt);
      this.logger.warn({ err, attempt: attempt.id, location: binding.location },
        "remote recovery snapshot unavailable; attempt retained without resubmission");
      return true;
    }
    if (!snapshot) {
      await this.reconcileRemoteRecoveries();
      const retained = this.store.turnAttempts.get(attempt.id);
      if (retained?.state === "suspended" && retained.remoteRecovery) this.deferRemoteRecoveryAdoption(retained);
      return true;
    }
    if (snapshot.alive === true && snapshot.attached === false) {
      this.deferRemoteRecoveryAdoption(attempt);
      return true;
    }

    let child;
    let recoveryRuntime: AgentRuntime | undefined;
    let recoveryRecord: SessionRecord | undefined;
    try {
      if (attempt.spec.session === "live") {
        recoveryRecord = this.recordForChannel(attempt.spec.target, this.platformForAttempt(attempt)) ?? undefined;
        if (!recoveryRecord) throw new Error("the recovered thread session no longer exists");
        const cached = this.router.getRuntime(recoveryRecord.id);
        if (cached?.getSlot() === binding.slot && cached.getSessionInfo()?.sessionId === binding.acpSessionId) {
          // Transfer this controller's failed invocation, not the bridge's work.
          await cached.detach();
          this.router.releaseRecoveryRuntime(recoveryRecord.id, cached);
        }
      }
      child = mux.adopt(binding.slot, {
        allowAppTraffic: true,
        ...(Number.isSafeInteger(snapshot.outputAckedThrough)
          ? { afterSeq: snapshot.outputAckedThrough }
          : {}),
      });
      if (recoveryRecord) {
        recoveryRuntime = this.router.adoptRecoveryRuntime(
          recoveryRecord,
          child,
          binding.acpSessionId,
          undefined,
          binding.submissionId,
          binding.location,
          snapshot.session?.agentId,
        );
      } else {
        const identity = parseExecutionIdentity(attempt.identity)!;
        const profile = this.router.getProfile(identity.agent, binding.location, true)!;
        const platform = this.platformForAttempt(attempt);
        const source = this.recordForChannel(attempt.spec.target, platform);
        const record: SessionRecord = {
          id: source?.id ?? makeSessionId(platform, attempt.spec.target),
          platform,
          channelRef: attempt.spec.target, parentRef: source?.parentRef ?? null,
          agentId: identity.agent, acpSessionId: binding.acpSessionId, repoPath: identity.cwd,
          configJson: identity.config, createdUtc: attempt.spec.createdUtc ?? binding.delegatedUtc,
          updatedUtc: binding.delegatedUtc,
        };
        recoveryRuntime = new AgentRuntime({ profile, logger: this.logger.child({ attempt: attempt.id }),
          ...this.router.recoveryClientOptions(record), bridgeHealth: mux, spawnFn: () => child! });
        recoveryRuntime.modelOverride = identity.model;
        recoveryRuntime.effortOverride = identity.effort || undefined;
        recoveryRuntime.attachRecovery(child, binding.acpSessionId, undefined, Date.parse(binding.delegatedUtc));
      }
    } catch (err) {
      child?.detach();
      this.deferRemoteRecoveryAdoption(attempt);
      this.logger.warn({ err, attempt: attempt.id, location: binding.location },
        "bridge recovery rebind unavailable; waiting without ending its work");
      return true;
    }

    const target: ChannelRef = { platform: this.platformForAttempt(attempt), id: attempt.spec.target };
    const recordedStream = attempt.deliveryPayload?.kind === "messages" && attempt.deliveryPayload.stream
      ? attempt.deliveryPayload : undefined;
    const adoptedChunks: string[] = [...(recordedStream?.texts ?? [])];
    const recordedChunks = [...adoptedChunks];
    let adoptedText = "";
    let collectOnly = false;
    let adoptedRenderer: StreamingMessageRenderer | undefined;
    const adoptedPanel = this.attemptStatusPanel(attempt);
    if (adoptedPanel) this.attemptStatusPanels.set(attempt.id, adoptedPanel);
    if (recoveryRuntime && recoveryRecord) {
      let fenceCounter = 0;
      adoptedRenderer = new StreamingMessageRenderer(
        async (text) => {
          if (collectOnly) this.store.turnAttempts.prepareStreamDelivery(attempt,
            this.deliveryForChannel(target, attempt.source === "inbound" ? attempt.id.slice("inbound-".length) : undefined).channel.id, text, adoptedChunks.length);
          else await this.sendStreamAttemptText(attempt, target, text, adoptedChunks.length);
          const payload = this.store.turnAttempts.get(attempt.id)?.deliveryPayload;
          if (payload?.kind === "messages") adoptedChunks.splice(0, adoptedChunks.length, ...payload.texts);
          if (collectOnly) return;
          const current = this.store.get(recoveryRecord!.id);
          if (current) this.store.upsert({ ...current, updatedUtc: new Date().toISOString() });
        },
        {
          logger: this.logger.child({ thread: target.id, turn: attempt.id }),
          handleFence: async (fence, notice) => {
            fenceCounter += 1;
            await this.emitClosedFence(target, fence, fenceCounter, {
              turnOrigin: attempt.spec,
              notice,
            });
            return true;
          },
        }
      );
      const renderer = adoptedRenderer;
      recoveryRuntime.onEvent(async (event) => {
        adoptedPanel?.handleEvent(event);
        switch (event.kind) {
          case "notice":
            if (event.severity === "error") await this.adapter.sendMessage(target, `❗ ${formatAgentNotice(event)}`);
            return;
          case "agent-text":
            adoptedText += event.text;
            renderer.feed(event.text);
            return;
          case "tool-start":
            await renderer.flush();
            return;
          case "agent-file":
            await renderer.flush();
            await this.sendAgentFile(target, event);
            return;
          case "recovery":
            await this.adapter.sendMessage(target, event.message);
            return;
          case "cwd-fallback":
          case "tool-update":
          case "agent-thought":
          case "agent-state":
          case "model-changed":
          case "mode-changed":
          case "usage-update":
          case "config-options":
          case "submission-evidence":
          case "agy-stdout-fallback":
          case "error":
            return;
        }
      });
    }
    if (recoveryRuntime && !recoveryRecord) {
      recoveryRuntime.onEvent(async event => {
        if (event.kind === "notice" && event.severity === "error") {
          await this.adapter.sendMessage(target, `❗ ${formatAgentNotice(event)}`);
        } else if (event.kind === "agent-file") await this.sendAgentFile(target, event);
      });
    }
    this.remoteAdoptionWaiters.get(attempt.id)?.();
    this.remoteAdoptionWaiters.delete(attempt.id);
    let settle!: () => void;
    let settled = false;
    const hangAbort = new AbortController();
    let unsubscribeSettled = () => {};
    const completion = new Promise<void>((resolve) => { settle = resolve; });
    const finishAdoption = (retainChild = false): void => {
      if (settled) return;
      settled = true;
      hangAbort.abort();
      unsubscribeSettled();
      const latest = this.store.turnAttempts.get(attempt.id);
      const projection = latest?.state === "cancelled" && latest.generation === attempt.generation
        ? projectAttemptCard(latest, attempt) : null;
      // Cancellation wins before result adoption; settle this generation's card.
      const cardSettlement = adoptedPanel && projection
        ? this.awaitBoundedDispatchSettlement(attempt.id, "status-card-settle",
            adoptedPanel.finalize(projection.state, projection.action))
        : undefined;
      adoptedPanel?.stop();
      if (this.attemptStatusPanels.get(attempt.id) === adoptedPanel) this.attemptStatusPanels.delete(attempt.id);
      const retained = recoveryRuntime && recoveryRecord
        && this.router.releaseRecoveryRuntime(recoveryRecord.id, recoveryRuntime, retainChild);
      if (recoveryRuntime && !recoveryRecord) recoveryRuntime.releaseRecovery();
      this.remoteAdoptionFinishers.delete(attempt.id);
      if (!retained) child.detach();
      if (cardSettlement) this.trackContinuation(cardSettlement.then(() => settle()));
      else settle();
    };
    this.remoteAdoptionFinishers.set(attempt.id, finishAdoption);
    unsubscribeSettled = this.store.turnAttempts.onSettled(id => {
      const current = id === attempt.id ? this.store.turnAttempts.get(id) : undefined;
      if (current?.state !== "cancelled" || current.generation !== attempt.generation) return;
      // Explicit cancellation ends the owned slot and releases this FIFO waiter.
      void this.stopLingeringSlot(binding.location, binding.slot).finally(() => finishAdoption());
    });

    const finalize = async (result: RemoteRecoveryResult): Promise<void> => {
      if (result.submissionId !== binding.submissionId
        || result.acpSessionId !== binding.acpSessionId) return;
      const current = this.store.turnAttempts.get(attempt.id);
      if (!current || current.state !== "suspended"
        || current.generation !== attempt.generation
        || current.remoteRecovery?.submissionId !== binding.submissionId) return;
      if (result.status === "failed" && result.errorKind === "connection_closed") {
        // The agent process died mid-turn. Its session is intact on disk.
        try { child.kill(); } catch { /* already gone */ }
        const cause = result.error || "the agent process exited before the turn finished";
        if (this.continueLostRemoteTurn(current, cause)) {
          void this.postResumeNotice(current.spec.target,
            `⚠️ ${cause}\nContinuing the interrupted turn in its recorded session.`, target);
        }
        return;
      }
      if (recoveryRuntime) {
        // The result frame can arrive before the ACP reader queues preceding stdout.
        await new Promise<void>((resolve) => setImmediate(resolve));
        await recoveryRuntime.idle();
      }
      if (adoptedRenderer) {
        await adoptedRenderer.whenIdle();
        let through = 0;
        for (const text of recordedChunks) {
          const start = result.text.indexOf(text, through);
          if (start < 0) break;
          through = start + text.length;
        }
        const start = adoptedText ? result.text.indexOf(adoptedText, through) : through;
        if (start >= 0) through = start + adoptedText.length;
        const unseen = result.text.slice(through);
        if (unseen) adoptedRenderer.feed(!adoptedText && recordedChunks.length === 0 && binding.modelFallbackNotice
          ? `${binding.modelFallbackNotice}\n\n${unseen}` : unseen);
        collectOnly = true;
        await adoptedRenderer.finalize();
      }
      const failed = result.status === "failed";
      // Keep the model notice recorded before restart with its recovered result.
      const output = agentChoiceOutput(binding.modelFallbackNotice
        ? `${binding.modelFallbackNotice}\n\n${result.text}` : result.text, current.spec);
      const error = failed
        ? result.error ?? `remote rung-1 recovery exhausted (${result.errorKind ?? "unclassified"})`
        : undefined;
      const outcome: DispatchResult = {
        id: current.id,
        target: current.spec.target,
        status: failed ? "failed" : "completed",
        output,
        stopReason: result.stopReason,
        ...(error ? { error, workerError: error } : {}),
        workerStatus: failed ? "failed" : "completed",
        kind: current.spec.kind,
        returnTo: current.spec.returnTo,
        reportBack: current.spec.reportBack,
        chainId: current.spec.chainId,
        correlationId: current.spec.correlationId,
        finishedUtc: result.finishedUtc,
      };
      if (!this.store.turnAttempts.adoptRemoteResult(current, result, outcome)) return;
      const identity = parseExecutionIdentity(current.identity);
      if (identity) this.plugins.turnActivity.emit({ type: "turn-completed", turnId: current.id, timestampMs: Date.now(),
        binding: { agentId: identity.agent, location: identity.location, account: identity.agent, ...(recoveryRecord ? { sessionId: recoveryRecord.id } : {}) } });

      const completed = this.store.turnAttempts.get(current.id);
      if (!completed?.outcome) return;
      let delivery: DurableDeliveryPayload | null | undefined;
      if (adoptedRenderer) {
        const texts = [...adoptedChunks];
        if (failed) {
          const text = `❌ ${error}`;
          this.store.turnAttempts.prepareStreamDelivery(current,
            this.deliveryForChannel(target, current.source === "inbound" ? current.id.slice("inbound-".length) : undefined).channel.id, text);
          texts.push(text);
        } else if (texts.length === 0 && output.trim() && adoptedRenderer.sentCount === 0) {
          texts.push(...await streamingMessageChunks(output));
        } else if (texts.length === 0 && !output.trim()) {
          texts.push("✅ Done — no output.");
        }
        const payload = this.store.turnAttempts.get(current.id)?.deliveryPayload;
        delivery = texts.length > 0 ? { kind: "messages", texts,
          ...(payload?.kind === "messages" && payload.stream ? { stream: payload.stream } : {}) } : null;
      }
      await this.finishRemoteRecoveryCompletion(current, completed, delivery);
    };
    child.on("remoteRecoveryResult", (result: RemoteRecoveryResult) => {
      if (result.submissionId !== binding.submissionId
        || result.acpSessionId !== binding.acpSessionId) return;
      void finalize(result).catch((err) =>
        this.logger.warn({ err, attempt: attempt.id }, "remote recovery result adoption failed"))
        .finally(() => finishAdoption(true));
    });
    child.on("error", (err) => {
      this.continueLostRemoteTurn(attempt, `replay from the bridge failed (${err instanceof Error ? err.message : String(err)})`);
      finishAdoption();
    });
    child.on("exit", () => {
      // An exit with no result frame: the owner died with the turn unfinished.
      setImmediate(() => {
        if (this.store.turnAttempts.get(attempt.id)?.remoteRecovery) {
          this.continueLostRemoteTurn(attempt, "the slot exited without a result");
        }
        finishAdoption();
      });
    });
    this.logger.info({ attempt: attempt.id, location: binding.location, slot: binding.slot,
      phase: snapshot.recovery.phase, retry: snapshot.recovery.retry },
    "rebound controller to bridge-owned rung-1 recovery");
    if (recoveryRuntime) {
      void recoveryRuntime.watchInFlightHang(hangAbort.signal, async (error, action) => {
        // Reconcile a cached terminal result before acting on a measured hang.
        try {
          await mux.sendCmd("reconcileRung1Recovery", {
            slot: binding.slot, submissionId: binding.submissionId, acpSessionId: binding.acpSessionId,
          });
        } catch (err) {
          await this.observeRemoteRecoveryStall(attempt,
            `${error.message}; checking the bridge owner failed: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        await new Promise<void>(resolve => setImmediate(resolve));
        if (settled || this.restartCutoff) return;
        if (action === "restart") this.continueLostRemoteTurn(attempt, error.message);
        else await this.observeRemoteRecoveryStall(attempt, error.message);
      }).catch(err => this.logger.warn({ err, attempt: attempt.id }, "adopted recovery hang observation unavailable"));
    }
    void this.reconcileRemoteRecoveries().catch(err =>
      this.logger.warn({ err, attempt: attempt.id }, "bridge recovery reconciliation deferred"));
    await completion;
    return true;
  }

  /** The dispatch tick reconciles owners and retries their recorded deliveries. */
  reconcileRemoteRecoveries(): Promise<void> {
    if (this.remoteRecoveryReconciliation) return this.remoteRecoveryReconciliation;
    const run = this.reconcileRemoteRecoveriesInner().then(() => this.retryAdoptedDeliveries())
      .then(async () => {
        if (this.reauthProofBootChecked) return;
        await this.confirmProvenSignins();
        this.reauthProofBootChecked = true;
      })
      .then(() => this.retryResumeLookups())
      .finally(() => { this.remoteRecoveryReconciliation = undefined; });
    this.remoteRecoveryReconciliation = run;
    return run;
  }

  private async reconcileRemoteRecoveriesInner(): Promise<void> {
    const attempts = this.store.turnAttempts.list("suspended").filter(attempt => attempt.remoteRecovery);
    const locations = new Set(attempts.map(attempt => attempt.remoteRecovery!.location));
    await Promise.all([...locations].map(async location => {
      const mux = this.bridgeHub?.muxFor(location);
      if (!mux) return;
      try {
        const reply = await mux.sendCmd("listSlots", {}) as { health?: Array<{
          slot: number; alive?: boolean; attached?: boolean; recovery?: unknown; orphanReason?: string;
        }> };
        if (!Array.isArray(reply.health)) return;
        for (const attempt of attempts.filter(row => row.remoteRecovery!.location === location)) {
          const current = this.store.turnAttempts.get(attempt.id);
          if (!current || current.state !== "suspended" || current.generation !== attempt.generation) continue;
          if (await this.handBackReauthRecovery(current)) continue;
          const binding = attempt.remoteRecovery!;
          const row = reply.health.find(row => row.slot === binding.slot);
          const snapshot = isRemoteRecoverySnapshot(row?.recovery) ? row.recovery : undefined;
          const terminal = snapshot && snapshot.submissionId === binding.submissionId
            && snapshot.acpSessionId === binding.acpSessionId
            && (snapshot.phase === "succeeded" || snapshot.phase === "exhausted");
          if ((!row || row.alive === false) && !terminal) {
            this.continueLostRemoteTurn(current, !row
              ? `bridge slot ${binding.slot} on ${location} no longer exists`
              : `bridge slot ${binding.slot} on ${location} has no live process${row.orphanReason ? ` (${row.orphanReason})` : ""}`);
            continue;
          }
          if (row?.alive === true && row.attached === false) {
            this.deferRemoteRecoveryAdoption(current);
            continue;
          }
          if (snapshot && (snapshot.submissionId !== binding.submissionId || snapshot.acpSessionId !== binding.acpSessionId)) {
            await this.settleMissingRemoteRecovery(current,
              `bridge slot ${binding.slot} on ${location} no longer owns the recorded submission`);
            continue;
          }
          if (snapshot?.phase === "armed"
            && this.remoteAdoptionFinishers.has(attempt.id)) {
            const result = await mux.sendCmd("reconcileRung1Recovery", {
              slot: binding.slot, submissionId: binding.submissionId, acpSessionId: binding.acpSessionId,
            }) as { state?: string; cause?: unknown; retainChild?: boolean };
            if (result.state === "missing" && typeof result.cause === "string") {
              if (result.retainChild === true) await this.settleMissingRemoteRecovery(current, result.cause, true);
              else this.continueLostRemoteTurn(current, result.cause);
              continue;
            }
          }
          if (snapshot && this.adoptingRemoteResults.has(attempt.id) && this.remoteAdoptionWaiters.has(attempt.id)) {
            this.remoteAdoptionWaiters.get(attempt.id)?.();
          } else if (snapshot && !this.adoptingRemoteResults.has(attempt.id) && !this.remoteAdoptionFinishers.has(attempt.id)) {
            void this.adoptRemoteRecovery(current).catch(err =>
              this.logger.warn({ err, attempt: attempt.id }, "bridge recovery rebind deferred"));
          }
        }
        await this.retireReconciledDeadSlots(location, reply.health);
        const failure = this.remoteRecoveryLogFailures.get(location);
        if (failure) {
          this.remoteRecoveryLogFailures.delete(location);
          this.logger.info({ err: failure.err, location, unavailableMs: Date.now() - failure.sinceMs },
            "bridge recovery reconciliation recovered");
        }
      } catch (err) {
        const now = Date.now();
        const cause = String(err);
        const failure = this.remoteRecoveryLogFailures.get(location);
        // Only logs are throttled; reconciliation still runs on every tick.
        if (!failure || failure.cause !== cause || now - failure.lastLoggedMs >= 60_000) {
          this.remoteRecoveryLogFailures.set(location, {
            cause, err, sinceMs: failure?.sinceMs ?? now, lastLoggedMs: now,
          });
          this.logger.warn({ err, location }, "bridge recovery state unavailable; waiting for reconnect");
        } else {
          failure.err = err;
        }
      }
    }));
  }

  private async retryAdoptedDeliveries(): Promise<void> {
    if (this.restartCutoff) return;
    const pending = this.store.turnAttempts.listUnsettledCompletions();
    const ids = new Set(pending.map(attempt => attempt.id));
    for (const id of this.adoptedDeliveryRetryAfter.keys()) {
      if (!ids.has(id)) this.adoptedDeliveryRetryAfter.delete(id);
    }
    for (const attempt of pending) {
      if (!attempt.remoteRecovery || !attempt.deliveryNonce
        || [...this.dispatchAcquisitions].some(phase => phase.dispatchId === attempt.id)
        || this.adoptingRemoteResults.has(attempt.id) || this.remoteAdoptionFinishers.has(attempt.id)
        || this.liveTurnByChannel.get(attempt.spec.target) === attempt.id
        || this.activeLiveDispatch.get(attempt.spec.target) === attempt.id) continue;
      if (Date.now() < (this.adoptedDeliveryRetryAfter.get(attempt.id) ?? 0)) continue;
      // Back off on the existing tick; the receipt survives a controller restart.
      this.adoptedDeliveryRetryAfter.set(attempt.id, Date.now() + 30_000);
      try {
        const occurrence = attempt.source === "schedule" ? this.store.scheduledOccurrences.get(attempt.id) : null;
        if (occurrence) {
          await this.deliverScheduledCompletion(occurrence, attempt);
        } else {
          const target: ChannelRef = { platform: this.platformForChannel(attempt.spec.target), id: attempt.spec.target };
          if (await this.checkResumePreconditions(target) !== "ok") continue;
          const resolution = await this.recoverRecordedDelivery(attempt, target);
          if (resolution === "deferred") continue;
          if (resolution === "delivered") {
            const record = this.store.getByChannel(target.platform, target.id);
            if (record) this.store.upsert({ ...record, updatedUtc: new Date().toISOString() });
          }
        }
        if (this.store.turnAttempts.isDeliveryDispositionTerminal(attempt.id)) {
          this.adoptedDeliveryRetryAfter.delete(attempt.id);
        }
      } catch (err) {
        this.logger.warn({ err, attempt: attempt.id }, "adopted remote result delivery deferred");
      }
    }
  }

  /** Parked auth failures release ownership, never adopt their terminal result. */
  private async confirmProvenSignins(completedId?: string): Promise<void> {
    if (this.restartCutoff) return;
    const completed = completedId ? this.store.turnAttempts.get(completedId) : undefined;
    const completedIdentity = completed && parseExecutionIdentity(runningIdentity(completed));
    if (completedId && (completed?.state !== "completed" || !completedIdentity)) return;
    for (const held of this.store.turnAttempts.list("suspended")) {
      if (!isAwaitingReauth(held.stalledReason)) continue;
      const heldIdentity = parseExecutionIdentity(held.identity);
      if (completedIdentity && (completedIdentity.agent !== (held.spec.migration?.agent ?? heldIdentity?.agent)
        || completedIdentity.location !== heldIdentity?.location)) continue;
      const proof = this.store.turnAttempts.successfulReauthProof(held, completedId);
      if (!proof || !this.store.turnAttempts.claimReauthProof(held, proof)) continue;
      this.logger.info({ attempt: held.id, proof }, "confirming sign-in after a completed turn on the same agent and host");
      this.trackContinuation(this.continueSuspendedTurn(held.id, false).then(refusal => {
        if (refusal) this.logger.warn({ attempt: held.id, cause: refusal }, "proven sign-in continuation deferred");
      }).catch(err => this.logger.warn({ err, attempt: held.id }, "proven sign-in continuation failed")));
    }
  }

  private async handBackReauthRecovery(attempt: TurnAttempt, resumeAccepted = true): Promise<boolean> {
    const binding = attempt.remoteRecovery;
    const accepted = attempt.stalledReason?.startsWith(REAUTH_COMPLETED_PREFIX) === true;
    if (!binding || attempt.state !== "suspended") return false;
    if (isAwaitingReauth(attempt.stalledReason)) return true;
    if (!accepted) return false;
    if (!this.store.turnAttempts.canConfirmReauth(attempt.id)) return true;
    const mux = this.bridgeHub?.muxFor(binding.location);
    if (!mux) return true;
    const listed = await mux.sendCmd("listSlots", {}) as { health?: Array<{ slot: number; alive?: boolean }> };
    if (!Array.isArray(listed.health)) return true;
    const row = listed.health.find(row => row.slot === binding.slot);
    if (row && row.alive !== false) {
      const reply = await mux.sendCmd("disarmRung1Recovery", {
        slot: binding.slot, submissionId: binding.submissionId,
      }) as { disarmed?: boolean };
      if (reply.disarmed !== true) return true;
    }
    if (!this.store.turnAttempts.releaseLostRemoteRecovery(attempt, binding)) return true;
    this.remoteAdoptionFinishers.get(attempt.id)?.(true);
    this.remoteAdoptionWaiters.get(attempt.id)?.();
    this.logger.info({ attempt: attempt.id, location: binding.location, slot: binding.slot },
      "parked auth recovery handed back to its recorded session");
    if (accepted && resumeAccepted) {
      this.trackContinuation(this.continueSuspendedTurn(attempt.id, false)
        .then(() => {}).catch(err => this.logger.warn({ err, attempt: attempt.id }, "reauth continuation deferred")));
    }
    return true;
  }

  private async settleMissingRemoteRecovery(attempt: TurnAttempt, cause: string, retainChild = false): Promise<void> {
    const binding = attempt.remoteRecovery!;
    const finishedUtc = new Date().toISOString();
    const result: RemoteRecoveryResult = { version: 1, submissionId: binding.submissionId,
      acpSessionId: binding.acpSessionId, status: "failed", text: "", error: cause, finishedUtc };
    const outcome: DispatchResult = { id: attempt.id, target: attempt.spec.target, status: "failed",
      output: "", error: cause, workerError: cause, workerStatus: "failed", finishedUtc,
      kind: attempt.spec.kind, returnTo: attempt.spec.returnTo, reportBack: attempt.spec.reportBack, correlationId: attempt.spec.correlationId,
      chainId: attempt.spec.chainId };
    if (!this.store.turnAttempts.adoptRemoteResult(attempt, result, outcome)) return;
    this.logger.warn({ attempt: attempt.id, location: binding.location, slot: binding.slot, cause },
      "bridge recovery settled from owner state");
    try {
      await this.finishRemoteRecoveryCompletion(attempt, this.store.turnAttempts.get(attempt.id)!);
    } finally {
      this.remoteAdoptionFinishers.get(attempt.id)?.(retainChild);
    }
  }

  private async finishRemoteRecoveryCompletion(
    prior: TurnAttempt,
    completed: TurnAttempt,
    delivery?: DurableDeliveryPayload | null,
  ): Promise<void> {
    const outcome = completed.outcome!;
    if (prior.source === "dispatch") {
      await this.dispatchWatcher?.publishAdoptedResult(prior.id, outcome);
    }

    const occurrence = prior.source === "schedule"
      ? this.store.scheduledOccurrences.get(prior.id) : null;
    // Live adoption supplies the nonce-backed chunks, not a replay of the full answer.
    if (prior.source !== "schedule"
      || (occurrence?.row.sessionMode === "live" && delivery !== undefined)) {
      const target: ChannelRef = { platform: this.platformForAttempt(prior), id: prior.spec.target };
      const output = outcome.output ?? "";
      const body = outcome.status === "failed"
        ? `❌ ${outcome.error ?? "remote recovery failed"}${output.trim() ? `\n\n${output}` : ""}`
        : (output.trim() || "✅ Done — no output.");
      try {
        if (delivery !== null) {
          await this.sendTerminalAttemptDelivery(
            prior.id,
            target,
            delivery ?? { kind: "message", text: body }
          );
          const record = this.store.getByChannel(target.platform, target.id);
          if (record) this.store.upsert({ ...record, updatedUtc: new Date().toISOString() });
        }
        await this.deliverReplyAudio(prior.id, target);
        this.store.turnAttempts.markDeliveryDone(prior.id);
      } catch (err) {
        const permanent = permanentDiscordDeliveryCause(err);
        if (permanent) {
          this.store.turnAttempts.abandonDelivery(prior.id, permanent);
          this.logger.warn({ err, attempt: prior.id }, "adopted remote result delivery rejected permanently");
        } else {
          this.adoptedDeliveryRetryAfter.set(prior.id, Date.now() + 30_000);
          this.logger.warn({ err, attempt: prior.id }, "adopted remote result delivery deferred");
        }
      }
    }
    if (occurrence) {
      this.adoptedDeliveryRetryAfter.set(prior.id, Date.now() + 30_000);
      await this.deliverScheduledCompletion(occurrence, this.store.turnAttempts.get(prior.id)!);
    }

    if (prior.source === "dispatch") {
      await this.replayCompletedDispatch(outcome,
        completionRoute(outcome, this.store.getDelegation(prior.id)));
    } else if (prior.source === "inbound") {
      this.store.settleInboundExecution(prior.id.slice("inbound-".length));
      await finishLiveTurn(this.config.DATA_DIR, {
        id: prior.id,
        status: outcome.status === "failed" ? "failed" : "completed",
        channelRef: prior.spec.target,
        finishedUtc: outcome.finishedUtc ?? new Date().toISOString(),
        ...(outcome.error ? { reason: outcome.error } : {}),
      }).catch(() => {});
    }
    await this.renderPersistedAttemptCard(completed);
  }

  /** Continue the recorded ACP session when its bridge owner cannot return a result. */
  private continueLostRemoteTurn(attempt: TurnAttempt, cause: string): boolean {
    const binding = attempt.remoteRecovery;
    if (isAwaitingReauth(attempt.stalledReason)) return false;
    // The SQL release is the single gate: exactly one caller gets past it.
    if (!binding || !this.store.turnAttempts.releaseLostRemoteRecovery(attempt, binding)) return false;
    this.remoteAdoptionFinishers.get(attempt.id)?.();
    this.remoteAdoptionWaiters.get(attempt.id)?.();
    this.logger.warn({ attempt: attempt.id, location: binding.location, slot: binding.slot, cause },
      "delegated turn lost its bridge owner; continuing it in its recorded session");
    if (attempt.spec.session === "live" && this.adoptingRemoteResults.has(attempt.id)) return true;
    void this.requestLostRemoteContinuation(attempt, binding).catch((err) =>
      this.logger.error({ err, attempt: attempt.id }, "lost remote turn continuation failed"));
    return true;
  }

  private async requestLostRemoteContinuation(attempt: TurnAttempt,
    binding: NonNullable<TurnAttempt["remoteRecovery"]>, queueFence?: ChannelQueueFence): Promise<void> {
    // Never run two processes on one session: the old slot is gone first.
    await this.stopLingeringSlot(binding.location, binding.slot);
    if (this.restartCutoff) return;
    this.assertQueueFence(queueFence);
    const message = await this.resumeTurnManually(attempt.id, queueFence);
    this.logger.info({ attempt: attempt.id, message }, "lost remote turn continuation requested");
    if (/^(Cannot resume|No interrupted)/.test(message) && attempt.spec?.target) {
      await this.postResumeNotice(attempt.spec.target,
        `⚠️ An interrupted turn could not continue on its own: ${message}`);
    }
  }

  /** Rebind retained sessions; reap only proven orphans after adoption's grace. */
  sweepUnownedSlots(location: string): void {
    setTimeout(() => {
      const mux = this.bridgeHub?.muxFor(location);
      if (!mux) return;
      void (async () => {
        const reply = await mux.sendCmd("listSlots", {}) as { health?: BridgeSlotHealth[] };
        for (const row of reply.health ?? []) {
          if (row.alive !== true || typeof row.slot !== "number") continue;
          if (this.slotHasTurnOwner(location, row.slot)) continue;
          const record = this.router.retainedSlotSession(location, row);
          if (record) {
            this.router.rebindRetainedSlot(record, row, location);
            continue;
          }
          if (record === undefined) {
            this.logger.warn({ location, slot: row.slot, cause: "the retained slot's complete ACP/session identity is unavailable" },
              "retaining a slot whose session owner is unknown");
            continue;
          }
          this.logger.warn({ location, slot: row.slot, cause: "no session record matches this slot's ACP, agent and host identity" },
            "stopping an orphaned slot");
          mux.sendFrame({ slot: row.slot, type: "kill" });
        }
        await this.retireReconciledDeadSlots(location, reply.health ?? []);
      })().catch((err) => this.logger.warn({ err, location }, "retained-session reconciliation failed"));
    }, 90_000).unref?.();
  }

  private slotHasTurnOwner(location: string, slot: number): boolean {
    if (this.bridgeHub?.muxFor(location)?.isBound(slot)) return true;
    return (["active", "suspended"] as const).some(state => this.store.turnAttempts.list(state)
      .some(attempt => attempt.remoteRecovery?.location === location && attempt.remoteRecovery.slot === slot));
  }

  /** Old sessiond records have no ACK proof; the reconciled owner can retire them. */
  private async retireReconciledDeadSlots(location: string,
    health: Array<{ slot?: unknown; alive?: unknown }>): Promise<void> {
    const mux = this.bridgeHub?.muxFor(location);
    if (!mux) return;
    const dead = health.filter(row => row.alive === false && typeof row.slot === "number");
    if (!dead.length) return;
    const unreadable = (id: string, cause: unknown): never => {
      throw new Error(`Cannot retire slot output: attempt ${id} is unreadable`, { cause });
    };
    const unfinished = (["pending", "active", "suspended"] as const)
      .flatMap(state => this.store.turnAttempts.list(state, unreadable));
    unfinished.push(...this.store.turnAttempts.listUnsettledCompletions());
    const owned = new Set(unfinished.filter(attempt => attempt.remoteRecovery?.location === location)
      .map(attempt => attempt.remoteRecovery!.slot));
    const retiredSlots = dead.map(row => row.slot as number)
      .filter(slot => !owned.has(slot) && !mux.isBound(slot));
    if (retiredSlots.length) await mux.sendCmd("listSlots", { retiredSlots });
  }

  /** Retire a finished, unowned writer before loading its conversation again. */
  private async retireUnownedSessionSlots(location: string, sessionId: string, agentId: string,
    assertCurrent: () => void): Promise<void> {
    if (!sessionId) return;
    const mux = this.bridgeHub?.muxFor?.(location);
    if (!mux) return;
    const reply = await mux.sendCmd("listSlots", {}) as { health?: BridgeSlotHealth[] };
    assertCurrent();
    for (const row of reply.health ?? []) {
      if (row.alive !== true || !isRemoteRecoverySnapshot(row.recovery)
        || row.recovery.acpSessionId !== sessionId
        || !["succeeded", "exhausted"].includes(row.recovery.phase)
        || this.slotHasTurnOwner(location, row.slot)) continue;
      const record = this.router.retainedSlotSession(location, row);
      if (record) { this.router.rebindRetainedSlot(record, row, location); continue; }
      if (record === undefined) continue;
      this.logger.info({ location, slot: row.slot, sessionId }, "retiring an unowned session writer before load");
      const stopped = await this.stopLingeringSlot(location, row.slot, () => {
        assertCurrent();
        return !this.slotHasTurnOwner(location, row.slot);
      });
      assertCurrent();
      if (!stopped) {
        const error = new Error("Could not confirm the previous session writer stopped");
        attachErrorClassification(error, { agentId, errorKind: "overloaded", sourceKind: "active_writer" });
        throw error;
      }
    }
  }

  /** Stop a slot this controller no longer owns, and wait until it is gone. */
  private async stopLingeringSlot(location: string, slot: number,
    mayStop: () => boolean = () => true): Promise<boolean> {
    const mux = this.bridgeHub?.muxFor(location);
    if (!mux) return false;
    const alive = async () => ((await mux.sendCmd("listSlots", {}) as { health?: Array<{ slot?: unknown; alive?: unknown }> })
      .health ?? []).some((row) => row.slot === slot && row.alive === true);
    try {
      if (!await alive()) return true;
      if (!mayStop()) return false;
      mux.sendFrame({ slot, type: "kill" });
      for (let check = 0; check < 20; check += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (!await alive()) return true;
      }
      this.logger.warn({ location, slot }, "a lingering slot did not stop within 10s");
    } catch (err) {
      if (err instanceof DispatchSuspendedError) throw err;
      this.logger.warn({ err, location, slot }, "could not confirm a lingering slot stopped");
    }
    return false;
  }

  private deferRemoteRecoveryAdoption(attempt: TurnAttempt, onReady?: () => void): void {
    const binding = attempt.remoteRecovery;
    if (!binding || !this.bridgeHub) { onReady?.(); return; }
    if (this.remoteAdoptionWaiters.has(attempt.id)) {
      if (!onReady) return;
      this.remoteAdoptionWaiters.get(attempt.id)?.();
    }
    // The timeout is a notice, not a deadline for bridge-owned work.
    const target = attempt.spec?.target;
    let told = false;
    const notice = setTimeout(() => {
      if (!target) return;
      told = true;
      void this.postResumeNotice(target,
        `🔌 Still reconnecting to session on \`${binding.location}\` (slot ${binding.slot}) after 15 minutes. `
          + "I'll keep trying, and this turn continues as soon as it's back.");
    }, 15 * 60_000);
    notice.unref?.();
    let unsubscribeSettled = () => {};
    const unsubscribe = this.bridgeHub.onBridgeReady((location) => {
      if (location !== binding.location) return;
      cleanup();
      if (told && target) void this.postResumeNotice(target, "🔌 Reconnected to session");
      if (onReady) return;
      const current = this.store.turnAttempts.get(attempt.id);
      if (!current || current.state !== "suspended"
        || current.generation !== attempt.generation
        || current.remoteRecovery?.submissionId !== binding.submissionId) return;
      void this.adoptRemoteRecovery(current).catch((err) =>
        this.logger.warn({ err, attempt: attempt.id }, "deferred remote recovery adoption failed"));
    });
    const cleanup = () => {
      clearTimeout(notice);
      unsubscribe();
      unsubscribeSettled();
      this.remoteAdoptionWaiters.delete(attempt.id);
      onReady?.();
    };
    unsubscribeSettled = this.store.turnAttempts.onSettled(id => { if (id === attempt.id) cleanup(); });
    this.remoteAdoptionWaiters.set(attempt.id, cleanup);
  }

  /** Reconciliation still runs with auto-resume disabled.
   * Recovery assumes one controller per DATA_DIR to avoid duplicate continuations. */
  async recoverInterruptedTurns(): Promise<void> {
    this.loadResumeLookupRetries();
    // A pre-prompt Cancel may commit while its controller is exiting.
    for (const attempt of this.store.turnAttempts.list("cancelled")) {
      const state = attempt.statusCardState?.status.input.state;
      if (attempt.source === "dispatch" && !attempt.promptStarted && (state === "Working" || state === "Waiting")) {
        await this.renderPersistedAttemptCard(attempt);
      }
    }
    await this.recoverScheduledOutput();
    const enabled = this.config.SEAM_TURN_RESUME_ENABLED === true;
    const maxAge =
      this.config.SEAM_TURN_RESUME_MAX_AGE_SECONDS ?? TURN_RESUME_MAX_AGE_SECONDS;
    const now = new Date();

    const live = await this.liveTurnInventory();
    const liveJobs: Array<Promise<void>> = [];
    // Inspect the original admission phase BEFORE recovery resets running to
    // pending. An old marker/running row is not proof the prompt was unstarted.
    const inbound = this.store.listInboundNonterminal();
    const inboundChannels = new Set(inbound.map(row => row.channelRef));
    for (const row of inbound) {
      const a = this.store.turnAttempts.get(inboundAttemptId(row.messageId));
      if (a?.state === "cancelled") continue;
      if (a?.state === "completed") {
        await this.renderPersistedAttemptCard(a);
        this.store.settleInboundExecution(row.messageId);
        continue;
      }
      if (a) {
        if (a.state === "suspended" && a.remoteRecovery) {
          await this.adoptRemoteRecovery(a);
          continue;
        }
        if (isAwaitingReauth(a.stalledReason)) continue;
        if (a.state !== "suspended") continue;
        const blocked = a.promptStarted && !enabled ? "automatic resume is off"
          : await this.checkAutomaticResumePreconditions(a, this.inboundMessage(row).channel);
        if (blocked !== "ok") {
          // An unreachable thread is retried by the lookup timer; the rest need a person.
          if (blocked !== "unreachable" && (!a.stalledReason || a.stalledReason.startsWith(REAUTH_COMPLETED_PREFIX))) {
            this.store.turnAttempts.markStalled(a.id, `not resumed after a restart (${blocked})`);
          }
          continue;
        }
      } else if (row.state !== "pending" || (row.preemptive && live.some(m => m.channelRef === row.channelRef))) {
        // Legacy ambiguous execution is inventory, not original-task replay.
        continue;
      }
      const pending = this.store.recoverInboundChannel(row.channelRef, now.toISOString(), row.messageId);
      if (pending) {
        if (pending.deliveryChannel) {
          if (!this.channelQueues.has(this.queueChannelRef(row.channelRef, row.platform)) && this.promptedAttemptBlock(row.channelRef, true) && !a) continue;
          void this.startRecoveredInbound(pending);
        }
        else liveJobs.push(this.resumeScheduler.run(() => this.startRecoveredInbound(pending)));
      }
    }
    await this.recoverInboundOutput();
    for (const marker of live) {
      if (marker.inboundMessageId || marker.scheduleOccurrenceId || inboundChannels.has(marker.channelRef)) continue;
      const pre = await this.checkResumePreconditions({
        platform: this.platformForChannel(marker.channelRef),
        id: marker.channelRef,
        ...(marker.parentRef ? { parentId: marker.parentRef } : {}),
      });
      const decision = decideResume({
        startedUtc: marker.startedUtc,
        maxAgeSeconds: maxAge,
        now,
        precondition: pre,
        acpSessionId: marker.acpSessionId,
      });
      if (decision.action === "abandon") {
        await this.abandonLiveMarker(marker, decision.reason);
        continue;
      }
      if (decision.action === "skip") {
        this.logger.info(
          { id: marker.id, reason: decision.reason, channel: marker.channelRef },
          "live-turn resume skipped"
        );
        continue;
      }
      if (!enabled) continue;
      liveJobs.push(
        this.resumeScheduler.run(() => this.resumeOnSameHost(marker, maxAge, now))
      );
    }

    if (this.dispatchWatcher) {
      // Reattachment must not delay successors already admitted to the queue.
      this.noteSettledUnstartedAttempts(this.store.turnAttempts.settleSupersededUnstartedAttempts());
      for (const spec of await this.dispatchWatcher.listStaleRunning()) {
        const owned = this.store.turnAttempts.get(spec.id);
        if (!owned || owned.state !== "suspended") continue;
        if (owned.remoteRecovery) {
          await this.adoptRemoteRecovery(owned);
          continue;
        }
        // Disabling auto-resume leaves never-started work available.
        if (owned.promptStarted && !enabled) continue;
        // Session-bound continuation shares the operator Resume path.
        const onLookupFailure = (err: unknown) => this.recordAutomaticResumeLookupFailure(owned, err);
        const refusal = await this.dispatchContinuationRefusal(spec, onLookupFailure);
        if (refusal) {
          await this.observeRetainedDispatch(spec, DispatchSuspendedError.defect(spec.id, refusal));
          continue;
        }
        liveJobs.push((async () => {
          const loc = spec.location ?? resolveThreadLocation(this.config, spec.target);
          const waited = await this.waitForResumeHost(loc, spec.createdUtc, maxAge, now);
          if (waited === "abandon") {
            await this.abandonDispatchSpec(spec, "bridge not ready (past max-age)");
            return;
          }
          const sessionId = this.recordForChannel(spec.target, spec.targetPlatform)?.id
            ?? makeSessionId(this.platformForDispatch(spec), spec.target);
          // A running agent keeps the thread's entry on its own host.
          bindSessionLocation(this.bridgeHub, sessionId, this.router.runtimeLocation(sessionId) ?? loc);
          const refusal = await this.requestDispatchContinuation(spec, false, onLookupFailure);
          if (refusal) await this.observeRetainedDispatch(spec, DispatchSuspendedError.defect(spec.id, refusal));
        })());
      }
    }

    await Promise.all(liveJobs);
  }

  private async deliveryParts(
    payload: DurableDeliveryPayload,
    nonce: string
  ): Promise<Array<{ payload: Exclude<DurableDeliveryPayload, { kind: "messages" }>; nonce: string }>> {
    if (payload.kind === "messages" && payload.stream) {
      return payload.texts.map((text, index) => ({
        payload: { kind: "message", text }, nonce: deliveryChunkNonce(nonce, index),
      }));
    }
    if (payload.kind === "message" || payload.kind === "messages") {
      const texts = payload.kind === "messages" ? payload.texts : [payload.text];
      const chunks: string[] = [];
      for (const text of texts) {
        for (const part of this.capturedAgentTextParts(text)) {
          if ("fence" in part) {
            chunks.push(`\`\`\`${part.fence.lang}\n${part.fence.content}\n\`\`\``);
          } else {
            chunks.push(...await streamingMessageChunks(part.text));
          }
        }
      }
      return (chunks.length ? chunks : texts).map((text, index) => ({
        payload: { kind: "message", text }, nonce: deliveryChunkNonce(nonce, index),
      }));
    }
    return [{ payload, nonce }];
  }

  private async sendDeliveryPart(
    channel: ChannelRef,
    payload: Exclude<DurableDeliveryPayload, { kind: "messages" }>,
    nonce: string,
    turnOrigin?: DispatchSpec
  ): Promise<MessageRef | undefined> {
    const messageId = turnOrigin?.id.startsWith("inbound-") ? turnOrigin.id.slice("inbound-".length) : undefined;
    const admission = messageId ? this.store.getInbound(messageId) : null;
    const authoring = admission ? this.inboundMessage(admission).channel : channel;
    channel = this.deliveryForChannel(channel, messageId).channel;
    const delivery = { nonce, enforceNonce: true as const,
      ...(channel.platform === "google-chat" && admission?.deliveryChannel ? { inboundMessageId: messageId } : {}) };
    if (payload.kind === "message") {
      await this.renderCapturedAgentText(authoring, payload.text, async (text) => {
        await this.adapter.sendMessage(channel, text, delivery);
      }, turnOrigin, channel.platform === "google-chat" ? delivery : undefined);
      return;
    }
    if (payload.kind === "panel") {
      let description = "";
      const body = payload.panel.description ?? "";
      await this.renderCapturedAgentText(authoring, body, async (part) => { description += part; }, turnOrigin,
        channel.platform === "google-chat" ? delivery : undefined);
      if (description.trim() || !body.trim()) {
        const panel = { ...payload.panel, description };
        if (this.adapter.sendPanel) await this.adapter.sendPanel(channel, panel, delivery);
        else await this.adapter.sendMessage(channel, serializePanelText(panel), delivery);
      }
      return;
    }
    if (!this.adapter.sendFile) throw new Error("platform cannot replay the recorded delivery file");
    return this.adapter.sendFile(
      channel,
      {
        data: Buffer.from(payload.file.dataBase64, "base64"),
        filename: payload.file.filename,
        mimeType: payload.file.mimeType,
        ...(payload.file.caption ? { caption: payload.file.caption } : {}),
        ...(payload.file.speech ? { speech: true } : {}),
      },
      delivery
    );
  }

  private async sendDeliveryPayload(
    channel: ChannelRef,
    payload: DurableDeliveryPayload,
    nonce: string,
    turnOrigin?: DispatchSpec
  ): Promise<MessageRef | undefined> {
    const parts = await this.deliveryParts(payload, nonce);
    let file: MessageRef | undefined;
    for (const part of parts) {
      file = await this.sendDeliveryPart(channel, part.payload, part.nonce, turnOrigin);
    }
    return file;
  }

  private async sendStreamAttemptText(attempt: TurnAttempt, channel: ChannelRef, text: string, index: number): Promise<void> {
    const messageId = attempt.source === "inbound" && attempt.id.startsWith("inbound-") ? attempt.id.slice("inbound-".length) : undefined;
    const target = this.deliveryForChannel(channel, messageId).channel;
    const receipt = this.store.turnAttempts.prepareStreamDelivery(attempt, target.id, text, index);
    try {
      await this.adapter.sendMessage(target, text, { nonce: receipt.nonce, enforceNonce: true,
        ...(channel.platform === "google-chat" && messageId ? { inboundMessageId: messageId } : {}) });
      this.store.turnAttempts.acknowledgeStreamDelivery(attempt, receipt.index);
    } catch (err) {
      if (isInvalidMessagePayloadError(err)) this.store.turnAttempts.discardStreamDelivery(attempt, receipt.index);
      throw err;
    }
  }

  /** Persist-before-send terminal delivery used by normal and recovery paths. */
  private async sendTerminalAttemptDelivery(
    attemptId: string,
    channel: ChannelRef,
    payload: DurableDeliveryPayload
  ): Promise<void> {
    const attempt = this.store.turnAttempts.get(attemptId);
    const audio = this.preparedReplyAudio(attemptId);
    if (audio?.file && payload.kind === "message" && (!payload.text.trim()
      || (!attempt?.outcome?.output?.trim() && payload.text === "✅ Done — no output."))) {
      payload = { kind: "file", file: { ...audio.file, speech: true } };
    }
    const messageId = attempt?.source === "inbound" && attemptId.startsWith("inbound-") ? attemptId.slice("inbound-".length) : undefined;
    const target = this.deliveryForChannel(channel, messageId).channel;
    const receipt = this.store.turnAttempts.prepareDelivery(attemptId, target.id, payload);
    if (payload.kind === "messages" && payload.stream) {
      const resolution = await this.recoverRecordedDelivery(this.store.turnAttempts.get(attemptId)!, target, true);
      if (resolution !== "delivered") {
        const current = this.store.turnAttempts.get(attemptId)!;
        throw new Error(current.deliveryUncertainReason ?? current.deliveryAbandonedReason ?? resolution);
      }
      return;
    }
    const file = await this.sendDeliveryPayload(target, payload, receipt.nonce, attempt?.spec);
    if (await this.deliverReplyAudio(attemptId, target, file)) this.store.turnAttempts.markDeliveryDone(attemptId);
  }

  private preparedReplyAudio(attemptId: string) {
    const attempt = this.store.turnAttempts.get(attemptId);
    const audio = attempt?.replyAudio;
    return audio?.file && (audio.state === "prepared" || audio.state === "delivered")
      && audio.acpSessionId === attempt?.acpSessionId ? audio : undefined;
  }

  private async deliverReplyAudio(
    attemptId: string, channel: ChannelRef, reference?: MessageRef, recoverySinceMs?: number,
  ): Promise<boolean> {
    const audio = this.preparedReplyAudio(attemptId);
    if (!audio?.file) return false;
    if (audio.state === "delivered") return true;
    const running = this.replyAudioDeliveries.get(attemptId);
    if (running) return running;
    const job = (async () => {
      const attempt = this.store.turnAttempts.get(attemptId)!;
      if (attempt.state !== "completed" || attempt.outcome?.status !== "completed") return false;
      const file = { data: Buffer.from(audio.file!.dataBase64, "base64"), filename: audio.file!.filename, mimeType: audio.file!.mimeType };
      if (channel.platform === "google-chat") {
        // A speech-only payload already went through sendFile. Written replies get one companion post.
        let posted = reference;
        if (attempt.deliveryPayload?.kind !== "file" || attempt.deliveryPayload.file.filename !== file.filename) {
          if (!this.adapter.sendFile) throw new Error("Google Chat cannot send the prepared speech file.");
          const inboundMessageId = attempt.source === "inbound" ? attempt.id.slice("inbound-".length) : undefined;
          const target = this.deliveryForChannel(channel, inboundMessageId).channel;
          const nonce = deliveryNonce(`reply-audio-${attemptId}`);
          // Reconcile an accepted post before uploading the clip again.
          const prior = recoverySinceMs === undefined ? undefined
            : await this.adapter.findMessageByNonce?.(target, nonce, recoverySinceMs);
          if (prior?.status === "indeterminate") throw new Error(prior.reason);
          if (reference) this.store.turnAttempts.bindReplyAudioMessage(attemptId, audio.requestKey, reference.id);
          posted = prior?.status === "found" ? prior.message
            : await this.adapter.sendFile(target, { ...file, speech: true }, { nonce, enforceNonce: true, inboundMessageId });
        }
        if (!posted) throw new Error("Missing Google Chat speech delivery receipt.");
        this.store.turnAttempts.markReplyAudioDelivered(attemptId, audio.requestKey, posted.id);
        return true;
      }
      if (!this.adapter.appendFile) throw new Error("Discord cannot append the prepared speech to its written reply.");
      let message = reference ?? (audio.messageId ? { channel, id: audio.messageId } : undefined);
      if (!message && attempt.deliveryPayload && attempt.deliveryNonce && attempt.deliveryStartedUtc) {
        const parts = await this.deliveryParts(attempt.deliveryPayload, attempt.deliveryNonce);
        const last = parts.at(-1);
        if (!last || !this.adapter.findMessageByNonce) throw new Error("The final reply has no nonce-backed attachment destination.");
        const found = await this.adapter.findMessageByNonce(channel, last.nonce, Date.parse(attempt.deliveryStartedUtc) - 300_000);
        if (found.status !== "found") throw new Error(found.status === "indeterminate" ? found.reason : "The final Discord reply was not found for its speech attachment.");
        message = found.message;
      }
      if (!message) throw new Error("Prepared speech has no recorded final Discord reply.");
      this.store.turnAttempts.bindReplyAudioMessage(attemptId, audio.requestKey, message.id);
      await this.adapter.appendFile(message, file);
      this.store.turnAttempts.markReplyAudioDelivered(attemptId, audio.requestKey, message.id);
      return true;
    })().finally(() => this.replyAudioDeliveries.delete(attemptId));
    this.replyAudioDeliveries.set(attemptId, job);
    return job;
  }

  private async recoverRecordedDelivery(
    attempt: TurnAttempt,
    channel: ChannelRef,
    propagateError = false,
  ): Promise<"delivered" | "abandoned" | "uncertain" | "deferred"> {
    if (attempt.source === "inbound" && attempt.id.startsWith("inbound-")) {
      channel = this.deliveryForChannel(channel, attempt.id.slice("inbound-".length)).channel;
    }
    // Persisted uncertainty avoids repeating the bounded lookup on each boot.
    if (attempt.deliveryAbandonedReason) return "abandoned";
    if (attempt.deliveryUncertainReason) return "uncertain";
    // Legacy output lacks a receipt proving whether it was already delivered.
    if (
      !attempt.deliveryNonce ||
      !attempt.deliveryPayload ||
      !attempt.deliveryChannel ||
      !attempt.deliveryStartedUtc
    ) {
      this.store.turnAttempts.abandonDelivery(
        attempt.id,
        "completed output predates nonce-backed delivery receipts; safe replay is impossible"
      );
      return "abandoned";
    }
    // A delivery receipt belongs to its recorded conversation.
    if (attempt.deliveryChannel !== channel.id) {
      this.store.turnAttempts.abandonDelivery(
        attempt.id,
        "recorded delivery channel does not match the originating conversation"
      );
      return "abandoned";
    }
    const sinceMs = Date.parse(attempt.deliveryStartedUtc) - 5 * 60_000;
    // The receipt timestamp anchors the history window for delivery evidence.
    if (!Number.isFinite(sinceMs)) {
      this.store.turnAttempts.abandonDelivery(attempt.id, "recorded delivery timestamp is invalid");
      return "abandoned";
    }
    // Adapters query their own delivery evidence; missing support is not proof.
    const parts = await this.deliveryParts(attempt.deliveryPayload, attempt.deliveryNonce);
    const delivered = attempt.deliveryPayload.kind === "messages" ? attempt.deliveryPayload.stream?.delivered ?? 0 : 0;
    if (delivered < parts.length && !this.adapter.findMessageByNonce) {
      this.store.turnAttempts.abandonDelivery(
        attempt.id,
        "platform cannot query nonce-backed delivery evidence"
      );
      return "abandoned";
    }

    let file: MessageRef | undefined;
    for (const [index, part] of parts.entries()) {
      if (index < delivered) continue;
      let observed;
      try {
        observed = await this.adapter.findMessageByNonce!(channel, part.nonce, sinceMs);
      } catch (err) {
        if (propagateError) throw err;
        const permanent = permanentDiscordDeliveryCause(err);
        if (permanent) {
          this.store.turnAttempts.abandonDelivery(attempt.id, permanent);
          this.logger.warn({ err, id: attempt.id }, "recorded delivery rejected permanently");
          return "abandoned";
        }
        this.logger.warn({ err, id: attempt.id, platform: channel.platform }, "platform nonce lookup deferred");
        return "deferred";
      }
      if (observed.status === "found") {
        if (part.payload.kind === "file") file = observed.message;
        continue;
      }
      if (observed.status === "indeterminate") {
        // An incomplete history scan leaves delivery uncertain, not abandoned.
        this.store.turnAttempts.markDeliveryUncertain(attempt.id, observed.reason);
        return "uncertain";
      }
      try {
        // The same enforced nonce closes the lookup/send race at Discord: if a
        // concurrent create won, Discord returns it rather than creating another.
        file = await this.sendDeliveryPart(channel, part.payload, part.nonce, attempt.spec);
      } catch (err) {
        if (propagateError) throw err;
        const permanent = permanentDiscordDeliveryCause(err);
        if (permanent) {
          this.store.turnAttempts.abandonDelivery(attempt.id, permanent);
          this.logger.warn({ err, id: attempt.id }, "recorded delivery rejected permanently");
          return "abandoned";
        }
        this.logger.warn({ err, id: attempt.id }, "nonce-backed delivery replay deferred");
        return "deferred";
      }
    }
    await this.deliverReplyAudio(attempt.id, channel, file, propagateError ? undefined : sinceMs);
    return this.store.turnAttempts.markDeliveryDone(attempt.id, attempt) ? "delivered" : "deferred";
  }

  /** Release terminal occurrences before timers start; delivery remains recoverable. */
  private async recoverScheduledOutput(): Promise<void> {
    for (const state of ["cancelled", "completed"] as const) {
      for (const attempt of this.store.turnAttempts.listScheduledOutputCandidates(state)) {
        const occurrence = this.store.scheduledOccurrences.get(attempt.id);
        if (!occurrence) continue;
        if (state === "cancelled") {
          if (!occurrence.settled) await this.settleScheduleCancellation(occurrence);
          continue;
        }
        if (occurrence.settled && this.store.turnAttempts.isDeliveryDispositionTerminal(attempt.id)) continue;
        this.store.scheduledOccurrences.settle(attempt.id);
        try {
          await this.deliverScheduledCompletion(occurrence, attempt);
        } catch (err) {
          this.logger.warn({ id: attempt.id, err }, "captured scheduled output delivery deferred");
        }
      }
    }
  }

  /** Deliver the captured winner, never re-enter a provider. */
  private async recoverInboundOutput(): Promise<void> {
    const unfinished = (await listLiveMarkers(this.config.DATA_DIR)).map(marker => marker.id);
    for (const a of this.store.turnAttempts.listInboundOutputCandidates("cancelled", unfinished)) {
      const row = this.store.getInbound(a.id.slice("inbound-".length));
      if (!row) continue;
      await this.renderPersistedAttemptCard(a);
      this.store.settleInboundExecution(row.messageId);
      await finishLiveTurn(this.config.DATA_DIR, { id: a.id, status: "cancelled",
        channelRef: a.spec.target, finishedUtc: new Date().toISOString(), reason: "durable cancellation" });
    }
    for (const a of this.store.turnAttempts.listInboundOutputCandidates("completed")) {
      if (!a.outcome || this.adoptingRemoteResults.has(a.id)) continue;
      const row = this.store.getInbound(a.id.slice("inbound-".length));
      if (!row || row.channelRef !== a.spec.target) continue;
      const channel = this.inboundMessage(row).channel;
      if (await this.checkResumePreconditions(channel) !== "ok") continue;
      try {
        const resolution = await this.recoverRecordedDelivery(a, channel);
        if (resolution === "deferred") continue;
        this.store.settleInboundExecution(row.messageId);
        const recovered = this.store.turnAttempts.get(a.id);
        await finishLiveTurn(this.config.DATA_DIR, {
          id: a.id,
          status: resolution === "delivered"
            ? "completed"
            : resolution === "uncertain" ? "failed" : "abandoned",
          channelRef: channel.id,
          finishedUtc: new Date().toISOString(),
          ...(resolution !== "delivered"
            ? { reason: recovered?.deliveryAbandonedReason ?? recovered?.deliveryUncertainReason ?? "delivery unresolved" }
            : {}),
        });
      } catch (err) {
        this.logger.warn({ id: a.id, err }, "captured inbound output delivery deferred");
      }
    }
  }

  /** Unified interrupted/abandoned inventory for `/seam workflows`. */
  private async collectInterruptedRows(channelRef?: string, displayChannelRef = channelRef,
    action?: ParkedTurnAction, attemptId?: string): Promise<InterruptedTurnRow[]> {
    const rows: InterruptedTurnRow[] = [];
    const seen = new Set<string>();
    const inScope = (target: string) => !channelRef || target === channelRef;
    for (const state of ["completed", "suspended"] as const) {
      for (const attempt of this.store.turnAttempts.listWorkflowAttempts(state, channelRef, attemptId)) {
        seen.add(attempt.id);
        const row = this.interruptedAttemptRow(attempt, displayChannelRef);
        if (row) rows.push(row);
      }
    }
    for (const e of this.store.listDelegationsByStatus(["interrupted", "abandoned"], channelRef)) {
      if ((attemptId && e.id !== attemptId) || seen.has(e.id)
        || this.store.turnAttempts.hasWorkflowAttempt(e.id, channelRef)) continue;
      seen.add(e.id);
      rows.push({
        id: e.id,
        source: "dispatch",
        channelRef: e.targetRef ?? e.sourceRef ?? "",
        correlationId: e.correlationId,
        status: e.status === "abandoned" ? "abandoned" : "interrupted",
        startedUtc: e.updatedUtc || e.createdUtc,
        acpSessionId: e.acpSessionId,
        reason: e.terminalReason,
        targetRef: e.targetRef,
        // Legacy dispatch resumes have no identity-bound SQL execution.
        actions: e.status === "interrupted" ? ["cancel"] : [],
      });
    }
    const live = await this.liveTurnInventory();
    for (const m of live) {
      if ((attemptId && m.id !== attemptId) || seen.has(m.id) || !inScope(m.channelRef) || this.store.turnAttempts.get(m.id)) continue;
      rows.push({
        id: m.id,
        source: "live",
        channelRef: m.channelRef,
        correlationId: null,
        status: "interrupted",
        startedUtc: m.startedUtc,
        acpSessionId: m.acpSessionId ?? null,
        targetRef: m.channelRef,
      });
    }
    const abandonedLive = await listAbandonedLiveTurns(this.config.DATA_DIR).catch(
      () => [] as Awaited<ReturnType<typeof listAbandonedLiveTurns>>
    );
    for (const r of abandonedLive) {
      if ((attemptId && r.id !== attemptId) || seen.has(r.id) || !inScope(r.channelRef)
        || this.store.turnAttempts.hasWorkflowAttempt(r.id, channelRef)) continue;
      rows.push({
        id: r.id,
        source: "live",
        channelRef: r.channelRef,
        correlationId: null,
        status: "abandoned",
        startedUtc: r.finishedUtc,
        acpSessionId: null,
        reason: r.reason ?? null,
        targetRef: r.channelRef,
        actions: [],
      });
    }
    const stale = new Map(((await this.dispatchWatcher?.listStaleRunning()) ?? []).map(spec => [spec.id, spec]));
    for (const row of rows) {
      if (!row.actions) await this.resolveInterruptedRowActions(row, this.store.turnAttempts.get(row.id), action, stale.get(row.id) ?? null);
    }
    return rows.sort((a, b) => b.startedUtc.localeCompare(a.startedUtc) || a.id.localeCompare(b.id));
  }

  private interruptedAttemptRow(attempt: TurnAttempt, displayChannelRef?: string): InterruptedTurnRow | null {
    if (attempt.state === "completed") {
      const row = interruptedRowForCompletedAttempt(attempt);
      return row ? { ...row, channelRef: attempt.spec.target } : null;
    }
    if (attempt.state !== "suspended") return null;
    return { id: attempt.id, source: attempt.source === "dispatch" ? "dispatch" : "live",
      channelRef: attempt.spec.target, correlationId: attempt.spec.correlationId ?? null,
      status: "interrupted", startedUtc: attempt.updatedUtc, acpSessionId: attempt.acpSessionId,
      targetRef: attempt.spec.target, reason: attempt.stalledReason,
      context: this.parkedAttemptContext(attempt, displayChannelRef) };
  }

  private async interruptedRow(id: string, channelRef?: string, action?: ParkedTurnAction): Promise<InterruptedTurnRow | null> {
    const attempt = this.store.turnAttempts.get(id);
    if (attempt && (attempt.state === "completed" || attempt.state === "suspended")) {
      if (channelRef && attempt.spec.target !== channelRef) return null;
      const row = this.interruptedAttemptRow(attempt, channelRef);
      if (row) await this.resolveInterruptedRowActions(row, attempt, action);
      return row;
    }
    // Legacy markers/ledger rows keep their existing availability rules.
    return (await this.collectInterruptedRows(channelRef, channelRef, action, id)).find(row => row.id === id) ?? null;
  }

  private async resolveInterruptedRowActions(row: InterruptedTurnRow, attempt: TurnAttempt | null,
    action?: ParkedTurnAction, staleSpec?: DispatchSpec | null): Promise<void> {
    if (row.actions) return;
    if (!attempt) {
      row.actions = row.source === "live" ? interruptedRowActions(row) : [];
      return;
    }
    row.actions = [];
    if (attempt.state !== "suspended") return;
    row.actions = ["cancel"];
    if (action === "cancel") return;
    if (attempt.source === "dispatch") {
      const spec = staleSpec === undefined
        ? ((await this.dispatchWatcher?.listStaleRunning()) ?? []).find(spec => spec.id === row.id) : staleSpec;
      let lookupFailed = false;
      const refusal = await this.dispatchContinuationRefusal(spec ?? attempt.spec, () => { lookupFailed = true; });
      if (refusal) row.resumeRefusal = refusal;
      if (!refusal || lookupFailed) row.actions = ["resume", "cancel"];
    } else {
      const inbound = attempt.source === "inbound" ? this.store.getInbound(row.id.slice("inbound-".length)) : null;
      const backed = attempt.source === "inbound"
        ? inbound && inbound.state !== "completed"
        : this.store.scheduledOccurrences.get(row.id)?.settled === false;
      if (backed && !isAwaitingReauth(attempt.stalledReason) && attempt.source === "schedule") {
        row.actions = ["resume", "cancel"];
      } else if (backed && !isAwaitingReauth(attempt.stalledReason)) {
        let lookupError: unknown;
        const pre = await this.checkResumePreconditions({ platform: this.platformForAttempt(attempt), id: row.channelRef },
          err => { lookupError = err; });
        if (pre === "ok" || pre === "unreachable") row.actions = ["resume", "cancel"];
        if (pre === "unreachable") row.resumeRefusal = this.resumeLookupFailure(lookupError);
      }
    }
  }

  /** Modern live inventory is derived from SQL. Only genuinely legacy,
   * unlinked markers retain their old recovery contract; a lost modern SQL
   * row must never be guessed from a marker or replayed as a legacy turn. */
  private async liveTurnInventory(): Promise<LiveTurnMarker[]> {
    const legacy = (await listLiveMarkers(this.config.DATA_DIR).catch(() => [] as LiveTurnMarker[]))
      .filter(m => !m.inboundMessageId && !m.scheduleOccurrenceId && !this.store.turnAttempts.get(m.id));
    for (const state of ["active", "suspended"] as const) {
      for (const a of this.store.turnAttempts.list(state)) {
        if (a.source === "dispatch") continue;
        legacy.push({ id: a.id, kind: "live", channelRef: a.spec.target,
          sessionRecordId: this.recordForChannel(a.spec.target)?.id
            ?? makeSessionId(this.platformForChannel(a.spec.target), a.spec.target),
          startedUtc: a.spec.createdUtc ?? a.updatedUtc,
          ...(a.acpSessionId ? { acpSessionId: a.acpSessionId } : {}),
          promptStarted: a.promptStarted,
          ...(a.source === "inbound" ? { inboundMessageId: a.id.slice("inbound-".length) }
            : { scheduleOccurrenceId: a.id }),
        });
      }
    }
    return legacy;
  }

  /** History only. The thread already moved on; this does not post a notice. */
  noteSettledUnstartedAttempts(settled: readonly SettledUnstartedAttempt[]): void {
    for (const row of settled) {
      this.logger.warn(
        { target: row.target, settledId: row.settledId, laterId: row.laterId },
        "dispatch: settled an active attempt that never started a prompt",
      );
    }
  }

  /** Availability shared by notices, inventory and explicit continuation.
   * Ownership and session/load still belong to the executor. */
  private async dispatchContinuationRefusal(spec: DispatchSpec, onLookupFailure?: (err: unknown) => void): Promise<string | null> {
    if (spec.kind === "thread_voice") {
      return "this voice turn has no recorded execution, so Seam can't tell whether its prompt was sent";
    }
    if (spec.kind === "compact") {
      return "this compaction has no recorded execution, so Seam can't tell whether its prompts were sent";
    }
    const attempt = this.store.turnAttempts.get(spec.id);
    if (!attempt || !attempt.generation || !attempt.identity || !attempt.ownerBoot) {
      return "this legacy turn has no recorded execution, so Seam can't tell whether its prompt was sent";
    }
    if (attempt.state !== "suspended") return "no suspended SQL execution is recorded";
    if (isAwaitingReauth(attempt.stalledReason)) return attempt.stalledReason;
    if (attempt.promptStarted && !attempt.acpSessionId) {
      return "the attempt recorded a started prompt but no ACP session id; the conversation to continue cannot be determined";
    }
    // Isolated ingest owns an ACP session, not a Discord thread. Its optional
    // notify thread does not decide whether the HTTP job can continue.
    if (spec.kind === "ingest" && spec.session === "isolated") return null;
    let lookupError: unknown;
    const pre = await this.checkResumePreconditions(this.dispatchChannel(spec), err => {
      lookupError = err;
      onLookupFailure?.(err);
    });
    if (pre === "unreachable") return this.resumeLookupFailure(lookupError);
    if (pre !== "ok") return `target thread is ${pre}; continuation cannot currently be admitted`;
    return null;
  }

  private async requestDispatchContinuation(spec: DispatchSpec, operatorResume = false,
    onLookupFailure?: (err: unknown) => void): Promise<string | null> {
    // Recheck after any boot host-readiness wait, just as operator admission
    // does. A change during that wait cannot authorize an unsafe continuation.
    const refusal = await this.dispatchContinuationRefusal(spec, onLookupFailure);
    if (refusal) return refusal;
    return await this.dispatchWatcher?.requeueStale(spec.id, operatorResume)
      ? null : "the suspended execution could not be authorized for continuation";
  }

  /** Operator-initiated resume from `/seam workflows` — bypasses max-age
   *  and the auto-resume flag (the operator clicked Resume). */
  async resumeTurnManually(id: string, queueFence?: ChannelQueueFence): Promise<string> {
    const delegated = this.store.turnAttempts.get(id);
    if (delegated?.state === "suspended" && delegated.remoteRecovery) {
      await this.adoptRemoteRecovery(delegated);
      return `Rebound \`${id}\` to its bridge-owned recovery; the original prompt was not sent again.`;
    }
    const live = await this.liveTurnInventory();
    const marker = live.find((m) => m.id === id);
    if (marker) {
      if (marker.scheduleOccurrenceId) {
        const occurrence = this.store.scheduledOccurrences.get(marker.scheduleOccurrenceId);
        const attempt = this.store.turnAttempts.get(marker.scheduleOccurrenceId);
        if (!occurrence || attempt?.state !== "suspended") return `Cannot resume \`${id}\` — no suspended occurrence.`;
        const run = this.runScheduledPrompt(occurrence.scheduleId, occurrence, true, queueFence);
        if (queueFence) await run;
        else void run.catch(err => this.logger.warn({ id, err }, "manual scheduled continuation deferred"));
        return `Continuation requested for \`${id}\`; ownership and provider guards still apply.`;
      }
      if (marker.inboundMessageId) {
        const a = this.store.turnAttempts.get(id);
        const row = this.store.getInbound(marker.inboundMessageId);
        if (!a || a.state !== "suspended" || !row) return `Cannot resume \`${id}\` — no suspended, identity-bound execution.`;
        if (isAwaitingReauth(a.stalledReason)) return `Cannot resume \`${id}\` — ${a.stalledReason}.`;
        const pending = this.store.recoverInboundChannel(row.channelRef, new Date().toISOString(), row.messageId);
        if (!pending) return `Cannot resume \`${id}\` — admission is terminal.`;
        const run = this.startRecoveredInbound(pending, true, queueFence);
        if (queueFence) await run;
        return `Continuation requested for \`${id}\`; provider and ownership guards still apply.`;
      }
      if (!marker.acpSessionId) {
        return `Cannot resume \`${id}\` — no recorded ACP session.`;
      }
      void this.resumeScheduler.run(() => this.refireLiveTurn(marker));
      return `▶️ Resuming live turn \`${id}\` in <#${marker.channelRef}>…`;
    }
    const stale = (await this.dispatchWatcher?.listStaleRunning()) ?? [];
    const spec = stale.find((s) => s.id === id);
    if (spec) {
      if (queueFence) {
        const refusal = await this.dispatchContinuationRefusal(spec);
        if (refusal) return `Cannot resume \`${id}\` — ${refusal}.`;
        const admitted = await this.dispatchWatcher?.requeueStale(id, true,
          (spec, operatorResume) => this.dispatchInjectTurn(spec, operatorResume, queueFence));
        return admitted ? `Continuation requested for dispatch \`${id}\`; ownership and session/load checks still apply.`
          : `Cannot resume \`${id}\` — the suspended execution could not be authorized for continuation.`;
      }
      const refusal = await this.requestDispatchContinuation(spec, true);
      return refusal
        ? `Cannot resume \`${id}\` — ${refusal}.`
        : `▶️ Continuation requested for dispatch \`${id}\`; ownership and session/load checks still apply.`;
    }
    const ledger = this.store.getDelegation(id);
    if (ledger && (ledger.status === "interrupted" || ledger.status === "abandoned")) {
      return `Cannot resume \`${id}\` — this legacy turn has no recorded execution, so Seam can't tell whether its prompt was sent.`;
    }
    return `No interrupted/cancelled turn \`${id}\`.`;
  }

  async cancelTurnManually(id: string, assertCurrent?: () => void): Promise<string> {
    assertCurrent?.();
    const completed = this.store.turnAttempts.get(id);
    if (completed?.state === "completed") {
      const cancelled = this.store.turnAttempts.abandonDelivery(id, "cancelled by operator");
      if (cancelled) await this.retireParkedTurnCards(id);
      return cancelled
        ? `🚫 Cancelled retained output for \`${id}\`; the execution record is kept.`
        : `No retained output to cancel for \`${id}\`.`;
    }
    const live = await this.liveTurnInventory();
    assertCurrent?.();
    const marker = live.find((m) => m.id === id);
    if (marker) {
      await this.abandonLiveMarker(marker, "cancelled by operator");
      await this.retireParkedTurnCards(id);
      return `🚫 Cancelled live turn \`${id}\`.`;
    }
    const stale = (await this.dispatchWatcher?.listStaleRunning()) ?? [];
    assertCurrent?.();
    const spec = stale.find((s) => s.id === id);
    if (spec) {
      await this.abandonDispatchSpec(spec, "cancelled by operator");
      await this.retireParkedTurnCards(id);
      return `🚫 Cancelled dispatch \`${id}\`.`;
    }
    const ledger = this.store.getDelegation(id);
    if (ledger && (ledger.status === "interrupted" || ledger.status === "running")) {
      this.store.updateDelegationStatus(id, "abandoned");
      await this.dispatchWatcher?.abandonRunning(id, "cancelled by operator");
      await this.retireParkedTurnCards(id);
      return `🚫 Cancelled \`${id}\`.`;
    }
    return `No resumable turn \`${id}\`.`;
  }

  private async workflowActionRefusal(action: ParkedTurnAction, id: string, channelRef?: string): Promise<string | null> {
    const row = await this.interruptedRow(id, channelRef, action);
    if (!row) return `No parked turn \`${id}\` in this scope; it may already have finished.`;
    if (action === "resume" && row.resumeRefusal) return `Cannot resume \`${id}\` — ${row.resumeRefusal}.`;
    return interruptedRowActions(row).includes(action) ? null
      : `Cannot ${action} \`${id}\` — ${(action === "resume" ? row.resumeRefusal : null) ?? row.reason ?? "no action is currently available"}.`;
  }

  private async performWorkflowAction(action: ParkedTurnAction, id: string, channelRef?: string, assertCurrent?: () => void): Promise<string> {
    const refusal = await this.workflowActionRefusal(action, id, channelRef);
    if (refusal) return refusal;
    return action === "resume" ? this.resumeTurnManually(id)
      : assertCurrent ? this.cancelTurnManually(id, assertCurrent) : this.cancelTurnManually(id);
  }

  private async cancelOldWorkflows(days: number, channelRef?: string): Promise<string> {
    const cutoff = Date.now() - days * DAY_MS;
    const rows = (await this.collectInterruptedRows(channelRef)).filter(row => Date.parse(row.startedUtc) < cutoff);
    let abandoned = 0;
    const failures: string[] = [];
    for (const row of rows) {
      const attempt = this.store.turnAttempts.get(row.id);
      const retainedOutput = attempt?.state === "completed" && !attempt.deliveryDone && !attempt.deliveryAbandonedReason;
      if (!interruptedRowActions(row).includes("cancel") && !retainedOutput) continue;
      try {
        const result = await this.cancelTurnManually(row.id);
        if (result.startsWith("🚫 Cancelled")) abandoned++;
        else failures.push(result);
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        this.logger.error({ err, attempt: row.id }, "bulk workflow abandon failed");
        failures.push(`${row.id}: ${cause}`);
      }
    }
    const failureNote = failures.length ? ` ${failures.length} failed: ${failures.slice(0, 3).join("; ")}` : "";
    return (`Cancelled ${abandoned} item(s) older than ${days} days in ${channelRef ? "this thread" : "all threads"}. All database records were kept.${failureNote}`).slice(0, 1900);
  }

  /**
   * Attribute the operator using override → guild nickname → global name → username.
   * Interaction members may be raw API objects without GuildMember's displayName getter.
   */
  private interactionSpeakerName(i: ChatInputCommandInteraction): string {
    const member = i.member;
    const nickname =
      member && typeof member === "object" && "displayName" in member
        ? ((member as { displayName?: string | null }).displayName ?? null)
        : null;
    return resolveDiscordSpeakerName(
      {
        userId: i.user.id,
        nickname,
        globalName: i.user.globalName ?? null,
        username: i.user.username,
      },
      this.config.DISCORD_USER_NAMES
    );
  }

  private async cmdSteer(i: ChatInputCommandInteraction): Promise<void> {
    const threadInput = i.options.getString("thread")?.trim();
    const explicit = threadInput
      ? await this.normalizeAutocompleteSubmission(i, null, "steer", "thread", threadInput)
      : undefined;
    const here = this.channelRefFromInteraction(i);
    const threadId = explicit || here?.id;
    const prompt = i.options.getString("prompt", true);
    // Slash steer defaults to inbox delivery; now:true cancels and queues a live replacement.
    const now = i.options.getBoolean("now") ?? false;
    if (!threadId) {
      await replyToInteraction(i, {
        content: "Pass `thread:` or run this inside a thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (explicit && !/^\d+$/.test(explicit)) {
      await replyToInteraction(i, {
        content: "Thread must be a Discord thread id.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const parentId = !explicit ? here?.parentId : undefined;
    const target: ChannelRef = {
      platform: PLATFORM,
      id: threadId,
      ...(parentId ? { parentId } : {}),
    };
    const record = await this.bindThreadRecord(target);

    const operator = this.interactionSpeakerName(i);
    const source = here;

    if (!now) {
      // Attributed inbox delivery waits for poll_inbox without cancelling or opening a turn.
      const from = humanInboxFrom(operator, i.user.id);
      const { queued } = this.pushHumanInbox(record, from, prompt);
      await this.postSteerCard({
        target,
        prompt,
        mode: "inbox",
        operator,
        ...(source ? { source } : {}),
      });
      await replyToInteraction(i,
        `💬 Queued your steer into thread ${threadId}'s inbox — ${queued} message(s) waiting. ` +
          `The agent reads it at its next inbox poll; no turn was cancelled. ` +
          `Add \`now:true\` to cancel-and-reprompt instead.`
      );
      return;
    }

    // Preemptive steer opens a turn outside handleIncomingMessage's admission gate.
    // During shutdown, keep the live turn rather than start a replacement the drain cannot await.
    if (this.intakeStopped) {
      await replyToInteraction(i,
        "♻️ Restarting — the steer was not sent and nothing was cancelled. Try again in a moment."
      );
      return;
    }

    // A slash interaction owns a human turn just like a Discord message.
    // Admit it before cancellation or card delivery can yield to shutdown.
    this.store.admitInbound({
      messageId: i.id,
      platform: target.platform,
      channelRef: threadId,
      parentRef: record.parentRef,
      sessionRecordId: record.id,
      authorId: i.user.id,
      authorName: operator,
      text: frameSteerPrompt(prompt),
      attachments: [],
      preemptive: true,
      createdUtc: new Date().toISOString(),
    });

    // Preemptive cancel — identical to `/seam cancel` (graceful ACP cancel).
    const cancelOutcome = await this.router.abortTurn(record.id, { force: false });

    // Post the durable instruction before the turn so failures still leave it visible.
    await this.postSteerCard({
      target,
      prompt,
      mode: "now",
      operator,
      cancelled: cancelOutcome === "cancelled",
      ...(source ? { source } : {}),
    });

    await this.startRecoveredInbound(this.store.getInbound(i.id)!);
    const error = this.store.turnAttempts.get(inboundAttemptId(i.id))?.outcome?.error;
    const lead =
      cancelOutcome === "cancelled"
        ? "🧭 Cancelled the running turn and steered"
        : "🧭 Steered";
    await replyToInteraction(i,
      error
        ? `${lead} thread ${threadId}, but it did not complete cleanly: ${error.slice(0, 300)}`
        : `${lead} thread ${threadId}.`
    );
  }

  /**
   * Name the operator; include source thread/channel only when different from the target.
   * Card delivery is best-effort so a posting failure does not break the steer.
   */
  private async postSteerCard(opts: {
    target: ChannelRef;
    prompt: string;
    mode: "inbox" | "now";
    operator: string;
    /** `now` mode only: whether a running turn was actually cancelled. */
    cancelled?: boolean;
    /** Where the slash command was invoked, when known. */
    source?: ChannelRef;
  }): Promise<void> {
    try {
      const from: string[] = [opts.operator];
      const source = opts.source;
      if (source && source.id !== opts.target.id) {
        const threadName = await this.adapter
          .getThreadName?.({ platform: PLATFORM, id: source.id })
          .catch(() => undefined);
        if (threadName) from.push(threadName);
        const sourceParent = this.channelOfThread(source);
        if (sourceParent && sourceParent !== this.channelOfThread(opts.target)) {
          const channelName = await this.adapter
            .getChannelName?.(sourceParent)
            .catch(() => undefined);
          if (channelName) from.push(`#${channelName}`);
        }
      }
      const fields: StructuredPanel["fields"] = [
        { name: "From", value: from.join(" · "), inline: true },
        ...this.promptField(opts.prompt, "Steer"),
      ];
      const title =
        opts.mode === "now" ? "🧭 Steer · cancel & reprompt" : "🧭 Steer · queued to inbox";
      const description =
        opts.mode === "now"
          ? opts.cancelled
            ? "Cancelled the running turn and injected this into the live session."
            : "Nothing was running; injected this into the live session."
          : "Delivered to the agent's inbox — absorbed at its next poll. No turn was cancelled.";
      await this.sendResultCard(opts.target, title, description, DISPATCH_COLOR, fields);
    } catch (err) {
      this.logger.warn({ err, channel: opts.target.id }, "steer: durable card post failed");
    }
  }

  private async cmdReset(i: ChatInputCommandInteraction): Promise<void> {
    const record = this.recordFromInteraction(i);
    if (!record) {
      await replyToInteraction(i, {
        content: "Use inside a thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await this.resetChannel({ platform: record.platform, id: record.channelRef }, "Orchestrator.cmdReset");
    await replyToInteraction(i, {
      content:
        "Session reset. Your next message will start a fresh ACP session (history is gone, but config is kept).",
      flags: MessageFlags.Ephemeral,
    });
  }

  /** Retire the old conversation; the next turn creates its replacement. */
  async resetChannel(channel: ChannelRef, source = "Orchestrator.resetChannel"): Promise<void> {
    const record = this.router.ensureSessionRecord({ platform: channel.platform, channelRef: channel.id,
      ...(channel.parentId ? { parentRef: channel.parentId } : {}), cwd: this.config.REPOS_ROOT });
    // Retire the runtime before replacing the durable conversation.
    await this.router.invalidate(record.id, { operatorIntent: "replace-session" });
    this.store.upsert({
      ...record,
      acpSessionId: "",
      updatedUtc: new Date().toISOString(),
    }, { source, cause: "operator requested session reset" });
    await this.identityEffects.flush(record.id);
  }

  /**
   * `/seam config agent` — show or change the agent bound to this thread.
   *
   * Changing agents mid-thread is destructive: the old agent's
   * conversation history can't be replayed against a different CLI, so
   * we invalidate the live runtime and clear the stored ACP session id
   * (same as `/seam config reset`). The new agent's `defaultModel` is applied
   * to the session config so the first turn uses something sensible.
   */
  private async cmdAgent(i: ChatInputCommandInteraction): Promise<void> {
    if (await this.tryScopedConfigField(i, "agent", "id")) return;
    const channel = this.channelRefFromInteraction(i);
    if (!channel) {
      await replyToInteraction(i, {
        content: "Use inside a thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const record = this.router.ensureSessionRecord({
      platform: channel.platform,
      channelRef: channel.id,
      ...(channel.parentId ? { parentRef: channel.parentId } : {}),
      cwd: this.config.REPOS_ROOT,
    });
    const id = i.options.getString("id");
    const profiles = this.router.listProfiles();
    const effectiveAgent = this.router.describeConfig(record).agent.value;
    const currentAt = currentAgentAtLocation(effectiveAgent, this.config, channel.id);
    const currentLabel = currentHostPrefixedLabel(
      effectiveAgent,
      this.config,
      channel.id,
      this.config.bridgePresets
    );

    if (!id) {
      const choices = agentLocationPickerChoices(profiles, {
        bridges: this.config.bridgePresets.values(),
        connected: this.bridgeHub?.connectedIds(),
        agentsByHost: this.catalogAgentsByHost(),
      });
      // Show interactive picker — every agentId@location, host-emoji prefixed (D10).
      if (!this.adapter.sendChoicePicker || choices.length === 0) {
        const listing = choices
          .map((c) => `\`${c.value}\` — ${c.label}`)
          .join(", ");
        await replyToInteraction(i, {
          content: `Current agent: \`${currentAt}\`\nAvailable: ${listing || "(none)"}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await replyToInteraction(i, {
        content: `Current agent: \`${currentAt}\`. Posting picker…`,
        flags: MessageFlags.Ephemeral,
      });
      await this.adapter.sendChoicePicker(channel, {
        panel: {
          color: 0x5865f2,
          title: "🤖 Choose an agent @ host",
          fields: [{ name: "Current", value: currentLabel, inline: true }],
        },
        choices: [{ value: INHERIT_VALUE, label: "Use channel default" }, ...choices],
        authorizedUserIds: mayConfigureUserIds(this.config),
        commit: async (pickedChoice, username) => {
          const result = await this.applyAgentChange(channel, record, pickedChoice.value);
          if (!result.ok) {
            return {
              ok: false,
              error: result.error,
              failurePanel: {
                color: 0xed4245,
                title: "❌ Agent not changed",
                fields: [
                  { name: "Current", value: `\`${currentAt}\``, inline: true },
                  { name: "Requested", value: `\`${pickedChoice.value}\``, inline: true },
                  { name: "Error", value: result.error.slice(0, 1024) },
                ],
                footer: `Attempted by ${username}`,
              },
            };
          }
          return {
            ok: true,
            successPanel: {
              color: 0x57f287,
              title: "✅ Agent changed",
              fields: [
                { name: "Previous", value: `\`${currentAt}\``, inline: true },
                { name: "New", value: `\`${pickedChoice.value === INHERIT_VALUE ? this.router.describeConfig(this.store.get(record.id) ?? record).agent.value : pickedChoice.value}\``, inline: true },
              ],
              footer: `Changed by ${username}`,
            },
          };
        },
      });
      return;
    }

    await this.applyAgentChange(channel, record, id, i);
  }

  private async applyAgentChange(
    channel: ChannelRef,
    record: SessionRecord,
    id: string,
    interaction?: ChatInputCommandInteraction
  ): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
    const respond = async (msg: string): Promise<void> => {
      if (interaction) {
        if (interaction.deferred) {
          await replyToInteraction(interaction, { content: msg });
        } else if (!interaction.replied) {
          await replyToInteraction(interaction, { content: msg, flags: MessageFlags.Ephemeral });
        } else {
          await this.adapter.sendMessage(channel, msg);
        }
      } else {
        await this.adapter.sendMessage(channel, msg);
      }
    };
    const actor = interaction
      ? { id: interaction.user.id, name: interaction.user.displayName ?? interaction.user.username }
      : { id: null, name: null };
    if (id === INHERIT_VALUE) {
      const effective = await this.getConfigApplyPlan().clearThreadOverrides(channel, ["agent", "model", "effort"], actor);
      const message = `Using channel agent: ${effective.agent.value} (from ${effective.agent.source}).`;
      await respond(message);
      return { ok: true, message };
    }
    return this.getRuntimeTransition().applyAgentChange(channel, record, id, actor, respond);
  }

  private get configEditor() { return this.configUi.ui.configEditor; }
  private async openConfigEditorCard(channel: ChannelRef, userId: string) { await this.configUi.ready; return this.configUi.open(channel, userId); }
  private async handleConfigEditorComponent(evt: ComponentEvent) { await this.configUi.ready; return this.configUi.ui.handleConfigEditorComponent(evt); }
  private async tryConsumeConfigEditorRiderUpload(msg: IncomingMessage) { await this.configUi.ready; return this.configUi.consumeRider(msg); }
  private async saveConfigEditorDraft(draft: ThreadConfigDraft, evt: ComponentEvent) {
    return saveConfigEditorCard(draft, evt, {
      saveEditor: (d, actor) => Orchestrator.prototype.getConfigApplyPlan.call(this).saveEditor(d, actor, parent => Orchestrator.canEditChannelPreset(this.config, actor.id!, parent)),
      deleteDraft: id => this.configEditor.delete(id),
      editCard: (channel, message, panel) => this.editConfigEditorCard(channel, message, panel),
    });
  }
  private async editConfigEditorCard(channel: ChannelRef, messageId: string, panel: StructuredPanel) { await this.configUi.ready; return this.configUi.ui.editConfigEditorCard(channel, messageId, panel); }

  private async cmdWorkflows(i: ChatInputCommandInteraction): Promise<void> {
    try {
      await this.cmdWorkflowsDeferred(i);
    } catch (err) {
      this.logger.warn({ err }, "workflows inventory failed");
      await replyToInteraction(i, { content: err instanceof Error ? err.message : String(err), embeds: [], components: [] });
    }
  }

  private async cmdWorkflowsDeferred(i: ChatInputCommandInteraction): Promise<void> {
    const allThreads = i.options.getString("scope") === "all";
    if (allThreads && !this.config.SEAM_CONFIG_ADMIN_USER_IDS?.has(i.user.id)) {
      await replyToInteraction(i, { content: "The all-threads workflows view is admin-only." });
      return;
    }
    const limit = i.options.getInteger("limit") ?? 20;
    const olderThan = i.options.getString("cancel-older-than") ?? i.options.getString("abandon-older-than");
    if (olderThan !== null) {
      if (!this.config.SEAM_CONFIG_ADMIN_USER_IDS?.has(i.user.id)) {
        await replyToInteraction(i, { content: "Bulk workflow cancellation is admin-only." });
        return;
      }
      const days = Number(olderThan);
      if (!Number.isInteger(days) || days < 1) {
        await replyToInteraction(i, { content: "Pass a positive whole number of days for `cancel-older-than`." });
        return;
      }
      await replyToInteraction(i, { content: await this.cancelOldWorkflows(days, allThreads ? undefined : i.channelId) });
      return;
    }
    const resumeInput = i.options.getString("resume");
    if (resumeInput) {
      const id = await this.normalizeAutocompleteSubmission(i, null, "workflows", "resume", resumeInput);
      await replyToInteraction(i, { content: await this.performWorkflowAction("resume", id, i.channelId) });
      return;
    }

    const cancelInput = i.options.getString("cancel") ?? i.options.getString("abandon");
    if (cancelInput) {
      await replyToInteraction(i, { content: await this.performWorkflowAction("cancel", cancelInput, i.channelId) });
      return;
    }

    // Lifecycle actions share /seam workflows to stay within Discord's 25-option limit.
    const cancelWakeInput = i.options.getString("cancel-wake");
    const cancelWakeId = cancelWakeInput
      ? await this.normalizeAutocompleteSubmission(
          i,
          null,
          "workflows",
          "cancel-wake",
          cancelWakeInput
        )
      : null;
    if (cancelWakeId) {
      const record = this.recordFromInteraction(i);
      const ok = record ? this.cancelWake(record, cancelWakeId) : false;
      await replyToInteraction(i, {
        content: ok
          ? `⏰ Cancelled wake \`${cancelWakeId}\`.`
          : `No pending wake \`${cancelWakeId}\` in this thread (already fired, cancelled, or not this thread's).`,
      });
      return;
    }

    const cancelLiveInput = i.options.getString("cancel-live");
    const cancelLiveId = cancelLiveInput
      ? await this.normalizeAutocompleteSubmission(
          i,
          null,
          "workflows",
          "cancel-live",
          cancelLiveInput
        )
      : null;
    if (cancelLiveId) {
      const record = this.recordFromInteraction(i);
      if (!record) {
        await replyToInteraction(i, {
          content: "Use `/seam workflows` inside a thread to hang up a live-help call.",
        });
        return;
      }
      const result = this.cancelLiveHelp(record, cancelLiveId);
      await replyToInteraction(i, {
        content: result.ok
          ? `🎙️ Hanging up live help \`${cancelLiveId}\`.`
          : result.error,
      });
      return;
    }

    const cancelIngestInput = i.options.getString("cancel-ingest");
    const cancelIngestId = cancelIngestInput
      ? await this.normalizeAutocompleteSubmission(
          i,
          null,
          "workflows",
          "cancel-ingest",
          cancelIngestInput
        )
      : null;
    if (cancelIngestId) {
      const record = this.recordFromInteraction(i);
      if (!record) {
        await replyToInteraction(i, {
          content: "Use `/seam workflows` inside a thread to revoke an ingest endpoint.",
        });
        return;
      }
      const result = await this.cancelIngest(record, cancelIngestId, { skipAuthorGate: true });
      await replyToInteraction(i, {
        content: result.ok
          ? `🌐 Revoked ingest endpoint \`${cancelIngestId}\`.`
          : result.error,
      });
      return;
    }

    const cancelChoiceInput = i.options.getString("cancel-choice");
    const cancelChoiceId = cancelChoiceInput
      ? await this.normalizeAutocompleteSubmission(
          i,
          null,
          "workflows",
          "cancel-choice",
          cancelChoiceInput
        )
      : null;
    if (cancelChoiceId) {
      const record = this.recordFromInteraction(i);
      if (!record) {
        await replyToInteraction(i, {
          content: "Use `/seam workflows` inside a thread to cancel a choice card.",
        });
        return;
      }
      const result = await this.cancelChoice(record, cancelChoiceId, { skipAuthorGate: true });
      await replyToInteraction(i, {
        content: result.ok
          ? `🗳️ Cancelled choice card \`${cancelChoiceId}\`.`
          : result.error,
      });
      return;
    }

    const cancelWatchInput = i.options.getString("cancel-watch");
    const cancelWatchId = cancelWatchInput
      ? await this.normalizeAutocompleteSubmission(
          i,
          null,
          "workflows",
          "cancel-watch",
          cancelWatchInput
        )
      : null;
    if (cancelWatchId) {
      const record = this.recordFromInteraction(i);
      const ok = record ? this.cancelWatch(record, cancelWatchId) : false;
      await replyToInteraction(i, {
        content: ok
          ? `🔕 Cancelled watch \`${cancelWatchId}\`.`
          : `No pending watch \`${cancelWatchId}\` in this thread (already fired, cancelled, or not this thread's).`,
      });
      return;
    }

    // Rebuild from the store after Resume/Cancel so controls reflect current state.
    const initial = await this.renderWorkflowInventory(i, limit, 0);
    await replyToInteraction(i, {
      embeds: initial.embeds,
      ...(initial.components.length ? { components: initial.components } : {}),
    });
    if (initial.components.length === 0) return;
    const msg = await i.fetchReply();
    const collector = msg.createMessageComponentCollector({
      filter: (c) => c.user.id === i.user.id,
      time: 600_000,
    });
    // Collector expiry makes the controls terminal.
    const lifecycle = this.attachListLifecycle(i, collector, () =>
      expiredCardView("\u23f0 Workflow inventory expired \u2014 run `/seam workflows` again.")
    );
    // Repeatable cards claim each row during mutation, then rebuild from the store.
    const controls = new WorkflowInventoryController({
      resume: (id) => this.performWorkflowAction("resume", id, allThreads ? undefined : i.channelId),
      cancel: (id) => this.performWorkflowAction("cancel", id, allThreads ? undefined : i.channelId),
      render: (requested, category) => this.renderWorkflowInventory(i, limit, requested, category),
      refresh: (view) => lifecycle.refresh(view),
      terminal: (reason, view) => lifecycle.terminal(reason, view),
    });
    collectAcknowledgedInteractions(collector, "update", async (c) => {
      if (!c.isButton() && !c.isStringSelectMenu()) return;
      const customId = c.isStringSelectMenu() && c.customId === "wf:category" ? `wf:category:${c.values[0]}` : c.customId;
      const access: SlashCommandAccess = {
        kind: customId.startsWith("wf:page:") || customId.startsWith("wf:category:") ? "read-only" : "mutating",
      };
      const refusal = this.slashAccessRefusal(c, access);
      if (refusal) {
        await replyToInteraction(c, { content: refusal, flags: MessageFlags.Ephemeral });
        return;
      }
      await controls.handle(customId, {
        followUp: async (text) => {
          await replyToInteraction(c, { content: text, flags: MessageFlags.Ephemeral }, { followUp: true });
        },
      });
    }, err => this.logger.warn({ err }, "workflows resume/cancel button failed"));
  }

  private async renderWorkflowInventory(
    i: ChatInputCommandInteraction,
    limit: number,
    requestedPage: number,
    selectedCategory?: string
  ): Promise<{
    embeds: EmbedBuilder[];
    components: (ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>)[];
    page: number;
  }> {
    const now = new Date();
    const channelRef = i.options.getString("scope") === "all" ? undefined : i.channelId;
    const scope = channelRef ? "this thread" : "all threads";
    const newestFirst = <T extends { createdUtc: string }>(rows: T[]) => rows.sort((a, b) => b.createdUtc.localeCompare(a.createdUtc));
    const includeHistory = i.options.getBoolean("history") ?? false;
    const history = visibleWorkflowHistory(await this.collectInterruptedRows(channelRef, i.channelId), now, includeHistory);
    const interrupted = history.rows;
    const actionableIds = new Set(interrupted.filter(row => interruptedRowActions(row).length > 0).map(row => row.id));
    const recentRows = (limit: number) => visibleWorkflowLedger(this.store.listRecentDelegations(limit, channelRef), now, includeHistory, actionableIds);
    const wakes = newestFirst(this.store.listWakesByChannel(PLATFORM, channelRef));
    const watches = newestFirst(channelRef ? this.listWatches(PLATFORM, channelRef) : this.store.listAllWatches());
    const choices = newestFirst(this.store.listOpenChoiceCards(PLATFORM, channelRef));
    const ingests = newestFirst(this.store.listOpenIngestEndpoints(PLATFORM, channelRef));
    const calls = channelRef ? this.liveHelpManager?.listForThread(PLATFORM, channelRef) : this.liveHelpManager?.listActive();
    const live = newestFirst((calls ?? []).filter(s => s.status === "starting" || s.status === "live"));
    const schedules = newestFirst(channelRef ? this.store.listScheduledByChannel(PLATFORM, channelRef) : this.store.listAllScheduled());
    const category = WORKFLOW_CATEGORIES.find(([id]) => id === selectedCategory)?.[0];
    if (!category) return workflowLanding({
      parked: interrupted.filter(row => interruptedRowActions(row).length > 0).length,
      wakes: wakes.length, watches: watches.length, choices: choices.length,
      ingests: ingests.length, live: live.length, schedules: schedules.length,
    }, scope, history.hidden);
    if (category !== "parked") {
      const choiceLines = category === "choices" ? await Promise.all(choices.map(async card => {
        const link = this.adapter.getMessageLink
          ? await this.adapter.getMessageLink({ platform: card.platform, id: card.channelRef }, card.messageId)
          : { jumpLinkUnavailableReason: "The platform cannot resolve message links." };
        const message = link.jumpUrl
          ? `[Open card](${link.jumpUrl})`
          : `message ${card.messageId ?? "not posted"} — ${link.jumpLinkUnavailableReason}`;
        return `🗳️ \`${card.id}\` ${card.title.slice(0, 160)} (${card.clickCount}/${card.maxClicks}) · ${message}`;
      })) : [];
      const lines: Record<Exclude<WorkflowCategory, "parked">, string[]> = {
        wakes: wakes.map(w => `⏰ \`${w.id}\` → ${w.fireAtUtc}${w.reason ? ` — ${w.reason.slice(0, 160)}` : ""}`),
        watches: watches.map(w => `🔔 \`${w.id}\` ${w.kind}:${w.spec.slice(0, 160)} · expires ${w.expiresAtUtc}`),
        choices: choiceLines,
        ingests: ingests.map(e => `🌐 \`${e.id}\` ${e.name.slice(0, 160)}${e.thread ? ` → <#${e.thread}>` : ""}`),
        live: live.map(s => `🎙️ \`${s.id}\` ${s.channelName ?? s.voiceChannelId} · ${s.status}`),
        schedules: schedules.map(s => `📅 \`${s.id}\` ${s.name} · ${s.enabled ? "enabled" : "disabled"}`),
      };
      return workflowCategoryList(category, lines[category], scope, requestedPage, limit);
    }
    const active = this.store.listActiveDelegations(channelRef)
      .sort((a, b) => b.createdUtc.localeCompare(a.createdUtc));
    const view = formatWorkflowsView(
      active,
      recentRows(limit),
      now
    );

    const embed = new EmbedBuilder()
      .setTitle(`🔀 Parked turns — ${scope}`)
      .setColor(WORKFLOWS_COLOR);
    if (history.hidden) embed.setFooter({ text: `${history.hidden} older inert record(s) hidden; history:true includes them` });

    if (view.empty) {
      embed.setDescription(
        "No workflows yet — nothing has been dispatched to the delegation ledger."
      );
    } else {
      if (view.active.count > 0) {
        embed.addFields({
          name: `▶️ Active (${view.active.count})`,
          value: clampFieldValue(view.active.lines),
        });
      }
      if (view.recent.count > 0) {
        embed.addFields({
          name: `🕑 Recent (${view.recent.count})`,
          value: clampFieldValue(view.recent.lines),
        });
      }

      // A wider history plus active rows exposes spikes and long-quiet workflows.
      // Anomaly detection is read-only.
      const scanRows = [
        ...new Map(
          [
            ...active,
            ...recentRows(Math.max(limit, 200)),
          ].map((e) => [e.id, e])
        ).values(),
      ];
      const anomalyLines = formatAnomalyLines(
        summarizeAnomalies(scanRows, now),
        now
      );
      if (anomalyLines.length > 0) {
        embed.addFields({
          name: `⚠️ Anomalies (${anomalyLines.length})`,
          value: clampFieldValue(anomalyLines),
        });
      }

      embed.setFooter({ text: `showing up to ${limit} recent rows`
        + (history.hidden ? `; ${history.hidden} older inert record(s) hidden; history:true includes them` : "") });
    }

    const components: ActionRowBuilder<ButtonBuilder>[] = [];
    const requiredFieldNames = new Set<string>();
    let page = 0;
    let pageCount = 1;
    if (interrupted.length > 0) {
      // Visible rows and controls share the same available actions.
      const slice = buildInterruptedInventory(interrupted, requestedPage, now);
      page = slice.page;
      pageCount = slice.pageCount;
      if (slice.actionable) {
        embed.addFields(slice.actionable);
        // Keep fields referenced by action buttons when trimming the embed.
        requiredFieldNames.add(slice.actionable.name);
      }
      for (const field of slice.details ?? []) {
        embed.addFields(field);
        requiredFieldNames.add(field.name);
      }
      if (slice.inert) embed.addFields(slice.inert);
      // Four action rows leave Discord's fifth row for pagination.
      for (const row of slice.items) {
        const actions = interruptedRowActions(row);
        const buttons: ButtonBuilder[] = [];
        if (actions.includes("resume")) {
          buttons.push(
            new ButtonBuilder()
              .setCustomId(`wf:resume:${row.id}`)
              .setLabel(workflowActionLabel("resume", row, now))
              .setStyle(ButtonStyle.Primary)
          );
        }
        if (actions.includes("cancel")) {
          buttons.push(
            new ButtonBuilder()
              .setCustomId(`wf:cancel:${row.id}`)
              .setLabel(workflowActionLabel("cancel", row, now))
              .setStyle(ButtonStyle.Danger)
          );
        }
        if (buttons.length > 0) {
          components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons));
        }
      }
    }
    components.push(workflowNavigation(page, pageCount));

    // Discord limits the whole embed to 6000 characters, independently of each field's 1024.
    // Trim optional sections while preserving fields used by controls.
    const footerText = embed.data.footer?.text ?? "";
    const overhead =
      (embed.data.title?.length ?? 0) +
      (embed.data.description?.length ?? 0) +
      footerText.length;
    const fitted = fitEmbedFields(
      (embed.data.fields ?? []).map((f) => ({
        name: f.name,
        value: f.value,
        required: requiredFieldNames.has(f.name),
      })),
      overhead
    );
    if (fitted.dropped > 0) {
      embed.setFields(fitted.fields);
      embed.setFooter({
        text: `${footerText ? `${footerText} · ` : ""}${fitted.dropped} section(s) hidden to fit Discord's embed limit`,
      });
    }

    return { embeds: [embed], components, page };
  }

  private async compactSessionFromThread(
    channelRef: { platform: string; id: string },
    opened: SessionRecord
  ): Promise<{ newSessionId: string; summary: string }> {
    // A card's copy of the record can predate a settings change.
    const record = this.store.get(opened.id) ?? opened;
    const compactBinding = this.router.describeConfig(record);
    const compactAgentId = compactBinding.agent.value;
    const compactLocation = compactBinding.location.value;
    const profile = this.router.getProfile(compactAgentId, compactLocation);
    if (!profile) throw new Error(`Agent profile "${compactAgentId}" not found.`);
    // Temporary compaction runtimes follow the same agent restrictions as ordinary turns.
    this.router.assertAgentAllowedForRecord(record, profile.id);
    const manager = this.sessionManagerFor(profile, compactAgentId, compactLocation);
    if (typeof this.adapter.fetchThreadMessages !== "function") {
      throw new Error("Chat adapter does not support fetching thread messages.");
    }

    const cwd = this.effectiveCwd(record);
    const rawMessages = await this.adapter.fetchThreadMessages(channelRef);
    if (rawMessages.length === 0) {
      throw new Error("No messages found in this Discord thread to reconstruct.");
    }

    const transcript = rawMessages
      .map((m) => {
        const role = m.authorIsBot ? "Agent" : "Human";
        const label = !m.authorIsBot && m.authorName ? `${role} (${m.authorName})` : role;
        return `${label}: ${m.text}`;
      })
      .join("\n");
    let sanitizedTranscript = transcript
      .split("\n")
      .map((line) =>
        line.length > 2000 ? line.substring(0, 2000) + " ... [Line truncated]" : line
      )
      .join("\n");

    const compactionModel = this.compactionModelFor(compactAgentId, compactLocation);
    if (!compactionModel) {
      throw new Error(`Compact from Thread is not supported for agent profile \`${compactAgentId}\``);
    }
    const promptTemplate = await fsp.readFile(path.join(this.config.REPOS_ROOT, "compact.md"), "utf8");
    const compactAddendum =
      "\n\nIMPORTANT: This is a full thread reconstruction from Discord history. " +
      "The transcript below contains the ENTIRE conversation. You MUST cover " +
      "the full conversation from start to finish in your summary. Give " +
      "special emphasis to the most RECENT work (the last ~30% of the " +
      "transcript) — that is the current state the user needs to resume from. " +
      "Do NOT spend excessive detail on early/introductory messages at the " +
      "expense of recent ones. If the analysis section is getting very long, " +
      "abbreviate the early parts and expand on the latest work.\n";
    const fullTemplate = promptTemplate + compactAddendum;
    const templateOverhead = fullTemplate.length + "\n\nConversation Transcript:\n".length;
    sanitizedTranscript = fitTranscriptToWindow(
      sanitizedTranscript,
      templateOverhead,
      this.compactionWindowFor(compactAgentId, compactLocation, compactionModel)
    );
    this.logger.info(
      {
        channelId: channelRef.id,
        msgCount: rawMessages.length,
        transcriptChars: sanitizedTranscript.length,
        model: compactionModel,
      },
      "compact-thread: transcript assembled"
    );

    const runAgent = this.makeCompactionRunAgent(profile, manager, {
      bindingThread: channelRef,
      model: compactionModel,
      cwd,
      effort: "low",
      location: compactLocation,
      restrictionChannelId: record.parentRef ?? record.channelRef,
    });
    const summaryText = (await runAgent(
      `${fullTemplate}\n\nConversation Transcript:\n${sanitizedTranscript}`,
      "compact-thread",
    )).trim();
    if (!summaryText.trim()) {
      throw new Error("Agent completed but returned an empty summary.");
    }

    const newSessionId = await this.seedNewSession({
      profile,
      restrictionChannelId: record.parentRef ?? record.channelRef,
      cwd,
      location: compactLocation,
      sessionId: record.id,
      model: compactBinding.model.value,
      ...(compactBinding.effort.value ? { effort: compactBinding.effort.value } : {}),
      summary: summaryText,
    });
    assertConversationFits(this.router, this.store.get(record.id) ?? record,
      { agent: compactAgentId, location: compactLocation, cwd }, newSessionId);
    await this.router.invalidate(record.id);
    this.store.upsert({
      ...(this.store.get(record.id) ?? record),
      acpSessionId: newSessionId,
      updatedUtc: new Date().toISOString(),
    }, { source: "Orchestrator.compactSessionFromThread", cause: "attach compacted provider session" });
    await this.identityEffects.flush(record.id);
    return { newSessionId, summary: summaryText };
  }

  private async migrateThreadAgentModelAndRebuild(
    channel: ChannelRef,
    record: SessionRecord,
    agentId: string,
    model: string
  ): Promise<{ newSessionId: string; summary: string }> {
    const profile = this.router.getProfile(agentId);
    if (!profile) {
      throw new Error(
        this.router.unregisteredAgentMessage(agentId, `Unknown agent \`${agentId}\`.`)
      );
    }

    await this.router.invalidate(record.id);
    const cfg = this.store.readConfig(record);
    cfg.model = model;
    cfg.lastContextUsage = undefined;
    const configJson = this.store.writeConfig(cfg);
    this.persistConfig(record, cfg);
    this.store.upsert({
      ...record,
      configJson,
      agentId,
      acpSessionId: "",
      updatedUtc: new Date().toISOString(),
    }, { source: "Orchestrator.migrateThreadAgentModelAndRebuild", cause: `operator requested migration to ${agentId}/${model}` });
    const overlay = this.configMutation.applyThreadOverlay({
      threadId: channel.id,
      ...(channel.parentId ? { parentRef: channel.parentId } : {}),
      changes: { agent: agentId, model },
      actor: { id: null, name: null },
    });
    if (!overlay.ok) {
      this.logger.warn(
        { err: overlay.error, threadId: channel.id },
        "thread migration overlay write failed"
      );
    }
    await this.identityEffects.flush(record.id);

    const freshRecord = this.store.get(record.id);
    if (!freshRecord) throw new Error(`Session record \`${record.id}\` disappeared during migration.`);
    return this.compactSessionFromThread(
      { platform: channel.platform, id: channel.id },
      freshRecord
    );
  }

  /**
   * Prefer a native fork for a non-owner's copy; otherwise rebuild deterministically from Discord history.
   * Failures preserve the current session and log the cause.
   */
  private async ensureOwnSession(record: SessionRecord, channel: ChannelRef): Promise<void> {
    if (!record.acpSessionId) return;
    const holders = this.store.findByAcpSessionId(record.acpSessionId);
    const owner = holders[0];
    if (!owner || owner.id === record.id || !holders.some((row) => row.id === record.id)) return;
    const shared = record.acpSessionId;
    // One attempt per thread per boot: a rebuild is a billable seed turn.
    if (this.sharedSessionAttempts.has(record.id)) return;
    this.sharedSessionAttempts.add(record.id);
    try {
      const forked = await this.router.forkSharedSession(record);
      if (!forked) {
        await this.router.invalidate(record.id, { clearAcpSession: false });
        const rebuilt = await this.rebuildThreadInQueue(record);
        if (!rebuilt.attached) throw new Error(`rebuild did not attach: ${rebuilt.attachmentReason}`);
      }
      Object.assign(record, this.store.get(record.id));
      if (record.acpSessionId === shared) throw new Error("the thread still has the shared session");
      this.logger.info({ thread: record.channelRef, owner: owner.channelRef, shared, own: record.acpSessionId, forked: !!forked },
        "thread shared an ACP session with another thread; gave it its own copy");
      await this.postResumeNotice(channel.id,
        `🔀 This thread was sharing a conversation with <#${owner.channelRef}>. It now has its own copy`
          + `${forked ? "" : " rebuilt from this thread's history"}, so the two continue separately.`);
    } catch (err) {
      this.logger.warn({ err, thread: record.channelRef, owner: owner.channelRef, shared },
        "could not give this thread its own session; the turn continues on the shared one");
    }
  }

  private queueRebuild<T>(channel: ChannelRef,
    work: (record: SessionRecord, beforeAttach: () => void) => Promise<T>,
    notifyWaiting: ((text: string) => Promise<unknown>) | null = text => this.adapter.sendMessage(channel, text)): Promise<T> {
    const queueRef = this.queueChannelRef(channel.id, channel.platform);
    const busy = this.channelQueues.has(queueRef);
    let queueHeld = true;
    const queued = this.queueOnChannel(queueRef, async fence => {
      const beforeAttach = (): void => {
        this.assertQueueFence(fence);
        if (!queueHeld) throw new Error("The rebuild was dropped after its queue position was released.");
      };
      beforeAttach();
      const bound = this.recordForChannel(channel.id, channel.platform);
      if (!bound) throw new Error("No session record is bound to this thread.");
      await this.router.applyPendingRuntimeTransition(bound.id);
      beforeAttach();
      const record = this.store.get(bound.id);
      if (!record) throw new Error("No session record is bound to this thread.");
      return work(record, beforeAttach);
    }).catch(error => { queueHeld = false; throw error; });
    if (busy && notifyWaiting) this.trackContinuation(Promise.resolve()
      .then(async () => { await notifyWaiting("The rebuild will start when the current reply finishes."); })
      .catch(err => this.logger.warn({ err, channel: channel.id }, "rebuild waiting notice failed")));
    return queued;
  }

  /** External tools acknowledge busy targets; repair paths already inside the FIFO stay inline. */
  async rebuildThreadFromDiscord(record: SessionRecord): Promise<RebuildThreadOutcome> {
    const channel = { platform: record.platform, id: record.channelRef };
    const busy = this.channelQueues.has(this.queueChannelRef(channel.id, channel.platform));
    let card: RebuildCardSession<MessageRef> | undefined;
    const queued = this.queueRebuild(channel, (live, beforeAttach) =>
      this.rebuildThreadInQueue(live, beforeAttach, undefined, posted => { card = posted; }));
    if (!busy) return queued;
    this.trackContinuation(queued.then(() => undefined, async error => {
      this.logger.warn({ err: error, channel: channel.id }, "queued cross-thread rebuild failed");
      if (card?.isLive) await card.fail(firstErrorLine(error));
      else await this.adapter.sendMessage(channel, `Queued rebuild failed: ${firstErrorLine(error)}. /seamadmin rebuild tries again.`)
        .catch(err => this.logger.warn({ err, channel: channel.id }, "queued rebuild failure notice failed"));
    }));
    return { queued: true };
  }

  private async rebuildThreadInQueue(record: SessionRecord, beforeAttach?: () => void, deliveryChannel?: ChannelRef,
    onCard?: (card: RebuildCardSession<MessageRef>) => void, observedAtStart?: string): Promise<{
    newSessionId: string;
    agent: string;
    model: string;
    contextWindow: number;
    attached: boolean;
    attachmentReason: string;
  }> {
    const live = this.store.get(record.id);
    if (!live) throw new Error("Target session disappeared before Rebuild started.");
    const channel: ChannelRef = deliveryChannel ?? {
      platform: live.platform,
      id: live.channelRef,
      ...(live.parentRef ? { parentId: live.parentRef } : {}),
    };
    const result = await this.reconstructSessionFromDiscord({
      record: live,
      channel,
      observedAtStart: observedAtStart ?? live.acpSessionId,
      attachIntent: "attach",
      beforeAttach,
      onCard,
    });
    return {
      newSessionId: result.newSessionId,
      agent: result.destination.agentId,
      model: result.destination.model,
      contextWindow: result.destination.contextWindow,
      attached: result.attachment.attached,
      attachmentReason: result.attachment.reason,
    };
  }

  private async reconstructSessionFromDiscord(args: {
    record: SessionRecord;
    channel: ChannelRef;
    observedAtStart: string;
    attachIntent: AttachIntent;
    onProgress?: (msg: string) => void;
    beforeAttach?: () => void;
    onCard?: (card: RebuildCardSession<MessageRef>) => void;
  }): Promise<{
    newSessionId: string;
    attachment: AttachOutcome;
    seed: ReturnType<typeof assembleReconstruction>;
    destination: { agentId: string; model: string; contextWindow: number };
  }> {
    const { channel, observedAtStart, attachIntent, onProgress } = args;
    const sourceName = channel.platform === "google-chat" ? "Google Chat" : "Discord";
    const record = args.record.parentRef ? args.record : await this.bindThreadRecord(channel);
    const log = (m: string) => {
      onProgress?.(m);
      this.logger.info({ rebuild: channel.id }, m);
    };

    const described = this.router.describeConfig(record);
    const agentId = described.agent.value;
    const destinationModel = described.model.value;
    const cardStyle = this.plugins.statusCards.decorate({ state: "Working", agentId, model: destinationModel,
      style: statusCardStyleForRender(described), gifOn: false }).style ?? "full";
    const card = new RebuildCardSession<MessageRef>(cardStyle, {
      post: (panel) => this.postRebuildPanel(channel, panel),
      edit: (ref, panel) => this.editRebuildPanel(ref, panel),
    }, {
      debounceMs: STATUS_EDIT_DEBOUNCE_MS,
      heartbeatMs: STATUS_HEARTBEAT_MS,
    });
    await card.start({ agentId, model: destinationModel, sourceName });
    args.onCard?.(card);
    try {
      const profile = this.router.getProfile(agentId, described.location.value);
      if (!profile) {
        throw new ReconstructionUnavailableError(`Agent profile "${agentId}" not found.`);
      }
      const seamBotId = this.adapter.getBotUserId?.(channel);
      if (!seamBotId) {
        throw new ReconstructionUnavailableError("Rebuild cannot identify the Seam bot user id.");
      }
      if (typeof this.adapter.fetchMessagePage !== "function") {
        throw new ReconstructionUnavailableError("Chat adapter does not support paged thread history.");
      }

      const cfg = this.store.readConfig(record);
      const catalogModels = this.modelCatalog.models({
        agentId,
        location: described.location.value,
      }, { includeHidden: true });
      const catalogEntry = this.modelCatalog.model(
        { agentId, location: described.location.value },
        destinationModel
      );
      if (!catalogEntry) {
        throw new ReconstructionUnavailableError(
          `Model catalog for ${agentId}@${described.location.value} is warming/unavailable.`
        );
      }
      const catalogDefault = this.modelCatalog.model(
        { agentId, location: described.location.value },
        "default"
      );
      const resolved = resolveContextWindow({
        agentId,
        model: catalogEntry.id,
        identity: this.contextBudgetIdentity(record),
        defaultModel: catalogDefault?.id,
        lastContextUsage: cfg.lastContextUsage,
        catalogModels: catalogModels.map((model) => ({
          modelId: model.id,
          contextLimit: model.context.effective ?? undefined,
        })),
        // Model intelligence exposes a total/ambiguous context_window, not
        // a binding-qualified prompt budget. It is not an input-limit fallback.
      });
      const contextWindow = resolved.window;
      const budgetTokens = resolved.budgetTokens;
      await card.setStage("starting", { contextWindow, budgetTokens });
      log(`destination ${profile.id} · ${destinationModel} · window ${contextWindow} · 60% budget ${budgetTokens}`);
      await card.setStage("fetching");

      const reader = new MessageReader(
        { fetchMessagePage: (threadId, request) => this.adapter.fetchMessagePage!(threadId, request) },
        { logger: this.logger, interPageDelayMs: 180 }
      );
      const walked = await reader.walkThread(channel.id, { maxPages: 500 });
      // Completeness of RETRIEVAL, judged before anything is projected. An
      // incomplete walk is refused outright: attaching the tail of a thread as
      // if it were the whole thing is worse than not rebuilding. This is a
      // separate question from budget omission below, which happens only after
      // the full history is in hand and is reported on its own line.
      if (walked.truncated) {
        throw new ReconstructionUnavailableError(
          walked.truncatedReason === "cursor-stalled"
            ? `Rebuild stopped: ${sourceName} stopped advancing through thread history before it was exhausted.`
            : `Rebuild stopped: ${sourceName} history exceeded the page cap before the thread was exhausted.`
        );
      }
      log(`fetched ${walked.messages.length} ${sourceName} post(s)`);
      await card.setStage("fetching", { discordPosts: walked.messages.length });

      const logical = projectDiscordConversation(walked.messages, { seamBotId });
      if (logical.length === 0) {
        throw new ReconstructionUnavailableError(`No reconstructable ${sourceName} messages remain after filtering.`);
      }

      const preset = resolveChannelPreset(this.config, record.parentRef ?? record.channelRef, record.channelRef);
      const seed = assembleReconstruction({
        messages: logical,
        sourceName,
        contextWindow,
        budgetTokens,
        sourcePostCount: logical.reduce((n, message) => n + message.sourcePostIds.length, 0),
        ...(preset.riders.length ? { riders: preset.ridersByScope } : {}),
        onNormalizeError: ({ messageId }) => {
          this.logger.warn(
            { rebuild: channel.id, messageId },
            "reconstruction normalize failed; using uncompressed message"
          );
        },
      });
      log(
        `projected ${seed.projectedLogicalCount} logical · retained ${seed.retainedLogicalCount} · omitted ${seed.omittedLogicalCount} · ~${seed.estimatedTokens} tokens`
      );
      await card.setStage("assembled", {
        discordPosts: walked.messages.length,
        projectedLogicalCount: seed.projectedLogicalCount,
        retainedLogicalCount: seed.retainedLogicalCount,
        omittedLogicalCount: seed.omittedLogicalCount,
        estimatedTokens: seed.estimatedTokens,
      });

      await card.setStage("seeding");
      const cwd = described.cwd.value;
      const newSessionId = await this.seedNewSession({
        profile,
        restrictionChannelId: record.parentRef ?? record.channelRef,
        cwd,
        location: described.location.value,
        sessionId: record.id,
        ...(destinationModel ? { model: destinationModel } : {}),
        ...(described.effort?.value ? { effort: described.effort.value } : {}),
        summary: seed.text,
        leadIn: null,
      });
      await card.setStage("attaching");
      args.beforeAttach?.();
      const attachment = await this.attachCompactedSession({
        record,
        sourceId: observedAtStart,
        newId: newSessionId,
        observedAtStart,
        intent: attachIntent,
      });
      const stats: RebuildSuccessStats = {
        agentId: profile.id,
        sourceName,
        model: destinationModel,
        contextWindow,
        sourcePostCount: seed.sourcePostCount,
        projectedLogicalCount: seed.projectedLogicalCount,
        retainedLogicalCount: seed.retainedLogicalCount,
        omittedLogicalCount: seed.omittedLogicalCount,
        estimatedTokens: seed.estimatedTokens,
        budgetTokens: seed.budgetTokens,
        ...(seed.transformSavedTokens ? { transformSavedTokens: seed.transformSavedTokens } : {}),
        newSessionId,
        attachment,
        attachLine: describeAttachOutcome(attachment, { newId: newSessionId, sourceId: observedAtStart }),
      };
      await card.succeed(stats);
      return {
        newSessionId,
        attachment,
        seed,
        destination: { agentId, model: destinationModel, contextWindow },
      };
    } catch (err) {
      await card.fail(firstErrorLine(err));
      throw err;
    } finally {
      card.dispose();
    }
  }

  private async postRebuildPanel(
    channel: ChannelRef,
    panel: StructuredPanel
  ): Promise<MessageRef | undefined> {
    try {
      if (this.adapter.sendPanel) return await this.adapter.sendPanel(channel, panel);
      return await this.adapter.sendMessage(channel, serializePanelText(panel));
    } catch (err) {
      this.logger.warn({ err, channel: channel.id }, "rebuild card post failed");
      return undefined;
    }
  }

  private async editRebuildPanel(ref: MessageRef, panel: StructuredPanel): Promise<void> {
    try {
      if (this.adapter.editPanel) await this.adapter.editPanel(ref, panel);
      else await this.adapter.editMessage(ref, serializePanelText(panel));
    } catch (err) {
      this.logger.warn({ err, channel: ref.channel.id }, "rebuild card edit failed");
    }
  }

  private async cmdRebuild(i: ChatInputCommandInteraction): Promise<void> {
    const admins = this.config.SEAM_CONFIG_ADMIN_USER_IDS;
    if (admins && admins.size > 0 && !admins.has(i.user.id)) {
      await replyToInteraction(i, { content: "🔒 `/seamadmin rebuild` is admin-only.", flags: MessageFlags.Ephemeral });
      return;
    }
    const channel = this.channelRefFromInteraction(i);
    const record = channel ? this.store.getByChannel(channel.platform, channel.id) : null;
    if (!channel || !record) {
      await replyToInteraction(i, { content: "No session record is bound to this thread.", flags: MessageFlags.Ephemeral });
      return;
    }
    const observedAtStart = record.acpSessionId;
    await replyToInteraction(i, {
      content: this.channelQueues.has(this.queueChannelRef(channel.id, channel.platform))
        ? "The rebuild will start when the current reply finishes." : "Rebuild is running in this thread.",
      flags: MessageFlags.Ephemeral,
    });
    try {
      await this.queueRebuild(channel, (live, beforeAttach) =>
        this.rebuildThreadInQueue(live, beforeAttach, channel, undefined, observedAtStart), null);
    } catch (err) {
      this.logger.error({ err, channelId: channel.id }, "slash rebuild failed");
      await i.followUp({ content: `Rebuild failed: ${err instanceof Error ? err.message : String(err)}. /seamadmin rebuild tries again.`, flags: MessageFlags.Ephemeral })
        .catch(error => this.logger.warn({ err: error, channelId: channel.id }, "rebuild command failure reply unavailable"));
    }
  }

  private async cmdCompactThread(i: ChatInputCommandInteraction): Promise<void> {
    const admins = this.config.SEAM_CONFIG_ADMIN_USER_IDS;
    if (admins && admins.size > 0 && !admins.has(i.user.id)) {
      await replyToInteraction(i, { content: "🔒 `/seamadmin compact-thread` is admin-only.", flags: MessageFlags.Ephemeral });
      return;
    }
    const channel = this.channelRefFromInteraction(i);
    const record = channel ? this.store.getByChannel(channel.platform, channel.id) : null;
    if (!channel || !record) {
      await replyToInteraction(i, { content: "No session record is bound to this thread.", flags: MessageFlags.Ephemeral });
      return;
    }

    const agentOption = i.options.getString("agent");
    const modelOption = i.options.getString("model");
    await replyToInteraction(i, { content: "🧵 Compacting from thread…", flags: MessageFlags.Ephemeral });
    try {
      let result: { newSessionId: string; summary: string };
      if (agentOption !== null || modelOption !== null) {
        const resolved = this.router.describeConfig(record);
        const agentId = agentOption?.trim() || resolved.agent.value;
        const profile = this.router.getProfile(agentId);
        if (!profile) {
          throw new Error(
            this.router.unregisteredAgentMessage(agentId, `Unknown agent \`${agentId}\`.`)
          );
        }
        const location = this.router.describeConfig(record).location.value;
        const model = modelOption?.trim() || (agentOption !== null
          ? this.modelCatalog.model({ agentId, location }, "default")?.id ?? "default"
          : this.router.describeConfig(record).model.value);
        if (!model) throw new Error("Target model must be a non-empty string.");
        result = await this.migrateThreadAgentModelAndRebuild(channel, record, agentId, model);
      } else {
        result = await this.compactSessionFromThread(channel, record);
      }
      const preview = result.summary.trim().slice(0, 1200);
      await replyToInteraction(i,
        `🧵 Compact from Thread complete.\nNew session: \`${result.newSessionId}\`\n\n**Summary:**\n${preview}${result.summary.trim().length > 1200 ? "…" : ""}`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error({ err, channelId: channel.id }, "slash compact-thread failed");
      await replyToInteraction(i, `❌ Compact from Thread failed: ${message}`);
    }
  }

  public async runPendingThreadMigration(): Promise<void> {
    const sentinelPath = path.join(this.config.DATA_DIR, ".migrate-threads.json");
    const plan = await loadThreadMigrationPlan(sentinelPath);
    if (!plan) return;

    const outcomes = await runThreadMigrationPool(
      plan.threadIds,
      plan.concurrency,
      async (threadId) => {
        const channel = { platform: PLATFORM, id: threadId };
        try {
          const record = this.store.getByChannel(PLATFORM, threadId);
          if (!record) throw new Error("No Discord session record is bound to this thread.");
          const result = await this.migrateThreadAgentModelAndRebuild(
            {
              ...channel,
              ...(record.parentRef ? { parentId: record.parentRef } : {}),
            },
            record,
            plan.agentId,
            plan.model
          );
          this.logger.info(
            { threadId, newSessionId: result.newSessionId },
            "boot thread migration succeeded"
          );
          await this.adapter.sendMessage(
            channel,
            `🔧 Migrated to \`${plan.agentId}\` / \`${plan.model}\` and rebuilt from thread history. New session \`${result.newSessionId}\`.`
          ).catch((err) =>
            this.logger.warn({ err, threadId }, "migration result post failed")
          );
          return result;
        } catch (err) {
          const failure = err instanceof Error ? err : new Error(String(err));
          this.logger.warn({ err: failure, threadId }, "boot thread migration failed");
          await this.adapter.sendMessage(
            channel,
            `❌ Thread migration to \`${plan.agentId}\` / \`${plan.model}\` failed: ${failure.message}`
          ).catch((postErr) =>
            this.logger.warn({ err: postErr, threadId }, "migration failure post failed")
          );
          throw failure;
        }
      }
    );

    const succeeded = outcomes.filter((outcome) => outcome.ok).length;
    const failed = outcomes.length - succeeded;

    const donePath = path.join(this.config.DATA_DIR, ".migrate-threads.done.json");
    await fsp.unlink(donePath).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    });
    await fsp.rename(sentinelPath, donePath);
    this.logger.info(
      { succeeded, failed, total: outcomes.length },
      "boot thread migration complete"
    );
  }

  /** Privileged, ephemeral global metadata. Never reachable through a model's
   * caller-supplied thread/scope argument; recheck the Discord actor here. */
  private async cmdScheduledWork(i: ChatInputCommandInteraction): Promise<void> {
    if (isBridgeAdminRefused(this.config, i.user.id)) {
      await replyToInteraction(i, { content: BRIDGE_ADMIN_REFUSAL, flags: MessageFlags.Ephemeral });
      return;
    }
    const work = this.scheduledActivity?.snapshot() ?? [];
    const lines = [
      `Restart ${this.restartPending ? "pending" : "not pending"}: ${this.activeTurns} turn accounting token(s), ${this.inboundWork.size} admitted handler(s).`,
      `${work.length} active scheduled occurrence(s), included in those tokens; live schedules may have nested turn tokens.`,
      ...work.map(scheduledActivityLine),
      "This view attributes scheduled work; the bounded shutdown quiesce also tracks other turns and handlers.",
    ];
    const content = lines.join("\n");
    await replyToInteraction(i, content.length <= 1800 ? { content, flags: MessageFlags.Ephemeral } : {
      content: "Scheduled blocker metadata attached (admin-only).",
      files: [new AttachmentBuilder(Buffer.from(content), { name: "scheduled-work.txt" })],
      flags: MessageFlags.Ephemeral,
    });
  }

  private makeSessionActions(record: SessionRecord, profile: AgentAdapter, manager: ISessionManager,
    binding: CatalogBinding, cwd: string): SessionActions {
    return new SessionActions({
      record, manager, cwd, profile, binding, store: this.store, router: this.router, logger: this.logger,
      services: {
        modelCatalog: this.modelCatalog, reposRoot: this.config.REPOS_ROOT,
        compactionModel: (b) => this.compactionModelFor(b.agentId, b.location),
        compactionWindow: (b, model) => this.compactionWindowFor(b.agentId, b.location, model),
        launch: (args) => this.launchForLocation(args), cleanup: (args) => this.deleteThrowawaySession(args),
        seed: (args) => this.seedNewSession(args), buildSeed: (args) => this.buildDefaultCompactionSeed(args),
        rebuild: args => this.queueRebuild(args.channel, (record, beforeAttach) =>
          this.reconstructSessionFromDiscord({ ...args, record, beforeAttach })),
        compactFromThread: (channel, record) => this.compactSessionFromThread(channel, record),
        premium: (record, opts) => this.compactThread(record, opts),
        adoptMigration: (record, selection, actor) => this.getRuntimeTransition().adoptMigratedSession(record, selection, actor),
      },
    });
  }

  private installSessionBrowser(): Promise<void> {
    const resolve = (record: SessionRecord, binding: CatalogBinding) => {
      const profile = this.router.getProfile(binding.agentId, binding.location);
      if (!profile) throw new Error(`Agent profile "${binding.agentId}" at "${binding.location}" not found.`);
      const manager = this.sessionManagerFor(profile, binding.agentId, binding.location);
      return { profile, manager };
    };
    const facade: SessionBrowserFacade = {
      open: async invocation => {
        if (!invocation.threadId) { await invocation.reply("Use inside a thread."); return; }
        const record = this.router.ensureSessionRecord({ platform: PLATFORM, channelRef: invocation.threadId,
          ...(invocation.parentId ? { parentRef: invocation.parentId } : {}), cwd: this.config.REPOS_ROOT });
        const described = this.router.describeConfig(record);
        const binding = { agentId: described.agent.value, location: described.location.value };
        let resolved: ReturnType<typeof resolve>;
        try { resolved = resolve(record, binding); }
        catch (error) { await invocation.reply((error as Error).message); return; }

        return { actions: this.makeSessionActions(record, resolved.profile, resolved.manager, binding, this.effectiveCwd(record)),
          reply: invocation.cardReply! };
      },
      resume: snapshot => {
        const { record, binding, cwd } = JSON.parse(snapshot) as { record: SessionRecord; binding: CatalogBinding; cwd: string };
        const { profile, manager } = resolve(record, binding);
        return this.makeSessionActions(record, profile, manager, binding, cwd);
      },
      reply: (target, userId, channelId) => this.adapter.restoreBrowserReply!(target, userId, channelId),
      click: browserClick, collectParked: (reply, recordId) => this.deliverParkedCardResults(reply, recordId),
      runJob: work => this.runCardJob(work), track: work => this.trackedCardWork(work),
      settle: input => this.settleLongJobCard(input), repoDisplay: cwd => this.repoDisplay(cwd),
    };
    return this.plugins.loadBuiltins([{ id: "session-browser",
      load: async () => (await import("../../plugins/session-browser/index.js")).sessionBrowserPlugin(facade) }]);
  }

  private async cmdTools(i: ChatInputCommandInteraction): Promise<void> {
    const record = this.recordFromInteraction(i);
    if (!record) {
      await replyToInteraction(i, { content: "Use inside a thread.", flags: MessageFlags.Ephemeral });
      return;
    }
    const action = i.options.getString("action", true);
    const list = parseCsv(i.options.getString("list") ?? "");
    const cfg = this.store.readConfig(record);
    if (action === "allow") cfg.availableTools = list;
    else if (action === "exclude") cfg.excludedTools = list;
    this.persistConfig(record, cfg);
    await this.router.invalidate(record.id);
    await this.identityEffects.flush(record.id);
    await replyToInteraction(i, {
      content: `Tool ${action} list: ${list.length === 0 ? "(cleared)" : "`" + list.join(", ") + "`"}. Next turn starts a fresh runtime.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  /** Rebuild this thread from Discord after a successful `/seam config set`. */
  private async configSetRebuildNote(record: SessionRecord, channel: ChannelRef): Promise<string> {
    try {
      const result = await this.queueRebuild(channel, (live, beforeAttach) => this.rebuildThreadInQueue(live, beforeAttach, channel));
      const outcome = result.attached ? "🏗️ Rebuilt from Discord."
        : `⚪ Rebuilt copy left unattached (${result.attachmentReason}).`;
      return (
        `\n\n${outcome} New session: \`${result.newSessionId}\`. ` +
        `Destination: \`${result.agent}\` · \`${result.model}\` · ` +
        `window ${result.contextWindow}.`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn({ err, sessionId: record.id }, "config set rebuild failed");
      return `\n\n❌ Rebuild failed: ${message}`;
    }
  }

  private configSetRequest(i: ChatInputCommandInteraction) { return configSetRequest(i.options); }

  /**
   * Side-effect-free validation shared by `/seam config set` and configured
   * `/seam new`. The latter passes a preview record rooted at the destination
   * parent, so an invalid request refuses only that requested creation; existing
   * threads and every other agent capability remain available.
   */
  private async prepareConfigSet(record: SessionRecord, channel: ChannelRef, request: ConfigSetRequest) { return this.getConfigApplyPlan().prepareConfigSet(record, channel, request); }

  private configSetSummary(effective: ReturnType<SessionRouter["describeConfig"]>) { return configSetSummary(effective, repo => this.repoDisplay(repo)); }

  /** Apply a previously validated request. New threads skip retirement: no ACP runtime exists yet. */
  private async applyPreparedConfigSet(
    record: SessionRecord,
    channel: ChannelRef,
    request: ConfigSetRequest,
    prepared: PreparedConfigSet,
    actor: { id: string; name: string },
    opts: { retireRuntime: boolean; applyName: boolean }
  ): Promise<
    | { ok: true; record: SessionRecord; effective: ReturnType<SessionRouter["describeConfig"]>; restartRequested: boolean; pending?: boolean }
    | { ok: false; message: string; rollbackError: string }
  > {
    return this.getConfigApplyPlan().applyPreparedConfigSet(record, channel, request, prepared, actor, opts);
  }

  private async cmdConfigSet(i: ChatInputCommandInteraction) { await this.configUi.ready; return this.configUi.ui.cmdConfigSet(this.configUi.interaction(i)); }

  private async cmdRepos(i: ChatInputCommandInteraction): Promise<void> {
    const threadId = i.channel?.isThread() ? i.channelId : undefined;
    const dirs = await this.listHostWorkspacePaths(threadId);
    const location = resolveThreadLocation(this.config, threadId);
    if (!dirs) {
      await replyToInteraction(i, {
        content: `Host \`${location}\` did not report a workspace root.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (dirs.length === 0) {
      await replyToInteraction(i, {
        content: `No workspaces on \`${location}\`.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const lines = dirs.slice(0, 50).map((d) => `- ${path.basename(d)}`);
    await replyToInteraction(i, {
      content: `**Repos @ ${location}**\n${this.renderer.codeBlock(lines.join("\n"))}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  /**
   * `/seam config detach state:detached|attached` (#80). Marks THIS thread so
   * it behaves like a plain Discord thread: allowlisted users can chat, the
   * bot does not reply and does not bind a session. Persistence is a raw
   * boolean on the thread preset (`threads.<id>.detached`). Does NOT create a
   * session row (D10: key the write on channelId). Does NOT delete an existing
   * session row or clear acp_session_id (D6). Not lock-exempt and not
   * participant-allowed (D5) — admin immunity is what lets an operator run this in
   * a locked school channel.
   *
   * v1 inbound hole: schedules / wakes / watches / handoffs / steer still
   * fire; this command only flips the message-gate flag.
   */
  private async cmdDetach(i: ChatInputCommandInteraction): Promise<void> {
    if (!i.channel?.isThread()) {
      await replyToInteraction(i, {
        content: "Run this inside the thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const state = i.options.getString("state", true);
    const detached = state === "detached";
    const threadId = i.channelId;
    const parentRef = i.channel.parentId ?? undefined;

    // D10 route (a): persist keyed only on channelId, no ensureSessionRecord.
    // Write + hot-reload FIRST (D7) so a racing message cannot start a new turn.
    const result = this.configMutation.applyThreadDetached({
      threadId,
      parentRef,
      detached,
      actor: { id: i.user.id, name: i.user.displayName ?? i.user.username },
    });
    if (!result.ok) {
      await replyToInteraction(i, { content: result.error, flags: MessageFlags.Ephemeral });
      return;
    }

    // D7: abort any in-flight turn AFTER the flag is visible. Lookup only —
    // never upsert a session just to cancel one that doesn't exist.
    if (detached) {
      const record = this.store.get(makeSessionId(PLATFORM, threadId));
      if (record) {
        await this.router.abortTurn(record.id, { force: true });
      }
    }

    await replyToInteraction(i, {
      content: detached
        ? "This thread is detached — the bot will not reply here. Re-attach with `/seam config detach state:attached`."
        : "This thread is attached — the next allowlisted message will start (or resume) a session.",
      flags: MessageFlags.Ephemeral,
    });
  }

  /**
   * `/seam config tts` with no options opens the settings card.
   * Passing state/voice/pace/style applies immediately (no card).
   */
  private async cmdTts(i: ChatInputCommandInteraction): Promise<void> {
    if (!i.channel?.isThread()) {
      await replyToInteraction(i, {
        content: "Run this inside the thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const stateRaw = i.options.getString("state");
    const voiceRaw = i.options.getString("voice")?.trim();
    const paceRaw = i.options.getString("pace");
    const styleRaw = i.options.getString("style");
    const speechCause = threadTtsDisabledReason(this.config, i.channelId);
    if (stateRaw === "on" && !voiceRaw && speechCause) {
      await replyToInteraction(i, { content: `Default TTS voice is disabled: ${speechCause}. Set a thread voice with /seam config tts voice:…`, flags: MessageFlags.Ephemeral });
      return;
    }
    if (!stateRaw && !voiceRaw && !paceRaw && !styleRaw) {
      await this.openTtsEditor(i);
      return;
    }

    let voiceName: string | undefined;
    if (voiceRaw) {
      const known = findGeminiTtsVoice(voiceRaw);
      if (!known) {
        await replyToInteraction(i, {
          content: `Unknown voice \`${voiceRaw}\`. Pick from the autocomplete list, or open \`/seam config tts\` and use Voice… for an in-thread sample.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      voiceName = known.name;
    }
    if (paceRaw && !isTtsPace(paceRaw)) {
      await replyToInteraction(i, { content: `Unknown pace \`${paceRaw}\`.`, flags: MessageFlags.Ephemeral });
      return;
    }
    if (styleRaw && !isTtsStyle(styleRaw)) {
      await replyToInteraction(i, { content: `Unknown style \`${styleRaw}\`.`, flags: MessageFlags.Ephemeral });
      return;
    }
    const threadId = i.channelId;
    const parentRef = i.channel.parentId ?? undefined;
    const result = this.configMutation.applyThreadOverlay({
      threadId,
      parentRef,
      changes: {
        ...(stateRaw ? { tts: stateRaw === "on" } : {}),
        ...(voiceName ? { ttsVoice: voiceName } : {}),
        ...(paceRaw && isTtsPace(paceRaw) ? { ttsPace: paceRaw } : {}),
        ...(styleRaw && isTtsStyle(styleRaw) ? { ttsStyle: styleRaw } : {}),
      },
      actor: { id: i.user.id, name: i.user.displayName ?? i.user.username },
    });
    if (!result.ok) {
      await replyToInteraction(i, { content: result.error, flags: MessageFlags.Ephemeral });
      return;
    }
    const resolvedVoice =
      voiceName ??
      resolveThreadTtsVoice(this.config, threadId) ??
      this.config.SEAM_GEMINI_TTS_VOICE;
    const voiceStyle = findGeminiTtsVoice(resolvedVoice)?.style;
    const voiceLabel = voiceStyle ? `${resolvedVoice} (${voiceStyle})` : resolvedVoice;
    const pace = resolveThreadTtsPace(this.config, threadId);
    const style = resolveThreadTtsStyle(this.config, threadId);
    const on = isThreadTtsEnabled(this.config, threadId);
    await replyToInteraction(i, {
      content:
        `TTS **${on ? "on" : "off"}** — voice **${voiceLabel}**, pace \`${pace}\`, style \`${style}\`.\n` +
        `Card: \`/seam config tts\` (no options).`,
      flags: MessageFlags.Ephemeral,
    });
  }

  private async openTtsEditor(i: ChatInputCommandInteraction): Promise<void> {
    const channel = this.channelRefFromInteraction(i);
    if (!channel || !i.channel?.isThread()) {
      await replyToInteraction(i, {
        content: "Run this inside the thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const cause = threadTtsDisabledReason(this.config, i.channelId);
    if (cause) {
      await replyToInteraction(i, { content: `Default TTS voice is disabled: ${cause}. Set a thread voice with /seam config tts voice:…`, flags: MessageFlags.Ephemeral });
      return;
    }
    if (!this.adapter.sendPanel) {
      await replyToInteraction(i, {
        content: "This platform cannot render the TTS settings card.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    // Acknowledge first — evicting a prior card can exceed Discord's 3s window
    // and surfaces as "The application did not respond".

    const threadId = i.channelId;
    const voice =
      resolveThreadTtsVoice(this.config, threadId) ?? this.config.SEAM_GEMINI_TTS_VOICE;
    const now = Date.now();
    const draft: TtsEditorDraft = {
      id: randomUUID(),
      threadId,
      ...(i.channel.parentId ? { parentRef: i.channel.parentId } : {}),
      userId: i.user.id,
      createdAt: now,
      updatedAt: now,
      snapshot: {
        tts: isThreadTtsEnabled(this.config, threadId),
        voice,
        pace: resolveThreadTtsPace(this.config, threadId),
        style: resolveThreadTtsStyle(this.config, threadId),
      },
      overlay: {},
      view: "hub",
      voiceIndex: voiceIndexFor(voice),
    };
    const evicted = this.ttsEditor.put(draft);
    if (evicted?.messageId) {
      await this.editTtsEditorCard(channel, evicted.messageId, renderTtsCancelled(evicted));
    }
    const ref = await this.adapter.sendPanel(channel, renderTtsHub(draft));
    this.ttsEditor.touch(draft.id, { messageId: ref.id });
    await replyToInteraction(i, {
      content: "TTS settings card posted in the thread.",
    });
  }

  private async editTtsEditorCard(
    channel: ChannelRef,
    messageId: string,
    panel: ReturnType<typeof renderTtsHub>
  ): Promise<void> {
    if (!this.adapter.editPanel) return;
    try {
      await this.adapter.editPanel({ channel, id: messageId }, panel);
    } catch (err) {
      this.logger.warn({ err, messageId }, "tts editor card edit failed");
    }
  }

  private async refreshTtsEditor(draft: TtsEditorDraft, sample?: Buffer): Promise<void> {
    if (!draft.messageId) return;
    const channel: ChannelRef = {
      platform: "discord",
      id: draft.threadId,
      ...(draft.parentRef ? { parentId: draft.parentRef } : {}),
    };
    const panel =
      draft.view === "voice" ? renderTtsVoiceStep(draft) : renderTtsHub(draft);
    if (draft.view === "voice" && sample) {
      const idx = Math.min(Math.max(0, draft.voiceIndex), GEMINI_TTS_VOICES.length - 1);
      const name = GEMINI_TTS_VOICES[idx]?.name ?? "voice";
      panel.files = [{ data: sample, filename: `${name}-sample.ogg` }];
    }
    await this.editTtsEditorCard(channel, draft.messageId, panel);
  }

  private async loadTtsVoiceSample(draft: TtsEditorDraft): Promise<Buffer | undefined> {
    const idx = Math.min(Math.max(0, draft.voiceIndex), GEMINI_TTS_VOICES.length - 1);
    const voice = GEMINI_TTS_VOICES[idx];
    if (!voice) return undefined;
    this.ttsEditor.touch(draft.id, { sampleStatus: "loading", sampleError: undefined });
    const loading = this.ttsEditor.get(draft.id) ?? draft;
    await this.refreshTtsEditor(loading);
    const sample = await getOrCreateTtsSample({
      dataDir: this.config.DATA_DIR,
      provider: this.config.SEAM_GEMINI_SPEECH_PROVIDER,
      apiKey: this.config.SEAM_GEMINI_API_KEY,
      vertexProjectId: this.config.SEAM_GEMINI_VERTEX_PROJECT_ID,
      vertexLocation: this.config.SEAM_GEMINI_VERTEX_LOCATION,
      voice: voice.name,
      model: this.config.SEAM_GEMINI_TTS_MODEL,
    });
    if (!sample.ok) {
      this.logger.warn(
        { err: sample.error, voice: voice.name, threadId: draft.threadId },
        "tts voice sample failed"
      );
      this.ttsEditor.touch(draft.id, { sampleStatus: "error", sampleError: sample.error });
      const failed = this.ttsEditor.get(draft.id) ?? draft;
      await this.refreshTtsEditor(failed);
      return undefined;
    }
    this.ttsEditor.touch(draft.id, { sampleStatus: "ready", sampleError: undefined });
    const ready = this.ttsEditor.get(draft.id) ?? draft;
    await this.refreshTtsEditor(ready, sample.ogg);
    return sample.ogg;
  }

  private async handleTtsEditorComponent(evt: ComponentEvent): Promise<void> {
    const parsed = parseTtsCustomId(evt.customId);
    if (!parsed) return;
    let draft = this.ttsEditor.get(parsed.draftId);
    const auth = authorizeTtsDraftClick(draft, evt.userId);
    if (auth === "not-yours") {
      await evt.replyEphemeral("This TTS card isn't yours.");
      return;
    }
    if (auth === "expired" || !draft) {
      if (evt.messageId) {
        await this.editTtsEditorCard(evt.channel, evt.messageId, {
          color: 0x99aab5,
          title: "🔊 Thread TTS",
          fields: [],
          footer: "draft expired",
          files: [],
          actions: [],
        });
      }
      return;
    }

    const action = parsed.action;

    if (action === "cancel") {
      this.ttsEditor.delete(draft.id);
      if (draft.messageId) {
        await this.editTtsEditorCard(evt.channel, draft.messageId, renderTtsCancelled(draft));
      }
      return;
    }
    if (action === "save") {
      const changes = ttsDirtyChanges(draft);
      if (Object.keys(changes).length === 0) return;
      const result = this.configMutation.applyThreadOverlay({
        threadId: draft.threadId,
        parentRef: draft.parentRef,
        changes,
        actor: { id: evt.userId, name: evt.userName },
      });
      if (!result.ok) {
        await evt.followUpEphemeral(result.error).catch(() => {});
        return;
      }
      const saved = renderTtsSaved(draft);
      this.ttsEditor.delete(draft.id);
      if (draft.messageId) {
        await this.editTtsEditorCard(evt.channel, draft.messageId, saved);
      }
      return;
    }
    if (action === "toggle") {
      const e = effectiveTts(draft);
      draft = this.ttsEditor.touch(draft.id, { overlay: { ...draft.overlay, tts: !e.tts } }) ?? draft;
      await this.refreshTtsEditor(draft);
      return;
    }
    if (action === "pace") {
      const e = effectiveTts(draft);
      draft = this.ttsEditor.touch(draft.id, {
        overlay: { ...draft.overlay, pace: cyclePace(e.pace) },
      }) ?? draft;
      await this.refreshTtsEditor(draft);
      return;
    }
    if (action === "style") {
      const e = effectiveTts(draft);
      draft = this.ttsEditor.touch(draft.id, {
        overlay: { ...draft.overlay, style: cycleStyle(e.style) },
      }) ?? draft;
      await this.refreshTtsEditor(draft);
      return;
    }
    if (action === "voice") {
      const e = effectiveTts(draft);
      draft =
        this.ttsEditor.touch(draft.id, {
          view: "voice",
          voiceIndex: voiceIndexFor(e.voice),
          sampleStatus: "loading",
        }) ?? draft;
      warmTtsSamples({
        dataDir: this.config.DATA_DIR,
        provider: this.config.SEAM_GEMINI_SPEECH_PROVIDER,
        apiKey: this.config.SEAM_GEMINI_API_KEY,
        vertexProjectId: this.config.SEAM_GEMINI_VERTEX_PROJECT_ID,
        vertexLocation: this.config.SEAM_GEMINI_VERTEX_LOCATION,
        model: this.config.SEAM_GEMINI_TTS_MODEL,
      });
      await this.loadTtsVoiceSample(draft);
      return;
    }
    if (action === "vback") {
      draft = this.ttsEditor.touch(draft.id, { view: "hub", sampleStatus: undefined }) ?? draft;
      await this.refreshTtsEditor(draft);
      return;
    }
    if (action === "vprev" || action === "vnext") {
      const delta = action === "vnext" ? 1 : -1;
      const nextIdx = Math.min(
        GEMINI_TTS_VOICES.length - 1,
        Math.max(0, draft.voiceIndex + delta)
      );
      draft =
        this.ttsEditor.touch(draft.id, {
          voiceIndex: nextIdx,
          sampleStatus: "loading",
        }) ?? draft;
      await this.loadTtsVoiceSample(draft);
      return;
    }
    if (action === "vpick") {
      const voice = GEMINI_TTS_VOICES[draft.voiceIndex];
      if (!voice) return;
      draft =
        this.ttsEditor.touch(draft.id, {
          overlay: { ...draft.overlay, voice: voice.name },
          view: "hub",
          sampleStatus: undefined,
        }) ?? draft;
      await this.refreshTtsEditor(draft);
    }
  }

  private async cmdInit(i: ChatInputCommandInteraction): Promise<void> {
    const channel = this.channelRefFromInteraction(i);
    if (!channel) {
      await replyToInteraction(i, {
        content: "Use `/seam config init` inside a thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    // #80 D8: refuse while detached — do not silently clear the flag or bind.
    if (Orchestrator.isInitRefusedWhileDetached(this.config, channel.id)) {
      await replyToInteraction(i, {
        content:
          "This thread is detached — run `/seam config detach state:attached` first.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    // Bind even when the platform cannot render the card — that is what
    // `init` promises. The card is the configuration step on top.
    this.router.ensureSessionRecord({
      platform: channel.platform,
      channelRef: channel.id,
      ...(channel.parentId ? { parentRef: channel.parentId } : {}),
      cwd: this.config.REPOS_ROOT,
    });
    await replyToInteraction(i, {
      content: "Session ready. Opening the config editor…",
      flags: MessageFlags.Ephemeral,
    });
    // #157: `init` shares `/seam new`'s surface deliberately — one card, no
    // second setup path to drift out of sync.
    const opened = await this.openConfigEditorCard(channel, i.user.id);
    if (!opened) {
      await replyToInteraction(i,
        "Session ready. This platform cannot render the config card — use `/seam config repo` to pick a working repo."
      );
    }
  }

  private async cmdApprove(i: ChatInputCommandInteraction): Promise<void> {
    const record = this.recordFromInteraction(i);
    if (!record) {
      await replyToInteraction(i, { content: "Use inside a thread.", flags: MessageFlags.Ephemeral });
      return;
    }
    const policy = i.options.getString("policy", true) as
      | "always"
      | "ask"
      | "deny";

    await this.getRuntimeTransition().setPermission(record, policy);
    const messages: Record<typeof policy, string> = {
      always:
        "Approval policy set to `always`. ⚠️ The agent will auto-approve every permission request (shell exec, file writes, network, etc.).",
      ask:
        "Approval policy set to `ask`. The bot will post a Discord prompt for each permission request and auto-deny after 5 minutes.",
      deny:
        "Approval policy set to `deny`. The agent will be auto-denied every permission request — useful for read-only sessions.",
    };
    await replyToInteraction(i, messages[policy]);
  }

  /**
   * Read a file from the host machine and post it to the channel as a
   * Discord attachment. The path must resolve under REPOS_ROOT or one
   * of the configured ATTACH_ROOTS — symlinks are followed and the
   * realpath is re-checked.
   */
  /**
   * Resolve a user/agent-supplied path to an existing file under one of
   * the allowed roots (REPOS_ROOT + ATTACH_ROOTS). Returns null on any
   * failure (not found, not a regular file, escapes roots, etc.).
   * Symlinks are followed and the realpath is re-checked.
   */
  private async resolveAllowedHostFile(
    requested: string,
    opts: { preferredRoot?: string | null } = {}
  ): Promise<{ realPath: string; size: number } | null> {
    const cleaned = requested.trim().replace(/^"|"$/g, "");
    if (!cleaned) return null;

    const allowedRoots = [
      this.config.REPOS_ROOT,
      ...this.config.ATTACH_ROOTS,
    ].map((p) => path.resolve(p));

    // For relative paths, try each candidate base in order until one
    // resolves to an existing regular file inside an allowed root:
    //   1. The thread's effective cwd (describeConfig) if any.
    //   2. Each allowed root in order.
    // For absolute paths, resolve directly.
    const candidates: string[] = [];
    if (path.isAbsolute(cleaned)) {
      candidates.push(path.resolve(cleaned));
    } else {
      const bases: string[] = [];
      if (opts.preferredRoot) bases.push(path.resolve(opts.preferredRoot));
      for (const r of allowedRoots) {
        if (!bases.includes(r)) bases.push(r);
      }
      for (const base of bases) candidates.push(path.resolve(base, cleaned));
    }

    for (const candidate of candidates) {
      let real: string;
      let stat: fs.Stats;
      try {
        real = await fsp.realpath(candidate);
        stat = await fsp.stat(real);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      // Confine to allowed roots unless the operator has opted into any-path
      // attachment (single-user trusted instances). The realpath check above
      // still resolves symlinks, so the gate (when on) can't be tricked.
      if (
        !this.config.ATTACH_ALLOW_ANY_PATH &&
        !allowedRoots.some((r) => isWithinRoot(real, r))
      ) {
        continue;
      }
      return { realPath: real, size: stat.size };
    }
    return null;
  }

  private static readonly DISCORD_UPLOAD_MAX = 25 * 1024 * 1024;

  /** `/seamadmin upload pull` — admin-only, no root jail. Relative = process cwd. */
  private async cmdUploadPull(i: ChatInputCommandInteraction): Promise<void> {
    const channel = this.channelRefFromInteraction(i);
    if (!channel) {
      await replyToInteraction(i, {
        content: "Use `/seamadmin upload pull` from inside a thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!this.adapter.sendFile) {
      await replyToInteraction(i, {
        content: "This platform does not support file uploads.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const requested = i.options.getString("path", true);

    let abs: string;
    try {
      abs = resolveHostPath(requested);
    } catch (err) {
      await replyToInteraction(i, (err as Error).message);
      return;
    }

    let st: import("node:fs").Stats;
    try {
      st = await fsp.stat(abs);
    } catch {
      await replyToInteraction(i, `Not found: \`${abs}\``);
      return;
    }
    if (!st.isFile()) {
      await replyToInteraction(i, `Not a regular file: \`${abs}\``);
      return;
    }

    const MAX = Orchestrator.DISCORD_UPLOAD_MAX;
    let data: Buffer;
    let filename = path.basename(abs);
    let mimeType = mimeTypeForFilename(filename);
    let zipped = false;
    try {
      if (st.size <= MAX) {
        data = await fsp.readFile(abs);
      } else {
        data = await zipOneFile(abs);
        zipped = true;
        filename = `${filename}.zip`;
        mimeType = "application/zip";
        if (data.byteLength > MAX) {
          await replyToInteraction(i,
            `File is ${st.size} B and zipped size is still ${data.byteLength} B — over Discord's ${MAX} B cap.`
          );
          return;
        }
      }
    } catch (err) {
      await replyToInteraction(i, `Read/zip failed: ${(err as Error).message}`);
      return;
    }

    try {
      await this.adapter.sendFile(channel, { data, filename, mimeType });
      await replyToInteraction(i,
        zipped
          ? `📎 Posted \`${filename}\` (${data.byteLength} B, zipped from ${st.size} B).`
          : `📎 Posted \`${filename}\` (${data.byteLength} B).`
      );
    } catch (err) {
      this.logger.warn({ err, filename }, "/seamadmin upload pull failed");
      await replyToInteraction(i, `Upload failed: ${(err as Error).message}`);
    }
  }

  /** `/seamadmin upload push` — write a Discord attachment to a host path. */
  private async cmdUploadPush(i: ChatInputCommandInteraction): Promise<void> {
    const destIn = i.options.getString("path", true);
    const file = i.options.getAttachment("file", true);

    let dest: string;
    try {
      dest = resolveHostPath(destIn);
    } catch (err) {
      await replyToInteraction(i, (err as Error).message);
      return;
    }

    let destStat: import("node:fs").Stats | null = null;
    try {
      destStat = await fsp.stat(dest);
    } catch {
      destStat = null;
    }
    if (destStat?.isDirectory()) {
      await replyToInteraction(i, `Destination is a directory: \`${dest}\``);
      return;
    }
    const parent = path.dirname(dest);
    try {
      const pst = await fsp.stat(parent);
      if (!pst.isDirectory()) {
        await replyToInteraction(i, `Parent is not a directory: \`${parent}\``);
        return;
      }
    } catch {
      await replyToInteraction(i, `Parent directory does not exist: \`${parent}\``);
      return;
    }

    let bytes: Buffer;
    try {
      bytes = await this.downloadAttachmentBytes(file.url);
    } catch (err) {
      await replyToInteraction(i, `Download failed: ${(err as Error).message}`);
      return;
    }

    try {
      await fsp.writeFile(dest, bytes);
    } catch (err) {
      await replyToInteraction(i, `Write failed: ${(err as Error).message}`);
      return;
    }
    await replyToInteraction(i, `Wrote \`${file.name ?? "file"}\` → \`${dest}\` (${bytes.byteLength} B).`);
  }

  /** `/seamadmin upload secret` — modal for a temporary path-only value. */
  private async cmdUploadSecret(i: ChatInputCommandInteraction): Promise<void> {
    const channel = this.channelRefFromInteraction(i);
    if (!channel) {
      await replyToInteraction(i, {
        content: "Use `/seamadmin upload secret` from inside a thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const modal = new ModalBuilder()
      .setCustomId(`upload:secret:${i.id}`)
      .setTitle("Temporary secret")
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("name")
            .setLabel("Name (A–Z a–z 0–9 . _ -)")
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setMaxLength(64)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("value")
            .setLabel("Value (never posted to the channel)")
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true)
        )
      );
    await i.showModal(modal);
    const sub = await awaitAcknowledgedInteraction(() => i.awaitModalSubmit({
        filter: (m) => m.customId === `upload:secret:${i.id}` && m.user.id === i.user.id,
        time: 300_000,
      }), "ephemeral")
      .catch(ignoreCollectorTimeout);
    if (!sub) return;
    const name = sub.fields.getTextInputValue("name");
    const value = sub.fields.getTextInputValue("value");
    try {
      const safeName = assertSecretName(name);
      const valueBytes = Buffer.from(value, "utf8");
      const location = resolveThreadLocation(this.config, channel.id);
      let written: { absPath: string; name: string };
      if (!this.bridgeHub) throw new Error("bridge hub is not ready");
      const stored = await this.bridgeHub.writeSecret(location, channel.id, safeName, valueBytes, Date.now() + SECRET_TTL_MS);
      written = await recordThreadSecretPath(this.config.DATA_DIR, channel.id, safeName, stored.path, valueBytes.byteLength);
      await replyToInteraction(sub, {
        content:
          `🔐 Secret \`${written.name}\` stored for this thread at \`${written.absPath}\`.\n` +
          `Agent turns will see the path (not the value). It is deleted about 1 hour after upload.`,
      });
    } catch (err) {
      await replyToInteraction(sub, {
        content: `Could not store secret: ${(err as Error).message}`,
      });
    }
  }

  private async cmdWhoami(i: ChatInputCommandInteraction): Promise<void> {

    const channel = this.channelRefFromInteraction(i);
    if (!channel) {
      await replyToInteraction(i, { content: "Use inside a thread." });
      return;
    }
    const record = this.router.ensureSessionRecord({
      platform: channel.platform,
      channelRef: channel.id,
      ...(channel.parentId ? { parentRef: channel.parentId } : {}),
      cwd: this.config.REPOS_ROOT,
    });
    const resolved = this.router.describeConfig(record);
    const profile = this.router.getProfile(resolved.agent.value, resolved.location.value);
    if (!profile) {
      await replyToInteraction(i, {
        content: `Agent \`${resolved.agent.value}\` is not registered on this bot.`,
      });
      return;
    }
    let id: import("@seam/adapters").AgentIdentity | null;
    try {
      id = await this.bridgeHub!.rpc(resolved.location.value, "whoami", {}, profile.id) as typeof id;
    } catch (error) {
      await replyToInteraction(i, { content: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (!id) {
      await replyToInteraction(i, {
        content: ["codex", "agy", "grok"].includes(profile.harness) || ["codex", "agy", "grok"].includes(profile.id)
          ? `Agent \`${profile.id}\` (${profile.displayName}) does not expose account info.`
          :
          `Agent \`${profile.id}\` (${profile.displayName}) — no logged-in account found. ` +
          `Run \`copilot login\` (set \`COPILOT_HOME\` for non-default profiles) on the host.`,
      });
      return;
    }
    const hostNote = id.host ? ` (${id.host})` : "";
    await replyToInteraction(i, {
      content: `Agent \`${profile.id}\` (${profile.displayName}) is signed in as **${id.login}**${hostNote}.`,
    });
  }

  private async cmdAvatar(i: ChatInputCommandInteraction): Promise<void> {

    try {
      const adapter = this.adapter as unknown as DiscordAdapter;
      const avatarOk = await adapter.pushAvatar();
      let bannerOk = false;
      let bannerErr: string | undefined;
      try {
        bannerOk = await adapter.pushBanner();
      } catch (err: unknown) {
        bannerErr = err instanceof Error ? err.message : String(err);
      }
      const parts: string[] = [];
      parts.push(
        avatarOk
          ? "✅ Bot avatar updated."
          : "⚠️ Avatar file not found (`assets/seam-acp-avatar.png`)."
      );
      if (bannerErr) {
        parts.push(`⚠️ Banner update failed: ${bannerErr}`);
      } else {
        parts.push(
          bannerOk
            ? "✅ Bot banner updated."
            : "⚠️ Banner file not found (`assets/seam-acp-banner.png`)."
        );
      }
      await replyToInteraction(i, { content: parts.join("\n") });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await replyToInteraction(i, { content: `❌ Failed to update avatar: ${msg}` });
    }
  }

  /**
   * `/seam info help`. The body is PAGED (`buildSeamHelpPages`) because Discord
   * caps message content at 2,000 characters and the single-string version had
   * grown to 2,554 — the help command was failing outright. Page 1 goes out as
   * the reply; the rest follow up on the same ephemeral interaction, so the
   * user still sees one contiguous, private answer.
   */
  private async cmdHelp(i: ChatInputCommandInteraction): Promise<void> {
    const [first, ...rest] = buildSeamHelpPages(undefined, this.plugins.slash.help());
    await replyToInteraction(i, {
      content: first ?? "No help available.",
      flags: MessageFlags.Ephemeral,
    });
    for (const page of rest) {
      await i.followUp({ content: page, flags: MessageFlags.Ephemeral });
    }
  }

  // --- agent file uploads (Phase 2) ---

  /**
   * Upload a file produced by the agent (image / audio / embedded resource)
   * to the Discord thread. Falls back to inline text if the adapter doesn't
   * implement sendFile or the file is over Discord's free-tier 25 MB limit.
   */
  private async sendAgentFile(
    channel: ChannelRef,
    event: {
      filename: string;
      mimeType: string;
      data: string;
      base64: boolean;
      uri?: string;
    }
  ): Promise<void> {
    const buf = event.base64
      ? Buffer.from(event.data, "base64")
      : Buffer.from(event.data, "utf8");

    if (!this.adapter.sendFile) {
      await this.adapter.sendMessage(
        channel,
        `_Agent produced \`${event.filename}\` (${event.mimeType}, ${buf.byteLength} B) but this platform doesn't support file uploads._`
      );
      return;
    }

    const MAX_DISCORD_BYTES = 25 * 1024 * 1024;
    if (buf.byteLength > MAX_DISCORD_BYTES) {
      await this.adapter.sendMessage(
        channel,
        `_Agent produced \`${event.filename}\` (${buf.byteLength} B) — too large for Discord (25 MB limit)._${
          event.uri ? ` Source: ${event.uri}` : ""
        }`
      );
      return;
    }

    await this.adapter.sendFile(channel, {
      data: buf,
      filename: event.filename,
      mimeType: event.mimeType,
    });
  }

  private async maybeSpeakCapturedTurn(channel: ChannelRef, result: InjectTurnResult, attemptId?: string): Promise<void> {
    if (attemptId && this.preparedReplyAudio(attemptId)) return;
    if (result.error || result.timedOut || result.cancelled
      || !isThreadTtsEnabled(this.config, channel.id)
      || !shouldAttachCompletedTurnVoice(this.voiceConsole?.hasActiveBinding(channel.id) ?? false)) return;
    const prose = this.capturedAgentTextParts(result.text)
      .map(part => "text" in part ? part.text : "")
      .join("");
    await this.maybeSpeakTurn({
      channel,
      threadId: channel.id,
      prose,
      alreadyHadAudio: result.audioSent === true,
    });
  }

  /**
   * After a completed turn, optionally attach one Gemini TTS ogg of the
   * user-visible prose. Fail-visible on synthesis error; never fails the turn.
   */
  private async maybeSpeakTurn(opts: {
    channel: ChannelRef;
    threadId: string;
    prose: string;
    alreadyHadAudio: boolean;
  }): Promise<void> {
    const enabled = isThreadTtsEnabled(this.config, opts.threadId);
    const cause = threadTtsDisabledReason(this.config, opts.threadId);
    if (enabled && cause) {
      this.logger.warn({ cause, threadId: opts.threadId }, "outbound TTS disabled");
      return;
    }
    const clip = clipSpokenText(opts.prose);
    const decision = shouldSpeakReply({
      enabled,
      provider: this.config.SEAM_GEMINI_SPEECH_PROVIDER,
      apiKey: this.config.SEAM_GEMINI_API_KEY,
      prose: clip.text,
      alreadyHadAudio: opts.alreadyHadAudio,
      turnOk: true,
    });
    if (!decision.speak) {
      if (enabled) {
        this.logger.info(
          { reason: decision.reason, threadId: opts.threadId, chars: opts.prose.trim().length },
          "tts skip"
        );
      }
      return;
    }
    if (!this.adapter.sendFile) return;
    if (clip.clipped) {
      this.logger.info(
        { threadId: opts.threadId, chars: opts.prose.trim().length, spoken: decision.text.length },
        "tts clipped long reply"
      );
    }
    try {
      const spoken = await speakReplyToOgg({
        ...replyTtsSettings(this.config, opts.threadId),
        text: decision.text,
      });
      if (!spoken.ok) {
        this.logger.warn(
          { err: spoken.error, threadId: opts.threadId, chars: decision.text.length },
          "outbound TTS failed"
        );
        await this.adapter.sendMessage(
          opts.channel,
          `_Couldn't speak this reply:_ ${spoken.error}`
        );
        return;
      }
      await this.adapter.sendFile(opts.channel, {
        data: Buffer.from(spoken.ogg),
        filename: spoken.filename,
        mimeType: spoken.mimeType,
        speech: true,
        voiceMessage: spoken.voiceMessage,
      });
    } catch (err) {
      this.logger.warn({ err, threadId: opts.threadId }, "outbound TTS threw");
      await this.adapter.sendMessage(
        opts.channel,
        `_Couldn't speak this reply:_ unexpected error`
      ).catch(() => {});
    }
  }

  /** Preserve fences before any completion chunking can split their bodies. */
  private capturedAgentTextParts(text: string): Array<{ text: string } | { fence: CompletedFence; notice?: string }> {
    const stream = new FenceStream();
    const head = stream.feed(text, Date.now());
    const tail = stream.flush();
    const parts: Array<{ text: string } | { fence: CompletedFence; notice?: string }> = [];
    for (const segment of [...head.segments, ...tail.segments]) {
      if (segment.kind === "prose") {
        const last = parts.at(-1);
        if (last && "text" in last) last.text += segment.text;
        else parts.push({ text: segment.text });
      } else if (segment.kind === "fence-close") {
        parts.push({ fence: segment.fence });
      }
    }
    if (tail.unclosed) parts.push({ fence: tail.unclosed, notice: "_(fence was not closed by the agent)_" });
    return parts;
  }

  /** Captured completions use the live turn's fence extractor and handlers. */
  private async renderCapturedAgentText(
    channel: ChannelRef,
    text: string,
    postProse: (text: string) => Promise<void>,
    turnOrigin?: DispatchSpec,
    delivery?: DeliveryNonceOptions,
    job?: { location: string; cwd: string },
  ): Promise<void> {
    text = agentChoiceOutput(text, turnOrigin);
    const parts = this.capturedAgentTextParts(text);
    let counter = 0;
    for (const part of parts) {
      if ("fence" in part) await this.emitClosedFence(channel, part.fence, ++counter, { notice: part.notice, turnOrigin, delivery, job });
      else if (part.text.trim()) await postProse(part.text);
    }
    if (!text.trim()) await postProse(text);
  }

  /** Render a fence through the shared directive and plugin paths. */
  private async emitClosedFence(
    channel: ChannelRef,
    fence: CompletedFence,
    counter: number,
    opts: { notice?: string; preferredRoot?: string | null; turnOrigin?: DispatchSpec; delivery?: DeliveryNonceOptions;
      job?: { location: string; cwd: string } } = {}
  ): Promise<void> {
    // Explicit file-attach signal: a fence tagged `seam-attach` whose body is a
    // workspace file path. Upload the real file (resolved against the thread's
    // repo) and suppress the block — it's a directive, not content to render.
    // Replaces the old existence-based "bare filename" auto-attach, which would
    // attach ANY fenced path that happened to exist — a footgun when an agent
    // merely references files while narrating its work.
    if (fence.lang === ATTACH_FENCE_LANG) {
      await this.emitAttachFence(channel, fence, { ...opts, delivery: opts.delivery
        ? { ...opts.delivery, nonce: deliveryNonce(`${opts.delivery.nonce}-file-${counter}`) } : undefined });
      return;
    }

    // Agent-scheduled wake fence (#59): the MCP-less fallback (agy). Parse the
    // JSON body, arm the wake, replace the block with a short confirmation. Same
    // path as the `schedule_wake` MCP tool — the tool is just sugar over this.
    if (fence.lang === WAKE_FENCE_LANG) {
      await this.emitWakeFence(channel, fence);
      return;
    }

    // Agent-defined watch fence (#60): the MCP-less fallback (agy). Parse the
    // JSON body, register the watch for THIS thread, replace the block with a
    // confirmation. Same path as the `watch_create` MCP tool.
    if (fence.lang === WATCH_FENCE_LANG) {
      await this.emitWatchFence(channel, fence);
      return;
    }

    if (fence.lang === CHOICE_FENCE_LANG) {
      await this.emitChoiceFence(channel, fence, opts.turnOrigin);
      return;
    }

    if (fence.lang === RESULT_FENCE_LANG) {
      await this.emitResultFence(channel, fence);
      return;
    }

    if (await this.fences.render({ fence, counter, notice: opts.notice, output: {
      sendText: async text => { await this.adapter.sendMessage(channel, text); },
      ...(this.adapter.sendPanel ? { sendImage: async (url: string) => {
        await this.adapter.sendPanel!(channel, simpleCardGifPanel(url), opts.delivery
          ? { ...opts.delivery, nonce: deliveryNonce(`${opts.delivery.nonce}-image-${counter}`) } : undefined);
      } } : {}),
      ...(this.adapter.sendFile ? { sendFile: async (file: { data: Buffer; filename: string; mimeType: string }) => {
        await this.adapter.sendFile!(channel, file);
      } } : {}),
      fallback: notice => this.emitFenceInline(channel, fence, { notice: notice ?? opts.notice }),
    } })) return;

    // Inline-rendered total size = ```lang\n<content>\n``` plus optional
    // trailing notice on its own paragraph.
    const inlineMessageLen =
      3 + fence.lang.length + 1 + fence.content.length + 1 + 3 +
      (opts.notice ? 2 + opts.notice.length : 0);
    const fitsInline = inlineMessageLen <= ORCH_INLINE_FENCE_MAX;

    if (fitsInline || !this.adapter.sendFile) {
      await this.emitFenceInline(channel, fence, opts);
      return;
    }
    await this.emitFenceAttachment(channel, fence, counter, opts);
  }

  /**
   * Upload a workspace file the agent requested via a `seam-attach` fence. The
   * first non-empty line of the fence body is the path; it is resolved against
   * the thread's repo first, then the allowed roots (the realpath within-root
   * check blocks `..` escapes). On any failure we post a short note rather than
   * silently rendering the directive as a raw code block.
   */
  private async emitAttachFence(
    channel: ChannelRef,
    fence: CompletedFence,
    opts: { notice?: string; preferredRoot?: string | null; delivery?: DeliveryNonceOptions; turnOrigin?: DispatchSpec;
      job?: { location: string; cwd: string } }
  ): Promise<void> {
    const note = opts.notice ? `\n\n${opts.notice}` : "";
    if (!this.adapter.sendFile) {
      await this.adapter
        .sendMessage(channel, `_(Agent requested a file attachment, but this platform can't upload files.)_${note}`)
        .catch(() => {});
      return;
    }
    const sendFile = (file: Parameters<NonNullable<ChatAdapter["sendFile"]>>[1]) => {
      const target = this.deliveryForChannel(channel, opts.delivery?.inboundMessageId).channel;
      return opts.delivery ? this.adapter.sendFile!(target, file, opts.delivery) : this.adapter.sendFile!(target, file);
    };
    const reqPath = (fence.content.split("\n").find((l) => l.trim()) ?? "").trim();
    if (!reqPath) return;
    const record = this.store.getByChannel(channel.platform, channel.id);
    // The attempt records where its reply runs. An isolated worker has its own host and folder; a live
    // reply keeps its thread's host and the folder it started in.
    const ran = opts.turnOrigin && parseExecutionIdentity(this.store.turnAttempts.get(opts.turnOrigin.id)?.identity ?? "");
    const job = opts.job ?? (ran?.session === "isolated" ? ran : undefined);
    const preferredRoot = opts.preferredRoot ?? ran?.cwd;
    if (this.bridgeHub && (job || record)) {
      try {
        const cwd = job?.cwd ?? (preferredRoot || this.effectiveCwd(record!));
        const bridgeId = job ? normalizeLocation(job.location)
          : this.bridgeHub.sessionBridgeId(record!.id) ?? this.router.describeConfig(record!).location.value;
        let ferried: { bytes: Buffer; filename: string; size: number } | null = null;
        if (this.config.ATTACH_ALLOW_ANY_PATH && this.bridgeHub.muxFor(bridgeId)) {
          // The operator allowed any readable path; the host's user permissions are the limit.
          const file = await this.bridgeHub.readHostFile(
            bridgeId,
            path.isAbsolute(reqPath) ? reqPath : path.resolve(cwd, reqPath)
          );
          ferried = { bytes: Buffer.from(file.bytesBase64, "base64"), filename: file.filename, size: file.size };
        } else {
          ferried = await (job ? this.bridgeHub.readAttachmentOn(bridgeId, cwd, reqPath)
            : this.bridgeHub.readAttachmentForSession(record!.id, cwd, reqPath));
        }
        if (ferried) {
          const MAX = 25 * 1024 * 1024;
          if (ferried.size > MAX) {
            await this.adapter
              .sendMessage(channel, `_(Can't attach \`${ferried.filename}\` — ${ferried.size} B exceeds the 25 MB limit.)_${note}`)
              .catch(() => {});
            return;
          }
          await sendFile({
            data: ferried.bytes,
            filename: ferried.filename,
            mimeType: mimeTypeForFilename(ferried.filename),
          });
          return;
        }
      } catch (err) {
        this.logger.warn({ err, reqPath, session: record?.id }, "remote seam-attach ferry failed");
        const cause = err instanceof Error ? err.message : String(err);
        await this.adapter
          .sendMessage(channel, `_(couldn't read \`${reqPath}\` from the host: ${cause})_${note}`)
          .catch(() => {});
        return;
      }
    }
    const resolved = await this.resolveAllowedHostFile(reqPath, {
      preferredRoot: preferredRoot || null,
    });
    if (!resolved) {
      await this.adapter
        .sendMessage(channel, `_(Couldn't attach \`${reqPath}\` — not found relative to the repo or an allowed root, or outside REPOS_ROOT / ATTACH_ROOTS.)_${note}`)
        .catch(() => {});
      return;
    }
    const MAX = 25 * 1024 * 1024;
    if (resolved.size > MAX) {
      await this.adapter
        .sendMessage(channel, `_(Can't attach \`${path.basename(resolved.realPath)}\` — ${resolved.size} B exceeds the 25 MB limit.)_${note}`)
        .catch(() => {});
      return;
    }
    try {
      const data = await fsp.readFile(resolved.realPath);
      const filename = path.basename(resolved.realPath);
      await sendFile({
        data,
        filename,
        mimeType: mimeTypeForFilename(filename),
      });
      if (opts.notice) {
        await this.adapter.sendMessage(channel, opts.notice).catch(() => {});
      }
      this.logger.info(
        { realPath: resolved.realPath, bytes: data.byteLength },
        "seam-attach fence → uploaded workspace file"
      );
    } catch (err) {
      this.logger.warn({ err, realPath: resolved.realPath }, "seam-attach read/upload failed");
      await this.adapter
        .sendMessage(channel, `_(Failed to read \`${reqPath}\` for attachment.)_${note}`)
        .catch(() => {});
    }
  }

  /**
   * Handle a `seam-wake` fence (#59): the MCP-less fallback for agents like agy.
   * The body is JSON `{ delaySeconds, reason, prompt }`; arm the wake for THIS
   * thread (self-scope, mirroring the MCP tool), then replace the block with a
   * one-line confirmation so the thread shows the wake was set. On any parse or
   * validation failure, post a short note rather than rendering raw JSON.
   */
  private async emitWakeFence(channel: ChannelRef, fence: CompletedFence): Promise<void> {
    const record = this.store.getByChannel(channel.platform, channel.id);
    if (!record) {
      await this.adapter
        .sendMessage(channel, "_(Couldn't schedule a wake — this thread has no bound session.)_")
        .catch(() => {});
      return;
    }
    let parsed: { delaySeconds?: unknown; reason?: unknown; prompt?: unknown };
    try {
      parsed = JSON.parse(fence.content.trim()) as typeof parsed;
    } catch {
      await this.adapter
        .sendMessage(channel, "_(Couldn't schedule a wake — the `seam-wake` block must be JSON `{ delaySeconds, reason, prompt }`.)_")
        .catch(() => {});
      return;
    }
    const result = this.scheduleWake(record, {
      delaySeconds: Number(parsed.delaySeconds),
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
      prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
    });
    if (!result.ok) {
      await this.adapter.sendMessage(channel, `_(Wake not scheduled: ${result.error})_`).catch(() => {});
      return;
    }
    await this.sendResultCard(
      channel,
      "⏰ Wake scheduled",
      `Will resume this thread at ${result.fireAtUtc} (id \`${result.wakeId}\`). Cancel with \`/seam wakes\`.`,
      WAKE_COLOR
    ).catch(() => {});
    this.logger.info(
      { wakeId: result.wakeId, channel: channel.id },
      "wake: scheduled via seam-wake fence"
    );
  }

  /**
   * Discord author of the current *user* turn on a thread (#91 D9).
   * Independent of SPEAKER_IDENTITY_ENABLED. Null for injected turns.
   */
  currentAuthorId(channelRef: string): string | undefined {
    return this.currentAuthorIds.get(channelRef);
  }

  private choiceTurnOrigin(record: SessionRecord): DispatchSpec | undefined {
    if (record.id.startsWith("dispatch:")) {
      return this.store.turnAttempts.get(record.id.slice("dispatch:".length))?.spec;
    }
    const active = this.activeLiveDispatch.get(record.channelRef);
    if (active) return this.store.turnAttempts.get(active)?.spec;
    if (this.currentAuthorId(record.channelRef)) return undefined;
    // Adopted bridge turns keep their origin in the frozen attempt.
    return this.store.turnAttempts.list("suspended").find(attempt =>
      attempt.spec.session === "live" && attempt.spec.target === record.channelRef
      && attempt.remoteRecovery?.acpSessionId === record.acpSessionId)?.spec;
  }

  async prepareReplyAudio(caller: McpInvocation, input: SpeechInput) {
    if (!caller.platform || !caller.sessionId || !caller.acpSessionId) {
      throw new Error("tts_attach requires a turn with a bound ACP session.");
    }
    const explicit = caller.sessionId.startsWith("dispatch:") ? caller.sessionId.slice("dispatch:".length)
      : this.activeLiveDispatch.get(caller.threadId);
    const matches = explicit ? [this.store.turnAttempts.get(explicit)].filter((a): a is TurnAttempt => Boolean(a))
      : [...this.store.turnAttempts.list("active"), ...this.store.turnAttempts.list("suspended")].filter(a =>
        a.spec.target === caller.threadId && a.acpSessionId === caller.acpSessionId && a.promptStarted);
    if (matches.length !== 1 || matches[0]!.acpSessionId !== caller.acpSessionId
      || matches[0]!.spec.target !== caller.threadId) {
      throw new Error("Cannot bind speech to exactly one active requesting turn; no synthesis started.");
    }
    const presetKey = threadPresetKey(caller.platform, caller.threadId);
    const cause = threadTtsDisabledReason(this.config, presetKey);
    if (cause) throw new Error(cause);
    return this.replyAudio.prepare(matches[0]!, input, presetKey);
  }

  /** Snapshot only the requesting conversation's trusted human. No inference
   * from target membership, thread creator, returnTo, or model-authored text. */
  dispatchResponderUserId(caller: SessionRecord): string | undefined {
    const current = this.store.get(caller.id);
    // Refuse responder inheritance from a replaced session; dispatch still works.
    if (!current || current.acpSessionId !== caller.acpSessionId) return undefined;
    const active = this.activeLiveDispatch.get(caller.channelRef);
    if (active) {
      const attempt = this.store.turnAttempts.get(active);
      return attempt?.state === "active" && attempt.acpSessionId === caller.acpSessionId
        ? attempt.spec.responderUserId : undefined;
    }
    return this.currentAuthorIds.get(caller.channelRef);
  }

  /**
   * Publish a frozen choice card (#91). Shared by MCP `create_choice` and the
   * `seam-choice` fence. Availability follows the requesting turn's origin.
   */
  async listChoices(record: SessionRecord, channel?: string): Promise<ChoiceListResult> {
    const channels = projectChannelsFor(this.config, record);
    if (channel && !channels.includes(channel)) {
      return { ok: false, error: `Project channel ${channel} is not in this agent's configured project scope.` };
    }
    const cards = this.store.listOpenChoiceCards(record.platform).filter(card =>
      (channel ? [channel] : channels).includes(card.parentRef ?? card.channelRef));
    return { ok: true, cards: await Promise.all(cards.map(card => this.choiceReview(record, card))) };
  }

  async getChoice(record: SessionRecord, choiceId: string): Promise<ChoiceReviewResult> {
    const card = this.store.getChoiceCard(choiceId);
    if (!card || !this.choiceVisible(record, card)) {
      return { ok: false, error: "Choice card unavailable in this agent's configured project scope." };
    }
    return { ok: true, card: await this.choiceReview(record, card) };
  }

  async selectChoice(record: SessionRecord, input: ChoiceSelectionInput): Promise<ChoiceSelectionResult> {
    const card = this.store.getChoiceCard(input.choiceId);
    if (!card || !this.choiceVisible(record, card)) {
      return { ok: false, error: "Choice card unavailable in this agent's configured project scope." };
    }
    if (!this.choiceDelegated(record, card)) {
      return { ok: false, error: "The owner has not delegated choice selection in this project to this agent thread." };
    }
    if (card.targetUserId) return { ok: false, error: "This card is reserved for its named human recipient." };
    if (this.choiceNeedsHuman(card)) return { ok: false, error: "Recovery control cards require a human selection." };
    if (input.optionIndices !== undefined && !Array.isArray(input.optionIndices)) return { ok: false, error: "optionIndices must be an array of frozen option indices." };
    const indices = card.select ? input.optionIndices : [input.optionIndex];
    if (!indices?.length || indices.some(index => !Number.isInteger(index) || index! < 0 || !card.options[index!]) ||
        new Set(indices).size !== indices.length || (!card.select && input.optionIndices !== undefined)) {
      return { ok: false, error: "Specify valid frozen option indices (optionIndex, or optionIndices for a multi-select)." };
    }
    const orderedIndices = (indices as number[]).slice().sort((a, b) => a - b);
    const option = card.options[orderedIndices[0]!]!;
    const payload = option.kind === "custom" ? (input.customText ?? "").slice(0, CHOICE_CUSTOM_TEXT_MAX) : option.payload ?? "";
    if (option.kind === "custom" && !payload.trim()) return { ok: false, error: "Type something before submitting." };
    const origin = this.choiceTurnOrigin(record);
    const attempt = origin ? this.store.turnAttempts.get(origin.id) : null;
    const identity = attempt ? parseExecutionIdentity(attempt.identity) : null;
    const agent = identity?.agent || record.agentId;
    const location = identity?.location || resolveThreadLocation(this.config, record.channelRef);
    const actor = { id: `agent:${record.id}`, name: `Agent ${agent}@${location} (thread ${record.channelRef})` };
    const result = await this.commitChoiceSelection(card, orderedIndices, actor, payload, "agent");
    if (!result.ok) return result;
    return { ok: true, dispatchId: result.dispatchId, card: await this.choiceReview(record, this.store.getChoiceCard(card.id)!) };
  }

  private choiceNeedsHuman(card: ChoiceCard): boolean {
    return card.options.some(option => option.kind === "prompt" &&
      (reauthAcceptAttemptId(option.payload) || parkedTurnAction(option.payload)));
  }

  private choiceVisible(record: SessionRecord, card: ChoiceCard): boolean {
    return record.platform === card.platform && canAccessProjectChannel(this.config, record, card.parentRef ?? card.channelRef);
  }

  private choiceDelegated(record: SessionRecord, card: ChoiceCard): boolean {
    return this.choiceVisible(record, card) && Boolean(this.config.threadPresets.get(record.channelRef)
      ?.choiceSelectionChannels?.includes(card.parentRef ?? card.channelRef));
  }

  private async choiceReview(record: SessionRecord, card: ChoiceCard): Promise<ChoiceReview> {
    const dispatchId = card.lastClickerId ? this.store.getChoiceClickDelivery(card.id, card.lastClickerId) : null;
    const attempt = dispatchId ? this.store.turnAttempts.get(dispatchId) : null;
    const link = this.adapter.getMessageLink
      ? await this.adapter.getMessageLink({ platform: card.platform, id: card.channelRef }, card.messageId)
      : { jumpLinkUnavailableReason: "The platform does not provide message links." };
    return { id: card.id, title: card.title, body: card.body, channelRef: card.channelRef, parentRef: card.parentRef,
      status: card.status, defaultTarget: card.defaultTarget, targetUserId: card.targetUserId,
      maxClicks: card.maxClicks, clickCount: card.clickCount, ...(card.select ? { select: card.select } : {}),
      options: card.options.map((option, index) => ({ ...option, index })),
      canSelect: card.status === "open" && !card.targetUserId && !this.choiceNeedsHuman(card) && this.choiceDelegated(record, card),
      selectedBy: card.lastClickerId ? { id: card.lastClickerId, name: card.lastClickerName } : null,
      delivery: dispatchId ? { dispatchId, state: attempt?.state ?? "pending", ...(attempt?.outcome ? { outcome: attempt.outcome.status } : {}) } : null,
      ...link };
  }

  async createChoice(
    record: SessionRecord,
    specInput: unknown
  ): Promise<
    | ({
        ok: true;
        choiceId: string;
        messageId: string;
        ingestToken?: string;
        ingestUrl?: string;
      } & MessageLink)
    | { ok: false; error: string }
  > {
    const refusal = agentChoiceRefusal(this.choiceTurnOrigin(record));
    if (refusal) return { ok: false, error: refusal };
    const authorId = this.currentAuthorId(record.channelRef);
    if (
      isChoiceAuthoringRefused(
        authorId,
        this.config.SEAM_PARTICIPANT_USER_IDS,
        this.config.SEAM_CONFIG_ADMIN_USER_IDS
      )
    ) {
      return { ok: false, error: "Restricted participants cannot publish choice cards." };
    }
    const parsed = parseChoiceSpec(specInput);
    if (!parsed.ok) return parsed;
    return this.publishChoiceCard(record, parsed.spec);
  }

  async cancelChoice(
    record: SessionRecord,
    choiceId: string,
    opts?: { authorId?: string | null; skipAuthorGate?: boolean }
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const authorId = opts?.skipAuthorGate
      ? null
      : opts?.authorId !== undefined
        ? opts.authorId
        : this.currentAuthorId(record.channelRef);
    if (
      isChoiceAuthoringRefused(
        authorId,
        this.config.SEAM_PARTICIPANT_USER_IDS,
        this.config.SEAM_CONFIG_ADMIN_USER_IDS
      )
    ) {
      return { ok: false, error: "Restricted participants cannot cancel choice cards." };
    }
    const card = this.store.getChoiceCard(choiceId);
    if (!card || card.channelRef !== record.channelRef) {
      return { ok: false, error: "No open choice card with that id in this thread." };
    }
    const cancelled = this.store.cancelChoiceCard(choiceId, record.channelRef);
    if (!cancelled) {
      return { ok: false, error: "That card is already closed." };
    }
    const updated = this.store.getChoiceCard(choiceId);
    if (updated) await this.refreshChoiceCard(updated);
    return { ok: true };
  }

  async createLiveHelp(
    record: SessionRecord,
    specInput: unknown
  ): Promise<
    | { ok: true; liveId: string; guildId: string; channelName: string }
    | { ok: false; error: string }
  > {
    const authorId = this.currentAuthorId(record.channelRef);
    if (!this.liveHelpManager) {
      return { ok: false, error: "Live help is not wired on this deployment." };
    }
    return this.liveHelpManager.mint(record, specInput, authorId ?? record.id);
  }

  cancelLiveHelp(
    record: SessionRecord,
    liveId: string
  ): { ok: true } | { ok: false; error: string } {
    if (!this.liveHelpManager) {
      return { ok: false, error: "Live help is not wired on this deployment." };
    }
    return this.liveHelpManager.cancel(liveId, { authoringChannelRef: record.channelRef });
  }

  resolveIngestJob(sessionId: string): SessionRecord | undefined {
    const dispatchId = sessionId.startsWith("dispatch:") ? sessionId.slice("dispatch:".length) : sessionId;
    const job = this.ingestJobs.get(dispatchId);
    if (job) return job;
    if (!sessionId.startsWith("dispatch:")) return undefined;
    const attempt = this.store.turnAttempts.get(dispatchId);
    if (!attempt || (attempt.state !== "active" && attempt.state !== "suspended")) return undefined;
    if (attempt.spec.kind === "ingest" && attempt.spec.session === "isolated") {
      const spec = attempt.spec;
      const endpoint = spec.correlationId ? this.store.getIngestEndpoint(spec.correlationId) : null;
      const identity = parseExecutionIdentity(attempt.identity);
      const model = identity?.model || spec.model;
      const effort = identity?.effort || spec.effort;
      // The child keeps its dispatch token through restart; restore its caller and result alias.
      this.choiceResults?.bindSession(dispatchId, dispatchId);
      return {
        id: dispatchId,
        platform: PLATFORM,
        channelRef: isDiscordSnowflake(spec.target) ? spec.target : spec.correlationId ?? dispatchId,
        parentRef: endpoint?.authoringParentRef ?? null,
        agentId: identity?.agent || spec.agentId || this.config.DEFAULT_AGENT,
        acpSessionId: attempt.acpSessionId ?? "",
        repoPath: identity?.cwd || spec.cwd || this.config.REPOS_ROOT,
        configJson: identity?.config || JSON.stringify({
          ...(model ? { model } : {}),
          ...(effort ? { reasoningEffort: effort } : {}),
        }),
        createdUtc: spec.createdUtc,
        updatedUtc: attempt.updatedUtc,
      };
    }
    const record = this.store.getByChannel(PLATFORM, attempt.spec.target);
    return record ? { ...record, id: sessionId, acpSessionId: attempt.acpSessionId ?? "" } : undefined;
  }

  async createIngest(
    record: SessionRecord,
    specInput: unknown
  ): Promise<
    | {
        ok: true;
        ingestId: string;
        ingestToken: string;
        ingestUrl: string;
        thread?: string | null;
      }
    | { ok: false; error: string }
  > {
    const authorId = this.currentAuthorId(record.channelRef);
    if (
      isChoiceAuthoringRefused(
        authorId,
        this.config.SEAM_PARTICIPANT_USER_IDS,
        this.config.SEAM_CONFIG_ADMIN_USER_IDS
      )
    ) {
      return { ok: false, error: "Restricted participants cannot create ingest endpoints." };
    }
    const parsed = parseIngestEndpointSpec(specInput);
    if (!parsed.ok) return parsed;
    const spec = parsed.spec;
    const described = this.router.describeConfig(record);
    const requestedAgent = parseAgentAtLocation(
      spec.agent ?? described.agent.value ?? record.agentId ?? this.config.DEFAULT_AGENT
    );
    let location: string | null = requestedAgent.explicit
      ? requestedAgent.location
      : described.location.value ?? resolveThreadLocation(this.config, record.channelRef);
    let agentId: string | null = requestedAgent.agentId;
    let cwd: string | null = spec.cwd ?? this.effectiveCwd(record);
    let model: string | null = ingestMintStoredModel(spec.model);
    let effort: string | null = spec.effort?.trim() || null;
    if (spec.thread) {
      // #224 live handoff. Same-channel only (the handoff rule), and the thread
      // must still exist right now — a mint against a dead thread would only
      // fail later, one POST at a time. Identity comes from the target session,
      // so pin nothing here.
      const target = this.store.getByChannel(PLATFORM, spec.thread);
      const sameChannel =
        spec.thread === record.channelRef ||
        Boolean(
          target &&
            record.parentRef &&
            target.parentRef === record.parentRef &&
            target.platform === record.platform
        );
      if (!sameChannel) {
        return {
          ok: false,
          error: `Refused: thread ${spec.thread} is not a session in your channel.`,
        };
      }
      const live = await this.threadLiveState(spec.thread);
      if (live !== "ok") {
        return {
          ok: false,
          error:
            live === "gone"
              ? `Refused: thread ${spec.thread} no longer exists on Discord.`
              : `Refused: thread ${spec.thread} is archived.`,
        };
      }
      agentId = null;
      location = null;
      cwd = null;
      model = null;
      effort = null;
    } else if (spec.preset) {
      const preset = this.store.getPresetByNameScoped(spec.preset, record.parentRef);
      if (!preset) {
        return { ok: false, error: `Unknown preset "${spec.preset}" in this project.` };
      }
      agentId = null;
      cwd = null;
      model = null;
      effort = null;
    } else {
      const profile = this.router.getProfile(agentId, location);
      if (!profile) {
        return {
          ok: false,
          error: this.router.unregisteredAgentMessage(
            agentId,
            `Unknown agent "${agentId}" at "${location}".`
          ),
        };
      }
      try {
        const selection = this.modelCatalog.resolve(
          { agentId, location },
          { model: model ?? "default", effort }
        );
        // Explicit pins are canonicalized now. Omitted pins remain null so the
        // catalog default (model and effort) is deliberately resolved at fire.
        if (model) model = selection.normalized.model;
        if (effort) effort = selection.normalized.effort;
      } catch (err) {
        return {
          ok: false,
          error: `Invalid catalog selection: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    const ingestToken = mintBridgeToken();
    const row: IngestEndpoint = {
      id: newIngestEndpointId(),
      tokenHash: hashBridgeToken(ingestToken),
      name: spec.name,
      cwd,
      location,
      agentId,
      model,
      effort,
      wrapper: spec.wrapper?.trim() ? spec.wrapper : null,
      resultSchema: spec.resultSchema ?? null,
      corsOrigins: spec.corsOrigins ?? null,
      uniqueStudent: spec.uniqueStudent === true,
      notifyThread: spec.notifyThread ?? null,
      thread: spec.thread ?? null,
      preset: spec.preset ?? null,
      status: "open",
      createdBy: record.id,
      createdUtc: new Date().toISOString(),
      authoringChannelRef: record.channelRef,
      authoringParentRef: record.parentRef,
      platform: record.platform,
    };
    this.store.insertIngestEndpoint(row);
    const ingestUrl = this.ingestUrl ? this.ingestUrl() : "/ingest";
    this.logger.info(
      { ingestId: row.id, thread: record.channelRef, liveThread: row.thread },
      "ingest endpoint minted"
    );
    return {
      ok: true,
      ingestId: row.id,
      ingestToken,
      ingestUrl,
      ...(row.thread ? { thread: row.thread } : {}),
    };
  }

  async cancelIngest(
    record: SessionRecord,
    ingestId: string,
    opts?: { authorId?: string | null; skipAuthorGate?: boolean }
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const authorId = opts?.skipAuthorGate
      ? null
      : opts?.authorId !== undefined
        ? opts.authorId
        : this.currentAuthorId(record.channelRef);
    if (
      isChoiceAuthoringRefused(
        authorId,
        this.config.SEAM_PARTICIPANT_USER_IDS,
        this.config.SEAM_CONFIG_ADMIN_USER_IDS
      )
    ) {
      return { ok: false, error: "Restricted participants cannot revoke ingest endpoints." };
    }
    const ep = this.store.getIngestEndpoint(ingestId);
    if (!ep || ep.authoringChannelRef !== record.channelRef) {
      return { ok: false, error: "No open ingest endpoint with that id in this thread." };
    }
    const revoked = this.store.revokeIngestEndpoint(ingestId, record.channelRef);
    if (!revoked) {
      return { ok: false, error: "That endpoint is already revoked." };
    }
    return { ok: true };
  }

  private async publishChoiceCard(
    record: SessionRecord,
    spec: ChoiceSpec
  ): Promise<
    | ({
        ok: true;
        choiceId: string;
        messageId: string;
        ingestToken?: string;
        ingestUrl?: string;
      } & MessageLink)
    | { ok: false; error: string }
  > {
    if (!this.adapter.sendChoiceCard) {
      return { ok: false, error: "This platform cannot post choice cards." };
    }
    const ingress = normalizeIngress(spec);
    let ingestToken: string | undefined;
    let ingestHash: string | null = null;
    let ingestOptionIndex: number | null = null;
    if (ingress) {
      ingestToken = mintBridgeToken();
      ingestHash = hashBridgeToken(ingestToken);
      ingestOptionIndex = resolveIngestOptionIndex(spec.options, ingress.optionIndex);
    }
    const card: ChoiceCard = {
      id: newChoiceId(),
      platform: record.platform,
      channelRef: record.channelRef,
      parentRef: record.parentRef,
      messageId: null,
      title: spec.title,
      body: spec.body?.trim() ? spec.body : null,
      maxClicks: defaultMaxClicks(spec),
      targetUserId: spec.targetUserId ?? null,
      defaultTarget: spec.defaultTarget ?? { type: "live" },
      options: spec.options,
      clickCount: 0,
      status: "open",
      lastClickerId: null,
      lastClickerName: null,
      lastOptionIndex: null,
      createdBy: record.id,
      createdUtc: new Date().toISOString(),
      ingestTokenHash: ingestHash,
      ingestOptionIndex,
      resultSchema: ingress?.resultSchema ?? null,
      ingestWrapper: ingress?.wrapper?.trim() ? ingress.wrapper : null,
      ingestCors: ingress?.corsOrigins ?? null,
      ...(spec.select ? { select: clampChoiceSelect(spec.select, spec.options.length) } : {}),
    };
    this.store.insertChoiceCard(card);
    const channel: ChannelRef = {
      platform: record.platform,
      id: record.channelRef,
      ...(record.parentRef ? { parentId: record.parentRef } : {}),
    };
    try {
      const ref = await this.adapter.sendChoiceCard(channel, {
        panel: renderChoicePanel(card),
        choiceId: card.id,
        options: card.options.map((o) => ({ label: o.label, kind: o.kind })),
        ...(card.select ? { select: card.select } : {}),
      });
      this.store.setChoiceMessageId(card.id, ref.id);
      const ingestUrl = ingestToken && this.ingestUrl ? this.ingestUrl() : undefined;
      return {
        ok: true,
        choiceId: card.id,
        messageId: ref.id,
        ...(ref.jumpUrl ? { jumpUrl: ref.jumpUrl } : {
          jumpLinkUnavailableReason: ref.jumpLinkUnavailableReason ?? "The platform did not provide a message link.",
        }),
        ...(ingestToken ? { ingestToken } : {}),
        ...(ingestUrl ? { ingestUrl } : {}),
      };
    } catch (err) {
      this.store.cancelChoiceCard(card.id, record.channelRef);
      return { ok: false, error: `Failed to post card: ${(err as Error).message}` };
    }
  }

  private async emitChoiceFence(channel: ChannelRef, fence: CompletedFence, turnOrigin?: DispatchSpec): Promise<void> {
    const record = this.store.getByChannel(channel.platform, channel.id);
    const refusal = agentChoiceRefusal(turnOrigin ?? (record ? this.choiceTurnOrigin(record) : undefined));
    if (refusal) {
      await this.adapter.sendMessage(channel, agentChoiceQuestion(fence.content, refusal));
      return;
    }
    if (!record) {
      await this.adapter
        .sendMessage(channel, "_(Couldn't publish a choice card — this thread has no bound session.)_")
        .catch(() => {});
      return;
    }
    const parsed = parseChoiceFence(fence.content);
    if (!parsed.ok) {
      await this.adapter
        .sendMessage(channel, `_(Choice card not published: ${parsed.error})_`)
        .catch(() => {});
      return;
    }
    // Do not mint an ingest token from a fence — it would be posted in the
    // authoring thread. HTTP ingest is minted only via create_choice so the
    // token stays in the tool result.
    const wantedIngress = Boolean(parsed.spec.ingress);
    const specForPublish = wantedIngress ? { ...parsed.spec, ingress: undefined } : parsed.spec;
    const result = await this.createChoice(record, specForPublish);
    if (!result.ok) {
      await this.adapter.sendMessage(channel, `_(Choice card not published: ${result.error})_`).catch(() => {});
      return;
    }
    this.logger.info({ choiceId: result.choiceId, channel: channel.id }, "choice: published via seam-choice fence");
    if (wantedIngress) {
      await this.adapter
        .sendMessage(
          channel,
          "_HTTP ingest was requested. The site token is not posted in Discord — call `create_choice` with `ingress` so the token stays in the tool result. This card was published without ingest._"
        )
        .catch(() => {});
    }
  }

  private async emitResultFence(channel: ChannelRef, fence: CompletedFence): Promise<void> {
    const parsed = parseResultFence(fence.content);
    if (!parsed.ok) {
      await this.adapter.sendMessage(channel, `_(seam-result ignored: ${parsed.error})_`).catch(() => {});
      return;
    }
    if (!this.choiceResults) {
      await this.adapter
        .sendMessage(channel, "_(seam-result ignored: no ingest waiter for this turn.)_")
        .catch(() => {});
      return;
    }
    const record = this.store.getByChannel(channel.platform, channel.id);
    const submitted = record
      ? this.choiceResults.submitFromSession(record.id, parsed.value)
      : { ok: false as const, error: "no session" };
    const result = submitted.ok
      ? submitted
      : this.choiceResults.submitFromChannel(channel.id, parsed.value);
    if (!result.ok) {
      await this.adapter.sendMessage(channel, `_(seam-result rejected: ${result.error})_`).catch(() => {});
    }
  }

  private async refreshChoiceCard(
    card: ChoiceCard,
    opts?: { pendingSelection?: number[] }
  ): Promise<void> {
    if (!card.messageId || !this.adapter.editChoiceCard) return;
    const parked = card.options.map(option => parkedTurnAction(option.payload)).find(Boolean);
    const dispatchId = !parked && card.lastClickerId
      ? this.store.getChoiceClickDelivery(card.id, card.lastClickerId) : null;
    const attempt = parked ? this.store.turnAttempts.get(parked.attemptId)
      : dispatchId ? this.store.turnAttempts.get(dispatchId) : null;
    const statusLabel = attempt?.state === "cancelled" ? "Cancelled"
      : attempt?.state === "completed" ? attempt.outcome?.status === "failed" ? "Failed" : "Completed"
      : !parked && attempt?.state === "active" ? "Started"
      : !parked && attempt ? "⏳ Waiting…" : undefined;
    try {
      await this.adapter.editChoiceCard(
        { channel: { platform: card.platform, id: card.channelRef }, id: card.messageId },
        {
          panel: renderChoicePanel(card, statusLabel),
          choiceId: card.id,
          options: card.options.map((o) => ({ label: o.label, kind: o.kind })),
          disabled: card.status !== "open",
          hideButtons: choiceCardHideButtons(card),
          ...(card.select ? { select: card.select } : {}),
          ...(opts?.pendingSelection ? { pendingSelection: opts.pendingSelection } : {}),
        }
      );
    } catch (err) {
      this.logger.warn({ err, choiceId: card.id }, "choice: card edit failed");
    }
  }

  private async retireParkedTurnCards(attemptId: string): Promise<void> {
    const attempt = this.store.turnAttempts.get(attemptId);
    const target = attempt?.spec.target;
    // A human accept closes its card first; an open sign-in card survived automatic recovery.
    const automatic = attempt?.state === "completed" && attempt.outcome?.status === "completed";
    for (const card of this.store.listOpenChoiceCards(target ? this.platformForChannel(target) : PLATFORM)) {
      if (card.options.some(option => parkedTurnAction(option.payload)?.attemptId === attemptId)
        && (automatic && card.options.some(option => reauthAcceptAttemptId(option.payload) === attemptId)
          ? this.store.completeChoiceCard(card.id, card.channelRef, "Resumed automatically after provider sign-in was restored.")
          : this.store.cancelChoiceCard(card.id, card.channelRef))) {
        await this.refreshChoiceCard(this.store.getChoiceCard(card.id)!);
      }
    }
  }

  private async notifyParkedTurn(attempt: TurnAttempt, channelRef = attempt.spec.target,
    body = `⚠️ Turn \`${attempt.id}\` is parked: ${attempt.stalledReason}.`): Promise<void> {
    if (attempt.state !== "suspended" || !attempt.stalledUtc || isAwaitingReauth(attempt.stalledReason)) return;
    try {
      await this.postParkedTurnNotice(channelRef, attempt, body);
      this.store.turnAttempts.markStallNoticeDelivered(attempt.id);
    } catch (err) {
      this.logger.warn({ err, id: attempt.id, channelRef, reason: attempt.stalledReason },
        "parked-turn notice failed; recovery continues");
    }
  }

  private parkedAttemptContext(attempt: TurnAttempt, channelRef?: string): string[] {
    return parkedTurnContext(attempt, {
      schedule: attempt.source === "schedule" ? this.store.scheduledOccurrences.get(attempt.id) : null,
      inbound: attempt.source === "inbound" ? this.store.getInbound(attempt.id.slice("inbound-".length)) : null,
    }, channelRef);
  }

  private async postParkedTurnNotice(channelRef: string, attempt: TurnAttempt, body: string): Promise<(MessageLink & { messageId: string }) | undefined> {
    const isolatedIngest = attempt.spec.kind === "ingest" && attempt.spec.session === "isolated";
    const notifyThread = isolatedIngest && isDiscordSnowflake(attempt.spec.target) ? attempt.spec.target : null;
    if (isolatedIngest && notifyThread) channelRef = notifyThread;
    body = [...this.parkedAttemptContext(attempt, channelRef), body].join("\n");
    const current = await this.interruptedRow(attempt.id, attempt.spec.target);
    const actions = current ? interruptedRowActions(current) : [];
    const platform = channelRef === attempt.spec.target ? this.platformForAttempt(attempt) : this.platformForChannel(channelRef);
    const notices = this.store.listOpenChoiceCards(platform, channelRef).filter(card =>
      card.options.some(option => parkedTurnAction(option.payload)?.attemptId === attempt.id));
    if (current?.resumeRefusal && actions.includes("resume")) {
      body += `\nResume is temporarily unavailable: ${current.resumeRefusal}. Try Resume again after the platform recovers.`;
    }
    if (actions.length === 1 && actions[0] === "cancel" && !isAwaitingReauth(attempt.stalledReason)) {
      const cause = [attempt.stalledReason, current?.resumeRefusal].filter((value, index, values) => value && values.indexOf(value) === index).join("; ");
      const message = `🚫 Cancelled ${attempt.source === "dispatch" ? "dispatch" : "turn"} \`${attempt.id}\`: ${cause}.${attempt.promptStarted ? "" : " The prompt was never sent."}`;
      if (!this.store.turnAttempts.cancel(attempt.id, message, attempt.source !== "dispatch")) return;
      await this.retireParkedTurnCards(attempt.id);
      if (attempt.source === "dispatch") {
        const cancelled = this.store.turnAttempts.get(attempt.id)!;
        await this.dispatchWatcher?.publishAdoptedResult(attempt.id, cancelled.outcome!);
        if (isolatedIngest) {
          await this.replayCompletedDispatch(cancelled.outcome!, { action: "terminalize" });
          if (notifyThread) await this.adapter.sendMessage({ platform: this.platformForChannel(notifyThread), id: notifyThread }, message);
        } else if (channelRef !== attempt.spec.target) {
          await this.replayCompletedDispatch(cancelled.outcome!, { action: "report_back", returnTo: channelRef });
        } else {
          await this.adapter.sendMessage({ platform, id: channelRef }, message);
          this.store.updateDelegationStatus(attempt.id, "failed");
        }
      } else {
        if (attempt.source === "inbound") this.store.settleInboundExecution(attempt.id.slice("inbound-".length));
        if (attempt.source === "schedule") this.store.scheduledOccurrences.settle(attempt.id);
        await finishLiveTurn(this.config.DATA_DIR, { id: attempt.id, status: "cancelled",
          channelRef: attempt.spec.target, finishedUtc: new Date().toISOString(), reason: message });
        await this.adapter.sendMessage({ platform, id: channelRef }, message);
      }
      return;
    }
    // The pending HTTP result and recorded stalled reason survive a park.
    // Only a configured notify thread also receives a Discord notice.
    if (isolatedIngest && !notifyThread) return;
    if (this.adapter.sendChoiceCard && actions.includes("resume") && !isAwaitingReauth(attempt.stalledReason)) {
      body += "\nUse Resume or `/seam workflows resume:<id>` to continue under the thread's current configuration, or Cancel.";
    }
    if (!this.adapter.sendChoiceCard || !actions.length || isAwaitingReauth(attempt.stalledReason)) {
      if (attempt.stallNoticeUtc) return;
      const { id: messageId, ...ref } = await this.adapter.sendMessage({ platform, id: channelRef }, body);
      return { ...ref, messageId };
    }
    const rebuild = attempt.spec.session === "live" && !isAwaitingReauth(attempt.stalledReason)
      && !!this.recordForChannel(attempt.spec.target, this.platformForAttempt(attempt));
    const spec = parkedTurnChoiceSpec(attempt.id, body, {
      resume: workflowActionLabel("resume", current!, new Date()), cancel: workflowActionLabel("cancel", current!, new Date()),
    }, actions, rebuild ? attempt.generation : undefined);
    // A notice timestamp cannot deduplicate a card whose availability changed.
    if (notices.some(card => card.body === spec.body && card.options.length === spec.options.length
      && card.options.every((option, index) => option.kind === "prompt"
        && option.payload === spec.options[index]!.payload
        && (index === actions.length ? option.label === "Rebuild"
          : option.label.startsWith(actions[index] === "resume" ? "Resume " : "Cancel "))))) return;
    await this.retireParkedTurnCards(attempt.id);
    const record = await this.bindThreadRecord({ platform, id: channelRef });
    const posted = await this.publishChoiceCard(record, spec);
    if (!posted.ok) throw new Error(posted.error);
    return posted;
  }

  private async handleParkedTurnChoice(evt: ChoiceInteraction, card: ChoiceCard, optionIndex: number,
    request: { action: ParkedTurnAction | "rebuild"; attemptId: string; generation?: number }): Promise<void> {
    const access = { kind: "mutating" as const };
    const scope = evt.channel.parentId ?? evt.channel.id;
    const refusal = Orchestrator.isParticipantSlashRefused(this.config, "", evt.userId, { access })
      ? PARTICIPANT_CONFIG_REFUSAL
      : Orchestrator.isLockedSlashRefused(this.config, scope, "", evt.userId, { access })
        ? "🔒 This channel is locked — its configuration can't be changed." : null;
    const attempt = this.store.turnAttempts.get(request.attemptId);
    if (request.action === "rebuild") {
      const admins = this.config.SEAM_CONFIG_ADMIN_USER_IDS;
      if (refusal || admins?.size && !admins.has(evt.userId)) {
        await evt.followUpEphemeral(refusal ?? "🔒 `/seamadmin rebuild` is admin-only."); return;
      }
      const assertCurrent = () => {
        const current = this.store.turnAttempts.get(request.attemptId);
        if (!current || current.state !== "suspended" || current.generation !== request.generation
          || current.spec.session !== "live" || isAwaitingReauth(current.stalledReason)) {
          throw new Error("This attempt has finished or changed; nothing was rebuilt.");
        }
      };
      try { assertCurrent(); } catch (err) { await evt.followUpEphemeral((err as Error).message); return; }
      const claimed = this.store.claimChoiceClick({ choiceId: card.id, userId: evt.userId, userName: evt.userName, optionIndex });
      if (!claimed.ok) { await evt.followUpEphemeral("This parked-turn card has already been used or closed."); return; }
      let stopped: string;
      try { stopped = await this.performWorkflowAction("cancel", attempt!.id, attempt!.spec.target, assertCurrent); }
      catch (err) { stopped = err instanceof Error ? err.message : String(err); }
      await this.refreshChoiceCard(this.store.getChoiceCard(card.id) ?? claimed.card);
      const cancelled = this.store.turnAttempts.get(attempt!.id);
      if (!stopped.startsWith("🚫 Cancelled") || cancelled?.state !== "cancelled" || cancelled.generation !== request.generation) {
        await evt.followUpEphemeral(`${stopped} This card is used up; use \`/seam workflows\` to Resume or Cancel the parked work if still available.`); return;
      }
      const rebuild = this.queueRebuild({ platform: this.platformForAttempt(attempt!), id: attempt!.spec.target }, async (record, beforeAttach) => {
        const observedAtStart = record.acpSessionId;
        try {
          const result = await this.rebuildThreadInQueue(record, beforeAttach);
          if (!result.attached) throw new Error(result.attachmentReason);
          return "The attempt was stopped and the thread was rebuilt from its history. The original prompt was not sent again.";
        } catch (err) {
          const binding = this.store.get(record.id)?.acpSessionId === observedAtStart
            ? "The thread still has its old conversation." : "The thread's conversation has changed.";
          return `The attempt was stopped; the rebuild didn't finish because ${err instanceof Error ? err.message : String(err)}. ${binding} /seamadmin rebuild tries again.`;
        }
      }, text => evt.followUpEphemeral(text));
      const result = rebuild.catch(error => {
        const reason = error instanceof TurnWatchdogTimeoutError ? "took too long"
          : `lost its queue position (${error instanceof Error ? error.message : String(error)})`;
        return `The attempt was stopped; the rebuild ${reason} and was dropped. The thread keeps its old conversation. /seamadmin rebuild tries again.`;
      });
      await evt.followUpEphemeral(await result);
      return;
    }
    const unavailable = refusal ?? (!attempt ? "This parked turn is no longer available."
      : await this.workflowActionRefusal(request.action, request.attemptId, attempt.spec.target));
    if (unavailable) {
      await evt.followUpEphemeral(unavailable);
      return;
    }
    const claimed = this.store.claimChoiceClick({ choiceId: card.id, userId: evt.userId,
      userName: evt.userName, optionIndex });
    if (!claimed.ok) {
      await evt.followUpEphemeral("This parked-turn card has already been used or closed.");
      return;
    }
    const result = await this.performWorkflowAction(request.action, request.attemptId, attempt!.spec.target);
    await this.refreshChoiceCard(this.store.getChoiceCard(card.id) ?? claimed.card);
    await evt.followUpEphemeral(result);
  }

  /** Choice card for a parked re-auth. Not an elicitation row. */
  private async postReauthCard(channelRef: string, attemptId: string, park: ReauthPark, cause?: string): Promise<(MessageLink & { messageId: string }) | undefined> {
    try {
      const attempt = this.store.turnAttempts.get(attemptId);
      const platform = attempt && channelRef === attempt.spec.target ? this.platformForAttempt(attempt) : this.platformForChannel(channelRef);
      const existing = this.store.listOpenChoiceCards(platform, channelRef).find(card =>
        card.options.some(option => reauthAcceptAttemptId(option.payload) === attemptId));
      if (attempt) {
        const since = existing?.createdUtc ?? reauthWaitingSince(attempt);
        this.store.turnAttempts.markStalled(attemptId, `${reauthStalledReason(park)} since=${since}`);
      }
      const record = await this.bindThreadRecord({ platform, id: channelRef });
      const resolved = this.router.describeConfig(record);
      const location = attempt?.spec.location ?? resolved.location.value;
      const context = {
        agentId: attempt?.spec.agentId ?? attempt?.spec.migration?.agent ?? resolved.agent.value,
        host: isLocalLocation(location) ? os.hostname() : location,
        cause,
        promptStarted: attempt?.promptStarted === true,
        scheduled: attempt?.source === "schedule" && !continueFailedOnSignIn(attempt),
        sharedSession: attempt ? !this.store.turnAttempts.canConfirmReauth(attempt.id) : false,
      };
      if (existing) {
        this.store.setChoiceBody(existing.id, reauthWaitNotice(park, context));
        await this.refreshChoiceCard(this.store.getChoiceCard(existing.id)!);
        return existing.messageId ? { messageId: existing.messageId,
          jumpLinkUnavailableReason: "Reusing the existing provider sign-in card." } : undefined;
      }
      await this.adapter.sendMessage({ platform, id: channelRef }, reauthWaitNotice(park, context))
        .then(() => this.store.turnAttempts.markStallNoticeDelivered(attemptId))
        .catch(err => this.logger.warn({ err, attemptId }, "reauth wait notice failed"));
      if (!this.adapter.sendChoiceCard) return;
      const posted = await this.publishChoiceCard(record, reauthChoiceSpec(attemptId, park, context));
      if (!posted.ok) {
        this.logger.warn({ err: posted.error, attemptId, channelRef }, "reauth card was not posted");
      } else {
        this.store.turnAttempts.markStallNoticeDelivered(attemptId);
        return posted;
      }
    } catch (err) {
      this.logger.warn({ err, attemptId, channelRef }, "reauth card was not posted");
    }
  }

  /**
   * Accept records authentication and continues the same attempt. The click
   * does not enqueue a new dispatch.
   */
  private async acceptReauthChoice(
    evt: ChoiceInteraction,
    card: ChoiceCard,
    optionIndex: number,
    attemptId: string,
  ): Promise<void> {
    if (this.store.turnAttempts.get(attemptId)?.state === "suspended"
      && !this.store.turnAttempts.canConfirmReauth(attemptId)) {
      await evt.followUpEphemeral(SHARED_REAUTH_TASK_REFUSAL);
      return;
    }
    const claimed = this.store.claimChoiceClick({
      choiceId: card.id,
      userId: evt.userId,
      userName: evt.userName,
      optionIndex,
    });
    if (!claimed.ok) {
      const msg =
        claimed.reason === "already-clicked"
          ? "You already used this card."
          : claimed.reason === "exhausted"
            ? "This card is already taken."
            : "This card is closed.";
      await evt.followUpEphemeral(msg).catch(() => {});
      return;
    }
    const story = acceptReauthWait(this.store.turnAttempts, attemptId);
    const fresh = () => this.store.getChoiceCard(card.id) ?? claimed.card;
    if (!story) {
      await evt.followUpEphemeral("This attempt is not waiting for authentication.").catch(() => {});
      await this.refreshChoiceCard(fresh());
      return;
    }
    const promptStarted = this.store.turnAttempts.get(attemptId)?.promptStarted === true;
    // Keep job overrides while acknowledging the click before the run settles.
    const refusal = await this.continueSuspendedTurn(attemptId, false, false);
    await evt.followUpEphemeral(
      refusal
        ? `Authentication was recorded. The parked turn did not continue: ${refusal}`
        : promptStarted
          ? "Continuing the parked turn. The original prompt is not sent again."
          : "Continuing the parked turn. Its pending prompt will be sent once.",
    ).catch(() => {});
    await this.refreshChoiceCard(fresh());
  }

  /** Shared executors retain session, identity and submission checks. */
  private async continueSuspendedTurn(attemptId: string, manualResume: boolean, waitForSchedule = true): Promise<string | null> {
    let attempt = this.store.turnAttempts.get(attemptId);
    if (!attempt || attempt.state !== "suspended") return "the attempt is not suspended";
    if ((attempt.stalledReason?.startsWith(REAUTH_COMPLETED_PREFIX) || isAwaitingReauth(attempt.stalledReason))
      && !this.store.turnAttempts.canConfirmReauth(attemptId)) return SHARED_REAUTH_TASK_REFUSAL;
    if (attempt.remoteRecovery) {
      await this.handBackReauthRecovery(attempt, false);
      attempt = this.store.turnAttempts.get(attemptId);
      if (!attempt || attempt.state !== "suspended") return "the attempt is not suspended";
      if (attempt.remoteRecovery) return null;
    }
    if (attempt.source === "schedule") {
      const occurrence = this.store.scheduledOccurrences.get(attemptId);
      if (!occurrence) return "no suspended occurrence";
      const run = this.runScheduledPrompt(occurrence.scheduleId, occurrence, manualResume).catch((err) => {
        this.logger.warn({ err, id: attemptId }, "parked schedule continuation failed");
      });
      if (manualResume || !waitForSchedule) this.trackContinuation(run);
      else await run;
      return null;
    }
    if (attempt.source === "inbound") {
      const messageId = attemptId.startsWith("inbound-") ? attemptId.slice("inbound-".length) : "";
      const row = messageId ? this.store.getInbound(messageId) : null;
      if (!row) return "admission is terminal";
      const pending = this.store.recoverInboundChannel(row.channelRef, new Date().toISOString(), row.messageId);
      if (!pending) return "admission is terminal";
      await this.startRecoveredInbound(pending);
      return null;
    }
    const stale = (await this.dispatchWatcher?.listStaleRunning()) ?? [];
    const spec = stale.find((item) => item.id === attemptId);
    if (!spec) return "no suspended dispatch execution is recorded";
    return this.requestDispatchContinuation(spec, false, manualResume ? undefined
      : err => this.recordAutomaticResumeLookupFailure(attempt!, err));
  }

  /** Bridge readiness resumes transport waits, not provider sign-in waits. */
  async recoverWaitingTurns(location: string): Promise<void> {
    for (const attempt of this.store.turnAttempts.list("suspended")) {
      if (normalizeLocation(parseExecutionIdentity(attempt.identity)?.location ?? attempt.spec.location ?? "local") !== normalizeLocation(location)) continue;
      if (isBridgeWaitTimeout(attempt.stalledReason)) {
        this.trackContinuation(this.continueSuspendedTurn(attempt.id, false).then(refusal => {
          if (refusal) this.logger.warn({ id: attempt.id, cause: refusal }, "bridge continuation deferred");
        }).catch(err => this.logger.warn({ id: attempt.id, err }, "bridge continuation deferred")));
      }
    }
  }

  private async handleChoiceCardInteraction(evt: ChoiceInteraction): Promise<void> {
    const parsed = parseChoiceCustomId(evt.customId);
    if (!parsed) return;
    const card = this.store.getChoiceCard(parsed.choiceId);
    if (!card) {
      await evt.replyEphemeral("This card is no longer available.");
      return;
    }
    const auth = choiceClickRefusal(evt.userId, card, { has: (id) => this.userAllowed(card.platform, id) });
    if (auth === "not-allowed") {
      await evt.replyEphemeral("This bot is not available to you.");
      return;
    }
    if (auth === "not-target") {
      await evt.replyEphemeral("This card isn't for you.");
      return;
    }
    if (auth === "closed") {
      await evt.replyEphemeral("This card is closed.");
      return;
    }

    if (isChoiceMultiSelect(card) && card.select) {
      await this.handleMultiSelectChoice(evt, card, parsed);
      return;
    }

    let optionIndex = parsed.optionIndex;
    if (parsed.kind === "select") {
      const v = evt.values?.[0];
      optionIndex = v !== undefined ? Number.parseInt(v, 10) : undefined;
    }
    if (optionIndex === undefined) {
      await evt.replyEphemeral("Unknown option.");
      return;
    }
    const option = card.options[optionIndex];
    if (!option) {
      await evt.replyEphemeral("Unknown option.");
      return;
    }

    const reauthAttemptId = option.kind === "prompt" ? reauthAcceptAttemptId(option.payload) : null;
    if (reauthAttemptId) {
      await this.acceptReauthChoice(evt, card, optionIndex, reauthAttemptId);
      return;
    }

    const parked = option.kind === "prompt" ? parkedTurnAction(option.payload) : null;
    if (parked) {
      await this.handleParkedTurnChoice(evt, card, optionIndex, parked);
      return;
    }

    if (option.kind === "custom" && parsed.kind !== "modal") {
      await evt.showModal({
        customId: makeChoiceModalId(card.id, optionIndex),
        title: option.label.slice(0, 45),
        label: "Your response",
        maxLength: CHOICE_CUSTOM_TEXT_MAX,
      });
      return;
    }

    const payload =
      option.kind === "custom"
        ? (evt.fields?.payload ?? "").slice(0, CHOICE_CUSTOM_TEXT_MAX)
        : (option.payload ?? "");
    if (option.kind === "custom" && !payload.trim()) {
      await evt.replyEphemeral("Type something before submitting.");
      return;
    }

    const selected = await this.commitChoiceSelection(card, [optionIndex], {
      id: evt.userId, name: evt.userName,
    }, payload);
    if (!selected.ok) {
      if (selected.phase === "validation") await evt.replyEphemeral(selected.error);
      else await evt.followUpEphemeral(selected.error).catch(() => {});
    }
  }

  /**
   * Multi-select (#94): SELECT stores a pending pick (no emit) and re-renders
   * the same message; CONFIRM emits one combined prompt and freezes.
   */
  private async handleMultiSelectChoice(
    evt: ChoiceInteraction,
    card: ChoiceCard,
    parsed: { choiceId: string; optionIndex?: number; kind: "option" | "select" | "modal" | "confirm" }
  ): Promise<void> {
    if (parsed.kind === "select") {
      const indices = parseChoiceSelectValues(evt.values, card.options.length);
      this.choicePending.set(choicePendingKey(card.id, evt.userId), indices);
      await this.refreshChoiceCard(card, { pendingSelection: indices });
      return;
    }
    if (parsed.kind !== "confirm") {
      await evt.replyEphemeral("Unknown option.");
      return;
    }
    const indices = this.choicePending.get(choicePendingKey(card.id, evt.userId)) ?? [];
    const selected = await this.commitChoiceSelection(card, indices, { id: evt.userId, name: evt.userName });
    if (!selected.ok) {
      if (selected.phase === "validation") await evt.replyEphemeral(selected.error);
      else await evt.followUpEphemeral(selected.error).catch(() => {});
    } else this.choicePending.delete(choicePendingKey(card.id, evt.userId));
  }

  private async commitChoiceSelection(
    card: ChoiceCard, indices: number[], actor: { id: string; name: string }, payload = "", source: "discord" | "agent" = "discord"
  ): Promise<{ ok: true; dispatchId: string } | { ok: false; error: string; phase: "validation" | "claim" | "publication" }> {
    if (card.select && !choiceSelectionInRange(indices.length, card.select)) {
      return { ok: false, error: choiceConfirmNudge(card.select), phase: "validation" };
    }
    const authoringSession = this.store.getByChannel(card.platform, card.channelRef);
    const target = card.select ? (card.defaultTarget ?? { type: "live" as const }) : resolveOptionTarget(card, card.options[indices[0]!]!);
    const destLive = await this.choiceTargetLive(card, target);
    const shared = { card, actor, enqueue: async () => {}, authoringSession, destLive, source,
      ...(authoringSession ? { cwd: this.effectiveCwd(authoringSession) } : {}), defaultModel: this.choiceDefaultModel(authoringSession) };
    const planned = card.select
      ? planChoiceMultiDispatch({ ...shared, optionIndices: indices })
      : planChoiceDispatch({ ...shared, optionIndex: indices[0]!, payload });
    if (!planned.ok) return { ...planned, phase: "validation" };
    if (target.type === "thread" && target.threadId && !this.store.getByChannel(card.platform, target.threadId)) {
      return { ok: false, error: "Unknown destination thread.", phase: "validation" };
    }
    const claimed = this.store.claimChoiceClick({ choiceId: card.id, userId: actor.id, userName: actor.name,
      optionIndex: indices[0]!, ...(card.select ? { optionIndices: indices } : {}) });
    if (!claimed.ok) return { ok: false, error: claimed.reason === "already-clicked" ? "You already used this card."
      : claimed.reason === "exhausted" ? "This card is already taken." : "This card is closed.", phase: "claim" };
    try {
      await enqueueDispatchSpec(this.config.DATA_DIR, planned.spec, this.store.turnAttempts);
      this.store.setChoiceClickDelivery(card.id, actor.id, planned.dispatchId);
      return { ok: true, dispatchId: planned.dispatchId };
    } catch (error) {
      this.logger.warn({ err: error, choiceId: card.id }, "choice: enqueue failed after claim");
      return { ok: false, error: error instanceof Error ? error.message : String(error), phase: "publication" };
    } finally {
      await this.refreshChoiceCard(this.store.getChoiceCard(card.id) ?? claimed.card);
    }
  }

  private async choiceDestLive(
    card: ChoiceCard,
    optionIndex: number
  ): Promise<"ok" | "gone" | "archived"> {
    const option = card.options[optionIndex];
    if (!option) return "gone";
    return this.choiceTargetLive(card, resolveOptionTarget(card, option));
  }

  private async choiceTargetLive(
    card: ChoiceCard,
    target: { type: "live" | "isolated" | "thread"; threadId?: string }
  ): Promise<"ok" | "gone" | "archived"> {
    const destId = target.type === "thread" && target.threadId ? target.threadId : card.channelRef;
    if (!this.adapter.getThreadLiveState) return "ok";
    try {
      const live = await this.adapter.getThreadLiveState({ platform: this.platformForChannel(destId), id: destId });
      if (live === undefined) return "gone";
      if (live.archived) return "archived";
      return "ok";
    } catch {
      return "ok";
    }
  }

  /**
   * Handle a `seam-watch` fence (#60): the MCP-less fallback for agents like agy.
   * The body is JSON `{ kind, spec, intervalSeconds, prompt, expiresInSeconds,
   * match?, reason?, mode?, maxFires? }`; register the watch for THIS thread
   * (self-scope, mirroring the MCP tool), then replace the block with a one-line
   * confirmation. Same guards as `watch_create` (including the command gate). On
   * any parse/validation failure, post a short note rather than raw JSON.
   */
  private async emitWatchFence(channel: ChannelRef, fence: CompletedFence): Promise<void> {
    const record = this.store.getByChannel(channel.platform, channel.id);
    if (!record) {
      await this.adapter
        .sendMessage(channel, "_(Couldn't register a watch — this thread has no bound session.)_")
        .catch(() => {});
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(fence.content.trim()) as Record<string, unknown>;
    } catch {
      await this.adapter
        .sendMessage(
          channel,
          "_(Couldn't register a watch — the `seam-watch` block must be JSON `{ kind, spec, intervalSeconds, prompt, expiresInSeconds }`.)_"
        )
        .catch(() => {});
      return;
    }
    const result = this.createWatch(record, {
      kind: parsed.kind as WatchKind,
      spec: typeof parsed.spec === "string" ? parsed.spec : "",
      match: typeof parsed.match === "string" ? parsed.match : undefined,
      intervalSeconds: Number(parsed.intervalSeconds),
      prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
      mode: parsed.mode === "each" ? "each" : "once",
      maxFires: parsed.maxFires === undefined ? undefined : Number(parsed.maxFires),
      expiresInSeconds: Number(parsed.expiresInSeconds),
    });
    if (!result.ok) {
      await this.adapter.sendMessage(channel, `_(Watch not registered: ${result.error})_`).catch(() => {});
      return;
    }
    await this.sendResultCard(
      channel,
      "🔔 Watch registered",
      `Checking every ${result.intervalSeconds}s until ${result.expiresAtUtc} (id \`${result.watchId}\`). Cancel with \`/seam workflows\`.`,
      WATCH_COLOR
    ).catch(() => {});
    this.logger.info(
      { watchId: result.watchId, channel: channel.id },
      "watch: registered via seam-watch fence"
    );
  }

  /**
   * Render a fence as an inline ```lang\n...\n``` Discord message,
   * with an optional trailing notice paragraph.
   */
  private async emitFenceInline(
    channel: ChannelRef,
    fence: CompletedFence,
    opts: { notice?: string } = {}
  ): Promise<void> {
    const body = `\`\`\`${fence.lang}\n${fence.content}\n\`\`\``;
    const text = opts.notice ? `${body}\n\n${opts.notice}` : body;
    try {
      await this.adapter.sendMessage(channel, text);
    } catch (err) {
      this.logger.warn({ err }, "fence inline send failed");
    }
  }

  /**
   * Upload a fence as a Discord file attachment. Falls back to inline
   * rendering if the adapter doesn't support file uploads or the
   * content exceeds Discord's 25 MB limit.
   */
  private async emitFenceAttachment(
    channel: ChannelRef,
    fence: CompletedFence,
    counter: number,
    opts: { notice?: string } = {}
  ): Promise<void> {
    if (!this.adapter.sendFile) {
      await this.emitFenceInline(channel, fence, opts);
      return;
    }
    const filename =
      fence.ext === "Dockerfile"
        ? counter === 1
          ? "Dockerfile"
          : `Dockerfile.${counter}`
        : `snippet-${counter}.${fence.ext}`;
    try {
      const buf = Buffer.from(fence.content, "utf8");
      const MAX = 25 * 1024 * 1024;
      if (buf.byteLength > MAX) {
        await this.adapter.sendMessage(
          channel,
          `_Code block too large to upload (${buf.byteLength} B, Discord 25 MB limit)._${
            opts.notice ? `\n\n${opts.notice}` : ""
          }`
        );
        return;
      }
      await this.adapter.sendFile(channel, {
        data: buf,
        filename,
        mimeType: fence.mimeType,
      });
      if (opts.notice) {
        try {
          await this.adapter.sendMessage(channel, opts.notice);
        } catch (err) {
          this.logger.warn({ err }, "fence attachment notice send failed");
        }
      }
    } catch (err) {
      this.logger.warn({ err, filename }, "fence upload failed");
    }
  }

  // --- repo picker ---

  /**
   * Use the shared host-root resolver for the repo picker and typed paths.
   */
  private async resolveRequestedRepoPath(
    channel: ChannelRef,
    requested: string,
    locationOverride?: string
  ): Promise<string> {
    const location = locationOverride ?? resolveThreadLocation(this.config, channel.id);
    return this.getConfigApplyPlan().resolveRequestedRepoPath(location, requested);
  }

  private async applyPickedRepo(
    channel: ChannelRef,
    requested: string
  ): Promise<{ ok: true; record: SessionRecord } | { ok: false; error: string }> {
    let resolved: string;
    try {
      resolved = await this.resolveRequestedRepoPath(channel, requested);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
    const location = resolveThreadLocation(this.config, channel.id);
    const root = this.bridgeHub?.get(location)?.host.workspaceRoot;
    if (root && !isWithinRoot(resolved, root)) {
      return {
        ok: false,
        error: `Repo \`${resolved}\` is outside host \`${location}\` workspace root (\`${root}\`).`,
      };
    }
    const record = this.router.ensureSessionRecord({
      platform: channel.platform,
      channelRef: channel.id,
      ...(channel.parentId ? { parentRef: channel.parentId } : {}),
      cwd: this.config.REPOS_ROOT,
    });
    const pinned = this.persistSessionCwd(record, resolved);
    await this.router.invalidate(record.id);
    return { ok: true, record: pinned };
  }

  /**
   * Interactive CWD picker for the thread's bound host. Paginates past
   * Discord's 25-option select cap and offers a "Type a path…" modal.
   * Returns the picked (or typed) path, or null on timeout / missing root.
   */
  private async promptRepoPath(
    channel: ChannelRef,
    opts?: {
      title?: string;
      location?: string;
      authorizedUserIds?: ReadonlySet<string>;
      includeInherit?: boolean;
    }
  ): Promise<string | null> {
    const location = opts?.location ?? resolveThreadLocation(this.config, channel.id);
    const dirs = await this.listHostWorkspacePaths(channel.id, location);
    if (dirs === undefined) {
      await this.adapter.sendMessage(
        channel,
        `❌ Host \`${location}\` did not report workspaces.`
      );
      return null;
    }

    if (!this.adapter.sendChoicePicker) {
      const lines = dirs
        .slice(0, 20)
        .map((p) => `• ${path.basename(p)}`)
        .join("\n");
      await this.adapter.sendMessage(
        channel,
        `🗂️ **Available repos** on \`${location}\`\n${this.renderer.codeBlock(lines)}\nUse \`/seam config repo path:<name>\`.`
      );
      return null;
    }

    const inheritChoice = opts?.includeInherit
      ? [{ value: INHERIT_VALUE, label: "Inherit", description: "Clear this thread's repo overlay" }]
      : [];

    const result = await this.adapter.sendChoicePicker(channel, {
      panel: {
        color: 0x5865f2,
        title: opts?.title ?? "🗂️ Select a project",
        description:
          dirs.length === 0
            ? `No listed folders on \`${location}\`. Type a custom path.`
            : `Host: \`${location}\`. ${dirs.length} folder${dirs.length === 1 ? "" : "s"}.`,
        fields: [],
      },
      choices: [
        ...inheritChoice,
        ...dirs.map((p) => ({
          value: p,
          label: path.basename(p),
          description: p,
        })),
      ],
      authorizedUserIds: opts?.authorizedUserIds ?? mayConfigureUserIds(this.config),
      allowCustom: {
        buttonLabel: "Type a path…",
        modalTitle: "Custom repo path",
        inputLabel: "Path",
        placeholder: "Folder name or absolute path",
      },
      validate: async (value) => {
        if (value === INHERIT_VALUE) return null;
        try {
          const resolved = await this.resolveRequestedRepoPath(channel, value);
          const root = this.bridgeHub?.get(location)?.host.workspaceRoot;
          if (root && !isWithinRoot(resolved, root)) {
            return `Path is outside host \`${location}\` workspace root (\`${root}\`).`;
          }
          return null;
        } catch (err) {
          return (err as Error).message;
        }
      },
      successPanel: (pickedChoice, username) => ({
        color: 0x57f287,
        title: "✅ Project selected",
        fields: [
          { name: "Project", value: `\`${pickedChoice.label}\``, inline: true },
        ],
        footer: `Selected by ${username}`,
      }),
    });

    return result?.value ?? null;
  }

  /**
   * D11/#575: enumerate workspaces on the bound bridge. Local and remote use
   * the same RPC and readiness semantics.
   */
  private async listHostWorkspacePaths(
    threadId?: string,
    locationOverride?: string
  ): Promise<string[] | undefined> {
    const location = locationOverride ?? resolveThreadLocation(this.config, threadId);
    if (this.bridgeHub) {
      try {
        const ws = await this.bridgeHub.listWorkspaces(location);
        return ws.map((w) => w.path);
      } catch (err) {
        this.logger.warn({ err, location }, "listWorkspaces on host failed");
        return [];
      }
    }
    return [];
  }

  // --- /seam preset … -------------------------------------------------------

  // --- projects: DB-backed channel activation (#22) -------------------------

  private async cmdProject(i: ChatInputCommandInteraction): Promise<void> {
    const sub = i.options.getSubcommand(true);
    switch (sub) {
      case "new": return this.cmdProjectNew(i);
      case "list": return this.cmdProjectList(i);
      case "remove": return this.cmdProjectRemove(i);
      default:
        await replyToInteraction(i, {
          content: `Unknown project subcommand: ${sub}`,
          flags: MessageFlags.Ephemeral,
        });
    }
  }

  /**
   * The channel id to activate/deactivate. This must match what the incoming-
   * message gate checks — a thread's *parent* channel (`DISCORD_ALLOWED_CHANNEL_IDS`
   * is keyed on parents). Run in a thread → the parent; run in a plain channel →
   * the channel itself. Mirrors the scope resolution in handleSlashInteraction.
   */
  private projectScopeId(
    i: ChatInputCommandInteraction | MessageComponentInteraction | ModalSubmitInteraction | AutocompleteInteraction
  ): string | undefined {
    const ch = i.channel;
    return ch?.isThread() ? (ch.parentId ?? undefined) : i.channelId ?? undefined;
  }

  private projectDescription(p: ActiveProject): string | null {
    if (!p.configJson) return null;
    try {
      const parsed = JSON.parse(p.configJson) as { description?: string };
      return parsed.description ?? null;
    } catch {
      return null;
    }
  }

  private async cmdProjectNew(i: ChatInputCommandInteraction): Promise<void> {
    const channelRef = this.projectScopeId(i);
    if (!channelRef) {
      await replyToInteraction(i, {
        content: "Use `/seamadmin project new` inside a server channel or thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const description = i.options.getString("description") ?? null;
    const existing = this.store.getActiveProject(channelRef);
    const now = new Date().toISOString();
    // Preserve an earlier description if none is supplied on re-activation.
    const configJson = description
      ? JSON.stringify({ description })
      : existing?.configJson ?? null;
    this.store.upsertActiveProject({
      channelRef,
      enabled: true,
      configJson,
      createdUtc: existing?.createdUtc ?? now,
      updatedUtc: now,
    });
    const wasActive = existing?.enabled === true;
    await replyToInteraction(i, {
      content:
        `${wasActive ? "🔁 Re-activated" : "✅ Activated"} <#${channelRef}> for seam-acp.` +
        (description ? `\n📝 ${description}` : "") +
        `\nThreads here now respond even without an env allowlist entry.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  private async cmdProjectList(i: ChatInputCommandInteraction): Promise<void> {
    const projects = this.store.listActiveProjects();
    if (projects.length === 0) {
      await replyToInteraction(i, {
        content: "No active projects yet. Activate one with `/seamadmin project new`.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const lines = projects.map((p) => {
      const desc = this.projectDescription(p);
      const state = p.enabled ? "🟢" : "⚪";
      return `${state} <#${p.channelRef}>${desc ? ` — ${desc}` : ""}`;
    });
    await replyToInteraction(i, {
      content: `**Active projects** (${projects.length})\n${lines.join("\n")}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  private async cmdProjectRemove(i: ChatInputCommandInteraction): Promise<void> {
    const channelRef = this.projectScopeId(i);
    if (!channelRef) {
      await replyToInteraction(i, {
        content: "Use `/seamadmin project remove` inside a server channel or thread.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const existing = this.store.getActiveProject(channelRef);
    if (!existing) {
      await replyToInteraction(i, {
        content: `<#${channelRef}> is not an active project.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    this.store.removeActiveProject(channelRef);
    await replyToInteraction(i, {
      content: `🗑️ Deactivated <#${channelRef}>. It now relies on the env allowlist only.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  private async cmdPresetList(i: ChatInputCommandInteraction): Promise<void> {
    await this.presetsUi.ready;
    return this.presetsUi.ui.cmdPresetList(this.presetsUi.interaction(i));
  }
  private async cmdPresetCreate(i: ChatInputCommandInteraction): Promise<void> {
    await this.presetsUi.ready;
    return this.presetsUi.ui.cmdPresetCreate(this.presetsUi.interaction(i));
  }
  private async cmdPresetEdit(i: ChatInputCommandInteraction): Promise<void> {
    await this.presetsUi.ready;
    return this.presetsUi.ui.cmdPresetEdit(this.presetsUi.interaction(i));
  }
  private async cmdPresetApply(i: ChatInputCommandInteraction): Promise<void> {
    await this.presetsUi.ready;
    return this.presetsUi.ui.cmdPresetApply(this.presetsUi.interaction(i));
  }
  private async cmdPresetThread(i: ChatInputCommandInteraction): Promise<void> {
    await this.presetsUi.ready;
    return this.presetsUi.ui.cmdPresetThread(this.presetsUi.interaction(i));
  }
  private async cmdPresetShow(i: ChatInputCommandInteraction): Promise<void> {
    await this.presetsUi.ready;
    return this.presetsUi.ui.cmdPresetShow(this.presetsUi.interaction(i));
  }
  private async cmdPresetDelete(i: ChatInputCommandInteraction): Promise<void> {
    await this.presetsUi.ready;
    return this.presetsUi.ui.cmdPresetDelete(this.presetsUi.interaction(i));
  }
  private async cmdPresetBuilder(i: ChatInputCommandInteraction | MessageComponentInteraction, existing?: Preset, createScope?: string | null, seedRole?: string | null): Promise<void> {
    await this.presetsUi.ready;
    await this.presetsUi.ui.cmdPresetBuilder(this.presetsUi.interaction(i), existing, createScope, seedRole);
  }

  private startPresetOpeningTurn(
    thread: ChannelRef,
    _record: SessionRecord,
    preset: Preset,
    authorId: string
  ): void {
    const prompt = (preset.instructions ?? "").trim();
    if (!prompt) return;
    // #174: this opens a brand-new channel turn WITHOUT going through
    // `handleIncomingMessage`, so it needs its own admission check — otherwise
    // a `/seam preset thread` landing during the drain starts a turn after the
    // quiesce snapshot. The thread and its applied preset are already durable;
    // only the opening turn is skipped, and the user can prompt it after boot.
    if (this.intakeStopped) {
      this.logger.info({ thread: thread.id }, "preset opening turn skipped; shutting down");
      return;
    }
    const synthetic: IncomingMessage = {
      channel: thread,
      authorId,
      authorIsBot: false,
      text: prompt,
    };
    void this.queueOnChannel(thread.id, (fence) => this.handleIncomingMessageInner(synthetic, fence)).catch(
      (err) => {
        this.logger.warn({ err, thread: thread.id }, "preset thread: opening turn failed");
      }
    );
  }

  /**
   * Apply a preset's settings to a session. Returns a human-readable summary of
   * what changed (and what was skipped).
   *
   * Ordering matters: an agent switch resets the config and drops the ACP
   * session binding, so it runs first and the record is re-read afterwards.
   * All remaining edits — config fields and repo path — are then written in a
   * SINGLE upsert; writing them separately would let a later `upsert(...record)`
   * clobber the `configJson` an earlier write had just persisted.
   */
  private async applyPresetToSession(
    channel: ChannelRef,
    record: SessionRecord,
    preset: Preset,
    options: { fresh?: boolean } = {}
  ): Promise<string> {
    return this.getConfigApplyPlan().applyPresetToSession(channel, record, preset, options);
  }

  // --- helpers ---

  private async bindThreadRecord(channel: ChannelRef, cwd = this.config.REPOS_ROOT): Promise<SessionRecord> {
    const existing = this.store.getByChannel(channel.platform, channel.id);
    const parentId = channel.parentId ?? existing?.parentRef;
    const resolved = channel.platform === "google-chat" ? await this.adapter.resolveChannel?.(channel) ?? channel : parentId
      ? { ...channel, parentId }
      : await this.adapter.resolveChannel?.(channel) ?? channel;
    return this.router.ensureSessionRecord({ platform: resolved.platform, channelRef: resolved.id,
      ...(resolved.parentId ? { parentRef: resolved.parentId } : {}), cwd });
  }

  /** The executing admission, not a later queued message, owns the reply target. */
  deliveryForChannel(channel: ChannelRef, inboundMessageId?: string) {
    const record = this.store.getByChannel(channel.platform, channel.id);
    const root = record?.channelRef ?? (channel.platform === "google-chat" ? channel.parentId ?? channel.id : channel.id);
    const marker = this.liveTurnByChannel.get(root) ?? [...this.adoptingRemoteResults].find(id => {
      const attempt = this.store.turnAttempts.get(id);
      return attempt?.source === "inbound" && attempt.spec.target === root;
    });
    const messageId = inboundMessageId ?? (marker?.startsWith("inbound-") ? marker.slice("inbound-".length) : undefined);
    const row = messageId ? this.store.getInbound(messageId) : null;
    if (!row?.deliveryChannel || row.platform !== channel.platform || (channel.id !== row.channelRef && channel.id !== row.deliveryChannel.id
      && !(inboundMessageId && channel.platform === "google-chat" && channel.id.startsWith(`${row.channelRef}.`)))) return { channel };
    const from = row.deliveryChannel.id;
    return { channel: row.deliveryChannel, continued: (destination: ChannelRef) => {
      this.store.continueInboundDelivery(row.messageId, destination);
      this.store.turnAttempts.continueDelivery(inboundAttemptId(row.messageId), from, destination.id);
    } };
  }

  private channelRefFromInteraction(
    i: ChatInputCommandInteraction | MessageComponentInteraction | ModalSubmitInteraction
  ): ChannelRef | undefined {
    if (!i.channelId) return undefined;
    const ch = i.channel;
    const parentId =
      ch?.isThread() && "parentId" in ch && typeof ch.parentId === "string"
        ? ch.parentId
        : undefined;
    return {
      platform: PLATFORM,
      id: i.channelId,
      ...(parentId ? { parentId } : {}),
    };
  }

  private recordFromInteraction(
    i: ChatInputCommandInteraction
  ): ReturnType<SessionRouter["ensureSessionRecord"]> | undefined {
    const channel = this.channelRefFromInteraction(i);
    if (!channel) return undefined;
    return this.router.ensureSessionRecord({
      platform: channel.platform,
      channelRef: channel.id,
      ...(channel.parentId ? { parentRef: channel.parentId } : {}),
      cwd: this.config.REPOS_ROOT,
    });
  }

  /** Effective cwd for spawn, status cards, and other runtime-adjacent paths.
   *  Never use `record.repoPath` for that — it is a session overlay that may
   *  still hold the REPOS_ROOT creation default (#207). */
  private effectiveCwd(record: SessionRecord): string {
    return this.router.describeConfig(record).cwd.value;
  }

  /** Persist an explicit session-scope cwd pin. Distinct from thread/channel overlays. */
  private persistSessionCwd(record: SessionRecord, repoPath: string): SessionRecord {
    const cfg = this.store.readConfig(record);
    cfg.sessionCwdExplicit = true;
    const next: SessionRecord = {
      ...record,
      repoPath,
      configJson: this.store.writeConfig(cfg),
      updatedUtc: new Date().toISOString(),
    };
    this.store.upsert(next);
    return this.store.get(record.id) ?? next;
  }

  private persistConfig(
    record: ReturnType<SessionRouter["ensureSessionRecord"]>,
    cfg: ReturnType<SessionStore["readConfig"]>
  ): void {
    this.store.upsert({
      ...record,
      configJson: this.store.writeConfig(cfg),
      updatedUtc: new Date().toISOString(),
    });
  }

  private repoDisplay(repoPath: string | null): string {
    if (!repoPath) return "(unset)";
    const root = path.resolve(this.config.REPOS_ROOT);
    const abs = path.resolve(repoPath);

    let displayName = abs;
    if (abs === root) {
      displayName = "/";
    } else if (abs.startsWith(root + path.sep)) {
      displayName = abs.slice(root.length + 1);
    }

    if (displayName !== "/" && displayName !== "(unset)" && displayName !== abs) {
      const rootFolder = displayName.split(path.sep)[0] ?? "";
      const emoji = this.config.REPO_EMOJIS.get(rootFolder) || this.config.REPO_EMOJIS.get(displayName);
      if (emoji) {
        return `${emoji} ${displayName}`;
      }
    }

    return displayName;
  }
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  lastActivityAt?: () => number,
): Promise<T | "timeout"> {
  // A new prompt gets a full silence window while it prepares its submission.
  // Later runtime activity extends the deadline.
  const started = Date.now();
  return raceUntilSilence(promise, {
    silenceMs: timeoutMs,
    lastActivityAt: () => {
      const at = lastActivityAt?.();
      return typeof at === "number" && Number.isFinite(at) ? Math.max(started, at) : started;
    },
  });
}

function parseCsv(s: string): string[] {
  return s
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
}

function voiceConsoleEmbed(panel: VoiceConsolePanelSpec): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(panel.color)
    .setTitle(panel.title)
    .addFields(panel.fields.map((field) => ({
      name: field.name,
      value: field.value,
      inline: field.inline ?? false,
    })));
  if (panel.description) embed.setDescription(panel.description);
  if (panel.footer) embed.setFooter({ text: panel.footer });
  return embed;
}

function editorDraftKey(userId: string, bindingId: string): string {
  return `${userId}\u0000${bindingId}`;
}

function formatVoiceDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

// Re-export for convenience.
export type { EmbedBuilder };
