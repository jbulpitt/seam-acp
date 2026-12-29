import { createHash, randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { ChatAdapter, ChannelRef, DeliveryChannelContext, DeliveryNonceLookup, DeliveryNonceOptions, IncomingMessage,
  MessageAttachment, MessageRef, ChoiceCardPost, ChoiceInteraction, ComponentEvent, ElicitationCardPost } from "../chat-adapter.js";
import type { StructuredPanel, StructuredLayout } from "../../core/types.js";
import { theWaiting } from "../../core/parked-prompts/notice.js";
import { serializePanelText } from "../renderer.js";
import type { SessionStore } from "../../core/session-store.js";
import { makeSessionId } from "../../core/session-store.js";
import { threadPresetKey } from "../../config.js";
import type { ConfigMutationService } from "../../core/config-mutation.js";
import type { InboundCommandResult, SpaceMaintenanceReceipt } from "../../core/inbound-admission/types.js";
import { DispatchSuspendedError } from "../../core/dispatch/attempt-store.js";
import { firstErrorLine, SIMPLE_FAILURE_LINE, SIMPLE_FAILURE_TITLE, SIMPLE_SUCCESS_LINE, SIMPLE_SUCCESS_TITLE } from "../../core/rebuild-card.js";
import type { MessagePage, MessagePageRequest } from "../../core/message-reader.js";
import type { GoogleChatHistoryReader } from "../../core/messages/google-chat-history.js";
import { fetchMessagePage as fetchSpaceMessagePage, findMessageByNonce as findSpaceMessageByNonce,
  type GoogleChatHistoryTarget } from "../../core/messages/google-chat-space-history.js";
import type { GoogleDriveUploader } from "../../core/files/google-drive-upload.js";
import type { ComponentAcknowledgement } from "../interaction-response.js";
import type { Orchestrator } from "../discord/orchestrator.js";
import type { GoogleApi } from "./api.js";
import { googleErrorStatus, isGoogleChatCreateCollision, isGoogleChatThreadReplyLimit } from "./api.js";
import { googleChatClientMessageId } from "./message-id.js";
import { imageMimeType, uploadChatFile, type ChatMediaFile } from "./media-upload.js";
import { chatFileReaders } from "./file-readers.js";
import { PubSubPullTransport } from "./transport.js";
import { SpaceWriteQueue } from "./write-queue.js";
import { formatGoogleChatText, GOOGLE_CHAT_TEXT_MARKUP_SYNTAX } from "./text-format.js";
import { splitGoogleChatText } from "./text-split.js";
import { parseGoogleChatCardClick, type GoogleChatCardClickEvent } from "./card-click.js";
import { renderGoogleChatPanel, renderGoogleChatLayout, renderGoogleChatChoiceCard,
  renderGoogleChatElicitationCard, renderGoogleChatPrivateForm, type GoogleChatCardsMessage } from "./card-renderer.js";
import { parseGoogleChatCommand, parseGoogleChatNewArgs, type GoogleChatCommand, type GoogleChatCommandEvent } from "./commands.js";
import { bindGoogleChatSession, executeGoogleChatCommand, type GoogleChatCommandDeps } from "./command-actions.js";
import { GoogleChatSessionSpaces } from "./session-spaces.js";
import { messageRoot, threadContext } from "./thread-context.js";
import { hasAppMention, mentionsChatApp, isSharedSpace, stripAppMentions,
  type GoogleChatAnnotation, type GoogleChatSpace, type GoogleChatSpaceLifecycle } from "./spaces.js";
import type { GoogleChatSpaceEvents } from "./space-events.js";
import type { ParsedWorkspaceChatMessage } from "./workspace-message-event.js";
import { GoogleChatScheduleList, GOOGLE_CHAT_SCHEDULE_ACTION, type GoogleChatScheduleListOptions } from "./schedule-list.js";
import { renderGoogleChatConfigPicker, GOOGLE_CHAT_CONFIG_ACTION, type GoogleChatConfigPickerCommand } from "./config-picker.js";

export const GOOGLE_CHAT_PLATFORM = "google-chat";
const root = "https://chat.googleapis.com/v1";
const continuationNote = "Continued from the previous thread (reply limit reached)";
const resetConfirmPrefix = "seam-chat-reset:";
const rebuildDone = "Rebuild finished.";
const resetDone = "Seam is starting fresh. Your messages are still here. To have Seam read them again, use /rebuild.";
type ChatMessage = { name?: string; text?: string; thread?: { name?: string }; threadReply?: boolean;
  clientAssignedMessageId?: string;
  createTime?: string;
  annotations?: GoogleChatAnnotation[];
  sender?: { name?: string; type?: string; displayName?: string };
  attachment?: Array<{ contentName?: string; contentType?: string;
    source?: string; driveDataRef?: { driveFileId?: string };
    attachmentDataRef?: { resourceName?: string } }> };
type ChatEvent = GoogleChatCommandEvent & { user?: ChatMessage["sender"]; space?: GoogleChatSpace;
  message?: ChatMessage; thread?: { name?: string }; action?: GoogleChatCardClickEvent["action"];
  common?: GoogleChatCardClickEvent["common"] };

function resourceId(name: string, kind: string): string {
  const parts = name.split("/");
  const index = parts.indexOf(kind);
  if (index < 0 || !parts[index + 1]) throw new Error(`Google Chat ${kind} resource missing: ${name}`);
  return parts[index + 1]!;
}

function names(channel: ChannelRef): { space: string; thread?: string } {
  const [spaceId, threadId] = channel.id.split(".");
  return { space: `spaces/${spaceId}`, ...(threadId ? { thread: `spaces/${spaceId}/threads/${threadId}` } : {}) };
}

function channelForThread(thread: string): ChannelRef {
  const spaceId = resourceId(thread, "spaces"), threadId = resourceId(thread, "threads");
  return { platform: GOOGLE_CHAT_PLATFORM, id: `${spaceId}.${threadId}`, parentId: spaceId };
}

function inboundId(name: string): string {
  return `gchat_${createHash("sha256").update(name).digest("base64url")}`;
}

type CommandDeps = Pick<GoogleChatCommandDeps, "router" | "mutation" | "runtimeTransition" | "cancelChannel" | "configPlan" | "modelCatalog" | "submitUserMessage" | "messagesWhileBusy" | "setMessagesWhileBusy"> & {
  store: Pick<SessionStore, "getByChannel" | "admitInbound" | "getInbound" | "claimInbound" | "completeInboundCommand" | "rebindChannel" | "saveInboundCommandProgress" | "recoverInboundSpaceMaintenance" | "googleChatSpaces">
    & Partial<Pick<SessionStore, "get">>;
  mutation: GoogleChatCommandDeps["mutation"] & Pick<ConfigMutationService, "restoreThreadPresetEntry">;
  deliveryForChannel?: (channel: ChannelRef, inboundMessageId?: string) => DeliveryChannelContext;
  scheduleList?: GoogleChatScheduleListOptions;
  maintainSpace?: Orchestrator["maintainSpace"];
};

type ResetSelection = NonNullable<InboundCommandResult["resetConfirmation"]>;
type ResetConfirmation = ResetSelection & { card: MessageRef };
type SpaceCommandOptions = { onAdmitted?: () => void; confirmation?: ResetConfirmation; recovering?: boolean };

function resetCard(text: string, requestId?: string): GoogleChatCardsMessage {
  return renderGoogleChatPanel({ color: 0xfaa61a, title: requestId ? "Reset conversation?" : "Reset conversation",
    description: text, fields: [], actions: requestId
      ? [[{ label: "Confirm reset", customId: resetConfirmPrefix + requestId, style: "danger" }]] : [] }, "reset-conversation");
}

export class GoogleChatAdapter implements ChatAdapter {
  readonly platform = GOOGLE_CHAT_PLATFORM;
  // Unacked events redeliver via Pub/Sub; admitted work resumes from the ledger.
  readonly catchUpMessagesAfter = undefined;
  private handler?: (message: IncomingMessage) => void | Promise<void>;
  private readonly writes: SpaceWriteQueue;
  private readonly transport: PubSubPullTransport;
  private choiceHandler?: (event: ChoiceInteraction) => void | Promise<void>;
  private componentHandler?: (event: ComponentEvent) => void | Promise<void>;
  private choiceAcknowledgement: ComponentAcknowledgement = "update";
  private componentAcknowledgement: ComponentAcknowledgement = "update";
  private commandDeps?: CommandDeps;
  private spaceMaintenanceRecovery?: Promise<void>;
  private readonly resumedCommands = new Set<Promise<void>>();
  private scheduleList?: GoogleChatScheduleList;
  private sessionSpaces?: GoogleChatSessionSpaces;
  private readonly spaces = new Map<string, GoogleChatSpace>();
  private botUserId?: string;
  private spaceLifecycle?: (event: GoogleChatSpaceLifecycle) => void | Promise<void>;

  constructor(private readonly opts: { api: GoogleApi; subscription: string; allowedUserIds: ReadonlySet<string>;
    allowedSpaceIds?: ReadonlySet<string>; defaultCwd: string; defaultLocation?: string; logger: Logger;
    spaceEvents?: Pick<GoogleChatSpaceEvents, "start" | "stop" | "handle" | "space" | "appUser" | "recordAppUser"> & Partial<Pick<GoogleChatSpaceEvents, "register">>;
    writeIntervalMs?: number; driveUploader?: Pick<GoogleDriveUploader, "uploadForSpace"> & Partial<Pick<GoogleDriveUploader, "download">>;
    mediaUser?: string; nativeImages?: boolean;
    historyReader?: Pick<GoogleChatHistoryReader, "readRawPage" | "getMessage"> & Partial<Pick<GoogleChatHistoryReader, "normalizeMessage">> }) {
    this.writes = new SpaceWriteQueue({ logger: opts.logger, intervalMs: opts.writeIntervalMs });
    this.transport = new PubSubPullTransport({ ...opts,
      receive: (event, signal, id, source, onAdmitted) => this.receiveEvent(event, signal, id, source, onAdmitted),
      receiveWorkspaceMessage: (message, signal, onAdmitted) => this.receiveWorkspaceMessage(message, signal, onAdmitted) });
    if (opts.spaceEvents) this.onSpaceLifecycle(event => opts.spaceEvents!.handle(event));
  }

  async start(): Promise<void> {
    await this.transport.start();
    void this.opts.spaceEvents?.start().catch(err => {
      this.opts.logger.error({ err }, "Google Chat Workspace reconciliation failed");
    });
  }
  async stop(): Promise<void> {
    await Promise.all([this.opts.spaceEvents?.stop(), this.transport.stop()]);
    await this.spaceMaintenanceRecovery;
    await Promise.allSettled(this.resumedCommands);
    await this.writes.flush();
  }
  onMessage(handler: (message: IncomingMessage) => void | Promise<void>): void { this.handler = handler; }
  onChoiceInteraction(handler: (event: ChoiceInteraction) => void | Promise<void>, acknowledgement: ComponentAcknowledgement): void {
    this.choiceHandler = handler; this.choiceAcknowledgement = acknowledgement;
  }
  onComponent(handler: (event: ComponentEvent) => void | Promise<void>, acknowledgement: ComponentAcknowledgement): void {
    this.componentHandler = handler; this.componentAcknowledgement = acknowledgement;
  }
  setCommandDeps(deps: CommandDeps): void {
    this.commandDeps = deps;
    this.scheduleList = deps.scheduleList ? new GoogleChatScheduleList(deps.scheduleList) : undefined;
  }

  /** Reserve recovered maintenance before later inbound turns are requeued. */
  recoverSpaceMaintenance(): Promise<void> {
    return this.spaceMaintenanceRecovery ??= this.resumeSpaceMaintenance();
  }

  private async resumeSpaceMaintenance(): Promise<void> {
    for (const row of this.commandDeps!.store.recoverInboundSpaceMaintenance()) {
      const saved = row.commandResult!.spaceMaintenance!;
      const command: GoogleChatCommand = { command: saved.action, space: `spaces/${row.channelRef}`, thread: null,
        args: "", user: { id: `users/${row.authorId}`, name: row.authorName ?? row.authorId } };
      await new Promise<void>(admitted => {
        if (row.state === "completed") admitted();
        const work = this.receiveCommand(command, row.messageId, saved.replyChannel, {
          onAdmitted: admitted, confirmation: saved.confirmation, recovering: true,
        }).then(admitted, error => {
          admitted();
          if (!(error instanceof DispatchSuspendedError && error.suspension === "shutdown")) {
            this.opts.logger.warn({ messageId: row.messageId, status: googleErrorStatus(error) }, "Google Chat maintenance reply could not be delivered");
          }
        }).finally(() => { this.resumedCommands.delete(work); });
        this.resumedCommands.add(work);
      });
    }
  }
  installSessionSpaces(options: Pick<ConstructorParameters<typeof GoogleChatSessionSpaces>[0], "config" | "customer" | "prepare" | "bind">): void {
    this.sessionSpaces = new GoogleChatSessionSpaces({ ...options, api: this.opts.api, store: this.commandDeps!.store,
      writes: this.writes, logger: this.opts.logger, spaceEvents: { register: async space => {
        if (!this.opts.spaceEvents?.register) throw new Error("GOOGLE_CHAT_TOPIC is not configured for session Space subscriptions");
        await this.opts.spaceEvents.register(space);
      } } });
  }
  onSpaceLifecycle(handler: (event: GoogleChatSpaceLifecycle) => void | Promise<void>): void {
    this.spaceLifecycle = handler;
  }

  private isAllowedSpace(space: GoogleChatSpace): boolean {
    if (space.name && this.sessionRoot(space.name)) return true;
    const ids = this.opts.allowedSpaceIds;
    return !isSharedSpace(space) || !ids?.size || Boolean(space.name &&
      (ids.has(space.name) || ids.has(resourceId(space.name, "spaces"))));
  }

  private channelFor(space: string, thread?: string | null): ChannelRef {
    const home = this.sessionRoot(space);
    if (home) return { platform: this.platform, id: home.channelRef };
    return thread && this.space(space)?.spaceThreadingState !== "UNTHREADED_MESSAGES"
      ? channelForThread(thread) : { platform: this.platform, id: resourceId(space, "spaces") };
  }

  private sessionRoot(space: string) {
    if (this.space(space)?.spaceType === "DIRECT_MESSAGE") return undefined;
    const id = resourceId(space, "spaces");
    const record = this.commandDeps?.store.getByChannel(this.platform, id);
    return record?.channelRef === id ? record : undefined;
  }

  private space(name: string): GoogleChatSpace | undefined {
    return this.spaces.get(name) ?? this.opts.spaceEvents?.space(name);
  }

  isAllowedUser(platform: string, userId: string): boolean {
    return platform === this.platform && this.opts.allowedUserIds.has(userId.startsWith("users/") ? userId : `users/${userId}`);
  }

  async receiveWorkspaceMessage(parsed: ParsedWorkspaceChatMessage, signal?: AbortSignal, onAdmitted?: () => void): Promise<void> {
    if (!this.isAllowedSpace({ name: parsed.space, spaceType: "SPACE" })) return;
    let message = parsed.resource;
    if (this.commandDeps?.store.googleChatSpaces.isOwnMessage(message)) return;
    if (message.sender?.type === "BOT" || (message.sender?.name && !this.isAllowedUser(this.platform, message.sender.name))) return;
    if (parsed.kind === "message-reference") {
      try {
        message = await this.opts.api.request("messages", { method: "GET", url: `${root}/${parsed.resourceName}`, signal });
        if (!message.sender?.name || (message.text === undefined && !message.attachment?.length)) {
          throw new Error(`Google Chat message ${parsed.resourceName} still lacks sender or content after hydration`);
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        this.opts.logger.warn({ err, message: parsed.resourceName, missingFields: parsed.missingFields },
          "Google Chat Workspace message hydration failed; skipping reference");
        return;
      }
    }
    await this.receiveEvent({ type: "MESSAGE", space: { ...this.space(parsed.space), ...message.space, name: parsed.space },
      user: message.sender, message, cloudEvent: parsed.cloudEvent }, signal, undefined, "workspace", onAdmitted);
  }

  async receiveEvent(raw: unknown, signal?: AbortSignal, interactionId?: string, source: "direct" | "workspace" = "direct",
    onAdmitted?: () => void): Promise<void> {
    const event = raw as ChatEvent;
    const message = event.message;
    this.opts.logger.info({ type: event.type, space: event.space?.name, message: message?.name,
      thread: message?.thread?.name, threadReply: message?.threadReply,
      spaceThreadingState: event.space?.spaceThreadingState }, "Google Chat event");
    if (message && this.commandDeps?.store.googleChatSpaces.isOwnMessage(message)) return;
    const space = { ...this.space(event.space?.name ?? ""), ...event.space };
    if (event.type === "REMOVED_FROM_SPACE") {
      if (!space.name) throw new Error("Google Chat REMOVED_FROM_SPACE has no space name");
      this.spaces.delete(space.name);
      await this.spaceLifecycle?.({ ...event, type: "REMOVED_FROM_SPACE", space: { ...space, name: space.name } });
      return;
    }
    if (!this.isAllowedSpace(space)) return;
    if (space.name) this.spaces.set(space.name, space);
    if (event.type === "ADDED_TO_SPACE") {
      if (!space.name) throw new Error("Google Chat ADDED_TO_SPACE has no space name");
      if (isSharedSpace(space)) await this.spaceLifecycle?.({ ...event, type: "ADDED_TO_SPACE", space: { ...space, name: space.name } });
      return;
    }
    const user = event.user ?? message?.sender;
    if (user?.type === "BOT" || !user?.name || !this.isAllowedUser(this.platform, user.name)) return;
    if (event.type === "CARD_CLICKED") {
      await this.receiveCardClick(event, interactionId, onAdmitted);
      return;
    }
    const appUser = this.opts.spaceEvents?.appUser(space.name ?? "") ?? this.botUserId;
    const invokedApp = message?.annotations?.find(annotation => annotation.type === "SLASH_COMMAND")?.slashCommand?.bot?.name;
    if (source === "workspace" && invokedApp && invokedApp !== appUser) return;
    const commandEvent = source === "workspace" && message ? { ...event, message: { ...message,
      argumentText: message.argumentText ?? stripAppMentions(message.text ?? "", message.annotations, appUser) } } : event;
    const command = parseGoogleChatCommand(commandEvent);
    if (command) {
      const identity = event.type === "APP_COMMAND" ? interactionId : message?.name ?? interactionId;
      if (!identity) throw new Error("Google Chat command has no durable message identity");
      const replyChannel = space.spaceThreadingState === "UNTHREADED_MESSAGES"
        || (message && message.threadReply !== true
        && event.appCommandMetadata?.appCommandType !== "QUICK_COMMAND")
        ? { platform: this.platform, id: resourceId(command.space, "spaces") }
        : command.thread ? channelForThread(command.thread) : undefined;
      const commandAttachments: MessageAttachment[] = (message?.attachment ?? []).map(a => ({
        url: a.attachmentDataRef?.resourceName ?? "", filename: a.contentName ?? "attachment",
        contentType: a.contentType ?? null, size: 0, platform: this.platform,
        googleChat: { space: command.space, source: a.source ?? (a.driveDataRef ? "DRIVE_FILE" : "UPLOADED_CONTENT"),
          driveFileId: a.driveDataRef?.driveFileId, appAuth: true },
      }));
      await this.receiveCommand({ ...command, messageId: inboundId(`user-command:${identity}`),
        deliveryChannel: replyChannel, attachments: commandAttachments }, inboundId(identity), replyChannel, { onAdmitted });
      return;
    }
    if (event.type !== "MESSAGE") return;
    // Unsupported slash commands still belong to command handling, never a prompt.
    if (message?.slashCommand || message?.annotations?.some(annotation => annotation.type === "SLASH_COMMAND"
      && annotation.slashCommand?.type !== "ADD")) return;
    const thread = message?.thread?.name ?? event.thread?.name;
    const spaceName = space.name ?? thread?.split("/threads/")[0];
    if (!message?.name || !spaceName) throw new Error("Google Chat MESSAGE has no message or space name");
    let channel = this.channelFor(spaceName, thread);
    const home = this.sessionRoot(spaceName);
    const existing = this.commandDeps?.store.getByChannel(this.platform, channel.id);
    if (isSharedSpace(space)) {
      if (!home && source === "direct" && !hasAppMention(message.annotations)) return;
      if (!home && source === "workspace" && !mentionsChatApp(message.annotations, appUser) && !(existing?.channelRef === channel.id)) return;
    }
    if (!this.handler) throw new Error("Google Chat inbound handler not installed");
    const attachments: MessageAttachment[] = (message.attachment ?? []).map(a => ({
      url: a.attachmentDataRef?.resourceName ?? "", filename: a.contentName ?? "attachment",
      contentType: a.contentType ?? null, size: 0, platform: this.platform,
      googleChat: { space: spaceName, source: a.source ?? (a.driveDataRef ? "DRIVE_FILE" : a.attachmentDataRef ? "UPLOADED_CONTENT" : undefined),
        driveFileId: a.driveDataRef?.driveFileId,
        appAuth: !isSharedSpace(space) || mentionsChatApp(message.annotations, appUser)
          || (source === "direct" && appUser === undefined && hasAppMention(message.annotations)) },
    }));
    const text = isSharedSpace(space) ? stripAppMentions(message.text ?? "", message.annotations, appUser) : message.text ?? "";
    let deliveryChannel = home && message.threadReply === true && thread ? channelForThread(thread) : channel;
    let context: string | undefined;
    if (home && thread) {
      if (message.threadReply === true) context = await threadContext(spaceName, thread, {
        store: this.commandDeps?.store.googleChatSpaces, history: this.opts.historyReader, logger: this.opts.logger });
      else this.commandDeps?.store.googleChatSpaces.recordMessageRoot(spaceName, thread, messageRoot({
        ...message, name: message.name, createTime: message.createTime ?? new Date().toISOString(), sender: user }));
    }
    if (!home && !existing) {
      if (!this.sessionSpaces) throw new Error("Google Chat session Space launch handlers not installed");
      const launched = await this.sessionSpaces.create({ messageId: inboundId(`${message.name}#space-launch`),
        origin: channel, requester: { id: user.name, name: user.displayName ?? user.name }, args: "",
        name: text.trim() || attachments[0]?.filename || "seam" });
      channel = launched.channel; deliveryChannel = channel;
    }
    let acknowledge!: () => void;
    let refuse!: (error: unknown) => void;
    let admitted = false;
    const admission = new Promise<void>((resolve, reject) => { acknowledge = resolve; refuse = reject; });
    const abort = () => refuse(signal!.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const incoming: IncomingMessage = {
      messageId: inboundId(message.name),
      channel, ...((home || channel.parentId === undefined) ? { deliveryChannel } : {}),
      authorId: resourceId(user.name, "users"),
      authorName: user.displayName, authorIsBot: false,
      text: context ? `${context}\n\n${text}` : text, attachments, raw,
      cwd: this.opts.defaultCwd,
      onAdmitted: () => { admitted = true; acknowledge(); },
    };
    void Promise.resolve().then(() => {
      if (this.commandDeps) bindGoogleChatSession(incoming.channel, { ...this.commandDeps,
        cwd: this.opts.defaultCwd, location: this.opts.defaultLocation }, { id: incoming.authorId, name: incoming.authorName ?? null });
      return this.handler!(incoming);
    }).then(() => {
      if (!admitted) refuse(new Error("Google Chat handler finished without durable admission"));
    }, err => {
      if (!admitted) refuse(err);
      else this.opts.logger.error({ err, messageId: incoming.messageId }, "Google Chat admitted handler failed");
    });
    try { if (signal?.aborted) abort(); await admission; }
    finally { signal?.removeEventListener("abort", abort); }
  }

  private async receiveCommand(command: GoogleChatCommand, messageId: string, replyChannel?: ChannelRef,
    options?: SpaceCommandOptions): Promise<void> {
    if (!this.commandDeps) throw new Error("Google Chat command handlers not installed");
    const { store } = this.commandDeps;
    const maintenance = command.command === "reset" || command.command === "rebuild";
    const channel = this.channelFor(command.space, maintenance ? null : command.thread);
    if (command.command === "new") {
      if (!this.sessionSpaces) throw new Error("Google Chat session Space launch handlers not installed");
      const prior = store.getInbound(messageId);
      if (!prior) {
        try { parseGoogleChatNewArgs(command.args); }
        catch (err) {
          const receipt = { error: err instanceof Error ? err.message : String(err), replies: [
            { channel: replyChannel ?? channel, text: err instanceof Error ? err.message : String(err), index: 0 }] };
          store.admitInbound({ messageId, platform: this.platform, channelRef: channel.id, parentRef: channel.parentId,
            sessionRecordId: `${this.platform}:${channel.id}`, authorId: resourceId(command.user.id, "users"),
            authorName: command.user.name, text: `/new ${command.args}`, createdUtc: new Date().toISOString(), preemptive: false, commandResult: receipt });
          store.claimInbound(messageId, 0, new Date().toISOString());
          store.completeInboundCommand(messageId, receipt, new Date().toISOString());
        }
      }
      if (!store.getInbound(messageId)?.commandResult?.error) {
        try { await this.sessionSpaces.create({ messageId, origin: channel, requester: command.user,
          args: command.args, replyChannel: replyChannel ?? channel }); }
        catch (err) {
          await this.sendText(replyChannel ?? channel, `Space setup not finished: ${err instanceof Error ? err.message : String(err)}`,
            { nonce: `${messageId}-setup-error`, enforceNonce: true }, command.user.id).catch(noticeError => {
              this.opts.logger.error({ err: noticeError, setupError: err, messageId }, "Google Chat Space setup error notice failed");
            });
          throw err;
        }
      }
      return this.drainCommandReplies(command, messageId);
    }
    const spaceMaintenance: SpaceMaintenanceReceipt | undefined = !command.args &&
      (command.command === "rebuild" || (command.command === "reset" && options?.confirmation))
      ? { action: command.command, replyChannel: replyChannel ?? channel, confirmation: options?.confirmation }
      : undefined;
    store.admitInbound({ messageId, platform: this.platform, channelRef: channel.id, parentRef: channel.parentId,
      sessionRecordId: store.getByChannel(this.platform, channel.id)?.id ?? `${this.platform}:${channel.id}`,
      authorId: resourceId(command.user.id, "users"),
      authorName: command.user.name, text: maintenance ? `/${command.command}` : `/${command.command} ${command.args}`.trim(),
      createdUtc: new Date().toISOString(), preemptive: false, commandResult: { replies: [], spaceMaintenance } });
    const admitted = store.getInbound(messageId)!;
    let receipt = admitted.commandResult!;
    if (admitted.state !== "completed") {
      const idempotentUserCommand = command.command === "queue" || command.command === "interrupt";
      if (!store.claimInbound(messageId, 0, new Date().toISOString()) && !idempotentUserCommand) {
        this.opts.logger.warn({ messageId, command: command.command, state: admitted.state },
          "Google Chat command execution already claimed; duplicate will not repeat it");
        return;
      }
      const respond = async (channel: ChannelRef, text: string) => {
        receipt.replies.push({ channel: replyChannel ?? channel, text, index: receipt.replies.length });
      };
      try {
        if (command.command === "reset" || command.command === "rebuild") {
          let queued = false;
          const outcome = await this.runSpaceCommand(command.space, command.command, command.args, messageId, receipt.spaceMaintenance, {
            ...options, onAdmitted: () => { queued = true; options?.onAdmitted?.(); },
          });
          const progressCard = receipt.spaceMaintenance?.progressCard;
          if (progressCard && (!queued || (typeof outcome === "string" && outcome.startsWith("Couldn't rebuild.")))) {
            const success = outcome === rebuildDone;
            receipt.replies.push({ channel: progressCard.channel, messageId: progressCard.id, text: "", index: receipt.replies.length,
              cards: renderGoogleChatPanel({ title: success ? SIMPLE_SUCCESS_TITLE : SIMPLE_FAILURE_TITLE,
                description: success ? SIMPLE_SUCCESS_LINE : SIMPLE_FAILURE_LINE, color: success ? 0x57f287 : 0xed4245,
                fields: [] }, progressCard.id) });
          }
          if (typeof outcome !== "string") {
            receipt.resetConfirmation = outcome;
            receipt.replies.push({ channel: replyChannel ?? channel, text: "", index: 0,
              cards: resetCard("Seam will start fresh. Chat messages stay.", messageId) });
          } else if (options?.confirmation) {
            const { card } = options.confirmation;
            receipt.replies.push({ channel: card.channel, messageId: card.id, text: "", index: 0, cards: resetCard(outcome) });
          } else await respond(channel, outcome);
        } else if (command.command === "schedules") {
          if (!this.scheduleList) throw new Error("Google Chat schedule list handlers not installed");
          receipt.replies.push({ channel: { platform: this.platform, id: resourceId(command.space, "spaces") },
            text: "", index: 0, cards: this.scheduleList.render(command.space, command.user.id) });
        } else {
          const deps = this.configCommandDeps(respond);
          const result = await executeGoogleChatCommand({ ...command, command: command.command,
            user: { ...command.user, id: resourceId(command.user.id, "users") } }, deps);
          if (result.command === "picker") receipt.replies.push({ channel: replyChannel ?? result.channel, text: "", index: 0,
            cards: await renderGoogleChatConfigPicker({ ...command, command: result.requestedCommand }, deps) });
          if (result && result.command === "cancel") {
            const { outcome } = result;
            let text: string;
            const waiting = outcome.parked ? ` Also cancelled ${theWaiting(outcome.parked)}.` : "";
            if ("error" in outcome) text = `Couldn't confirm the reply stopped. ${firstErrorLine(outcome.error)}${waiting}`;
            else if (outcome.outcome === "idle") text = outcome.cancelled.cancelled ? `Reply stopped.${waiting}`
              : outcome.parked ? `Cancelled ${theWaiting(outcome.parked)}.`
              : outcome.queue.queued ? "No active reply. Waiting messages are still queued."
              : "No active reply.";
            else text = (outcome.outcome === "unacknowledged"
              ? "Couldn't confirm the reply stopped." : "Reply stopped.") + waiting;
            await respond(result.channel, text);
          }
        }
      } catch (err) {
        if (err instanceof DispatchSuspendedError && err.suspension === "shutdown") throw err;
        receipt = { replies: [], error: err instanceof Error ? err.message : String(err) };
        store.completeInboundCommand(messageId, receipt, new Date().toISOString());
        this.opts.logger.error({ err, messageId, command: command.command },
          "Google Chat command execution failed; admitted effect will not be replayed");
        throw err;
      }
      store.completeInboundCommand(messageId, {
        ...receipt, spaceMaintenance: store.getInbound(messageId)?.commandResult?.spaceMaintenance,
      }, new Date().toISOString());
    }
    await this.drainCommandReplies(command, messageId);
  }

  private async runSpaceCommand(space: string, action: "reset" | "rebuild", args: string,
    messageId: string, maintenance: SpaceMaintenanceReceipt | undefined,
    options?: SpaceCommandOptions): Promise<string | ResetSelection> {
    const id = resourceId(space, "spaces");
    const failure = (cause: string) => `Couldn't ${action}. ${cause}`;
    const done = action === "reset" ? resetDone : rebuildDone;
    try {
      if (maintenance?.phase === "applied") {
        return done;
      }
      const type = this.space(space)?.spaceType ?? (await this.getSpaceInfo(id))?.spaceType;
      if (type !== "SPACE") return `/${action} only works in Spaces.`;
      if (args) return `Use /${action} without extra text.`;
      const record = this.commandDeps!.store.getByChannel(this.platform, id);
      if (!record) return "Start a session with /new first.";
      const maintainSpace = this.commandDeps!.maintainSpace;
      if (!maintainSpace) return `/${action} is unavailable.`;
      const confirmation = maintenance?.confirmation ?? options?.confirmation;
      if (action === "reset" && !confirmation) return { recordId: record.id, acpSessionId: record.acpSessionId };
      const expected = maintenance?.phase === "reset-cleared" && record.acpSessionId === "" ? "" : confirmation?.acpSessionId;
      if (confirmation && (record.id !== confirmation.recordId || record.acpSessionId !== expected)) {
        return "The conversation changed. Run /reset again.";
      }
      const work = maintainSpace(record, action, true, {
        cardStyle: "simple", expectedAcpSessionId: expected, maintenanceCommandId: maintenance ? messageId : undefined,
        ...(options?.recovering ? { recovering: true } : {}),
      });
      // The maintenance owns its queue position; later messages can be admitted.
      options?.onAdmitted?.();
      const progress = confirmation && this.editPrivateCards(confirmation.card, resetCard("Resetting…"))
        .catch(error => this.opts.logger.warn({ status: googleErrorStatus(error) }, "Google Chat reset progress could not be shown"));
      const [outcome] = await Promise.all([work, progress]);
      if (outcome.status === "failed") {
        return this.commandDeps!.store.getInbound(messageId)?.commandResult?.spaceMaintenance?.phase === "applied"
          ? done : failure(outcome.error);
      }
      if (outcome.status === "queued") return action === "reset" ? "Reset queued." : "Rebuild queued.";
      return done;
    } catch (error) {
      if (error instanceof DispatchSuspendedError && error.suspension === "shutdown") throw error;
      return failure(firstErrorLine(error));
    }
  }

  private configCommandDeps(respond: GoogleChatCommandDeps["respond"]): GoogleChatCommandDeps {
    return { ...this.commandDeps!, channelFor: (space, thread) => this.channelFor(space, thread),
      cwd: this.opts.defaultCwd, location: this.opts.defaultLocation, respond };
  }

  private async drainCommandReplies(command: GoogleChatCommand, messageId: string): Promise<void> {
    const { store } = this.commandDeps!;
    const receipt = store.getInbound(messageId)!.commandResult!;
    for (const reply of [...receipt.replies]) {
      try {
        if (reply.cards) {
          if (reply.messageId) await this.editPrivateCards({ channel: reply.channel, id: reply.messageId }, reply.cards);
          else await this.sendPrivateCards(reply.channel, reply.cards, command.user.id,
            { nonce: `${messageId}-reply-${reply.index}`, enforceNonce: true });
        } else await this.sendText(reply.channel, reply.text, { nonce: `${messageId}-reply-${reply.index}`, enforceNonce: true }, command.user.id);
      } catch (err) {
        const status = googleErrorStatus(err);
        if (status === undefined || status < 400 || status === 408 || status === 429 || status >= 500) throw err;
        this.opts.logger.error({ err, messageId, command: command.command, channel: reply.channel.id },
          "Google Chat command reply rejected after execution; acknowledging event");
      }
      receipt.replies = receipt.replies.filter(pending => pending.index !== reply.index);
      store.completeInboundCommand(messageId, receipt, new Date().toISOString());
    }
  }

  async sendMessage(channel: ChannelRef, text: string, delivery?: DeliveryNonceOptions): Promise<MessageRef> {
    return this.sendText(channel, text, delivery);
  }

  /** Administrative notes address the historical channel, not its moved session. */
  async sendChannelNotice(channel: ChannelRef, text: string): Promise<MessageRef> {
    return this.postMessage(channel, { text: formatGoogleChatText(text), markupSyntax: GOOGLE_CHAT_TEXT_MARKUP_SYNTAX },
      undefined, undefined, undefined, false);
  }

  private deliveryRoute(channel: ChannelRef, delivery?: DeliveryNonceOptions): DeliveryChannelContext {
    if (delivery?.followBinding === false) return { channel };
    return this.commandDeps?.deliveryForChannel?.(channel, delivery?.inboundMessageId) ?? { channel };
  }

  private async sendText(channel: ChannelRef, text: string, delivery?: DeliveryNonceOptions, privateUser?: string,
    fileRoute?: DeliveryChannelContext): Promise<MessageRef> {
    const target = fileRoute?.channel ?? (privateUser ? channel : this.deliveryRoute(channel, delivery).channel);
    const { thread } = names(target);
    const extra = { ...(thread ? { thread: { name: thread } } : {}),
      ...(privateUser ? { privateMessageViewer: { name: privateUser } } : {}) };
    const reservedBytes = Buffer.byteLength(JSON.stringify(extra), "utf8") - 1 + Buffer.byteLength(continuationNote, "utf8") + 2;
    const parts = splitGoogleChatText(formatGoogleChatText(text), { reservedBytes });
    let ref: MessageRef | undefined;
    for (const [part, value] of (parts.length ? parts : [""]).entries()) {
      ref = await this.postMessage(channel, { text: value, markupSyntax: GOOGLE_CHAT_TEXT_MARKUP_SYNTAX,
        ...(privateUser ? { privateMessageViewer: { name: privateUser } } : {}) }, delivery
        ? { ...delivery, nonce: part ? `${delivery.nonce}-${part}` : delivery.nonce } : undefined,
        undefined, undefined, fileRoute);
      if (fileRoute) fileRoute = { ...fileRoute, channel: ref.channel };
    }
    return ref!;
  }

  private async postMessage(channel: ChannelRef, body: Record<string, unknown>, delivery?: DeliveryNonceOptions, contextText?: string,
    mediaClientId?: string, routing?: DeliveryChannelContext | false): Promise<MessageRef> {
    const route = routing === false || body.privateMessageViewer ? undefined : routing ?? this.deliveryRoute(channel, delivery);
    channel = route?.channel ?? channel;
    const { space } = names(channel);
    const home = this.sessionRoot(space);
    const store = this.commandDeps?.store;
    const bound = routing !== false ? store?.getByChannel(this.platform, channel.id) ?? store?.get?.(makeSessionId(this.platform, channel.id)) : undefined;
    const requestId = randomUUID();
    const clientId = mediaClientId ?? (delivery ? googleChatClientMessageId(delivery.nonce) : undefined);
    if (mediaClientId) store!.googleChatSpaces.recordOwnMessage(`${space}/messages/${mediaClientId}`);
    let continued = false, deduplicated = false, continuationThread = false, thread: string | undefined;
    let content = body;
    const message = await this.writes.enqueue(space, async nextWrite => {
      const current = bound ? store!.get?.(bound.id) ?? bound : undefined;
      const currentTarget = current && !home ? names({ ...channel, id: current.channelRef }) : undefined;
      thread = continued ? undefined : (currentTarget?.space === space ? currentTarget : names(channel)).thread;
      const create = async () => {
        try {
          return await this.opts.api.request<ChatMessage>(mediaClientId ? "media" : "chat", { method: "POST", url: `${root}/${space}/messages`,
            params: { requestId, ...(thread ? { messageReplyOption: "REPLY_MESSAGE_OR_FAIL" } : {}),
              ...(clientId ? { messageId: clientId } : {}) },
            data: { ...content, ...(thread ? { thread: { name: thread } } : {}) } });
        } catch (err) {
          if (!clientId || (googleErrorStatus(err) !== 409 && !isGoogleChatCreateCollision(err, requestId))) throw err;
          deduplicated = true;
          return this.opts.api.request<ChatMessage>(mediaClientId ? "messages" : "chat", { method: "GET", url: `${root}/${space}/messages/${clientId}` });
        }
      };
      let result: ChatMessage;
      try { result = await create(); }
      catch (err) {
        if (!thread || !isGoogleChatThreadReplyLimit(err)) throw err;
        this.opts.logger.warn({ err, space, thread }, "Google Chat thread reply limit reached; continuing conversation");
        continued = true;
        thread = undefined;
        content = { ...body, text: [continuationNote, body.text].filter(Boolean).join("\n\n") };
        // Keep the continuation in this lane, but spend a separate write-budget slot.
        await nextWrite();
        result = await create();
      }
      if (!result.name) throw new Error("Google Chat create returned no message name");
      if (mediaClientId) store!.googleChatSpaces.recordOwnMessage(result.name);
      if (result.thread?.name && (continued || (deduplicated && result.thread.name !== thread))) {
        continuationThread = true;
        const destination = channelForThread(result.thread.name);
        if (current && !home) {
          const preset = this.commandDeps!.mutation.readThreadPresetEntry(threadPresetKey(this.platform, current.channelRef));
          if (preset !== undefined) {
            const copied = this.commandDeps!.mutation.restoreThreadPresetEntry(threadPresetKey(this.platform, destination.id), preset);
            if (!copied.ok) throw new Error(copied.error);
          }
          store!.rebindChannel(current.id, destination.id, destination.parentId ?? null);
          this.opts.logger.info({ session: current.id, acpSessionId: current.acpSessionId,
            from: current.channelRef, to: destination.id }, "Google Chat session rebound to continuation thread");
        }
        if (home) route?.continued?.({ platform: this.platform, id: home.channelRef });
        thread = result.thread.name;
      }
      return result;
    });
    if (!message.name) throw new Error("Google Chat create returned no message name");
    // The sender of our own app-auth write is the canonical app user, without a membership lookup.
    if (!mediaClientId && message.sender?.name) {
      this.botUserId = message.sender.name;
      this.opts.spaceEvents?.recordAppUser(space, message.sender.name);
    }
    if (thread && message.thread?.name !== thread) this.opts.logger.warn({ expected: thread, actual: message.thread?.name,
      message: message.name }, "Google Chat reply fell back to a different thread");
    this.opts.logger.info({ message: message.name, thread: message.thread?.name, expectedThread: thread }, "Google Chat message sent");
    if (home && message.thread?.name && (!names(channel).thread || continuationThread)) {
      this.commandDeps?.store.googleChatSpaces.recordMessageRoot(space, message.thread.name, messageRoot({
        ...message, name: message.name, createTime: message.createTime ?? new Date().toISOString(),
        text: message.text ?? (typeof content.text === "string" ? content.text : contextText ?? "") }, true));
    }
    return { channel: message.thread?.name ? channelForThread(message.thread.name) : channel, id: message.name,
      jumpLinkUnavailableReason: "Google Chat message permalink is not supplied by the API" };
  }

  async editMessage(message: MessageRef, text: string): Promise<void> {
    const { thread } = names(message.channel);
    const reservedBytes = thread ? Buffer.byteLength(JSON.stringify({ thread: { name: thread } }), "utf8") - 1 : 0;
    const parts = splitGoogleChatText(formatGoogleChatText(text), { reservedBytes });
    await this.patchMessage(message, { text: parts[0] ?? "", markupSyntax: GOOGLE_CHAT_TEXT_MARKUP_SYNTAX }, "text");
    for (const part of parts.slice(1)) await this.postMessage(message.channel,
      { text: part, markupSyntax: GOOGLE_CHAT_TEXT_MARKUP_SYNTAX });
  }

  private async patchMessage(message: MessageRef, body: Record<string, unknown>, updateMask: string, contextText?: string): Promise<void> {
    const { space, thread } = names(message.channel);
    await this.writes.enqueue(space, async () => {
      await this.opts.api.request("chat", { method: "PATCH", url: `${root}/${message.id}`,
        params: { updateMask }, data: body });
    }, message.id);
    const saved = thread && this.commandDeps?.store.googleChatSpaces.messageRoot(space, thread);
    if (saved && saved.name === message.id) this.commandDeps!.store.googleChatSpaces.recordMessageRoot(space, thread!, {
      ...saved, text: (typeof body.text === "string" ? body.text : contextText ?? saved.text).slice(0, 200) });
  }

  async sendPanel(channel: ChannelRef, panel: StructuredPanel, delivery?: DeliveryNonceOptions): Promise<MessageRef> {
    return this.postCards(channel, renderGoogleChatPanel(panel, randomUUID()), serializePanelText(panel), delivery);
  }
  sendPrivateCards(channel: ChannelRef, cards: GoogleChatCardsMessage, viewer: string, delivery?: DeliveryNonceOptions): Promise<MessageRef> {
    return this.postMessage(channel, { ...cards, privateMessageViewer: { name: viewer } }, delivery,
      undefined, undefined, false);
  }
  editPrivateCards(message: MessageRef, cards: GoogleChatCardsMessage): Promise<void> {
    return this.patchCards(message, cards, "");
  }
  async editPanel(message: MessageRef, panel: StructuredPanel): Promise<void> {
    await this.patchCards(message, renderGoogleChatPanel(panel, message.id), serializePanelText(panel));
  }
  async sendLayout(channel: ChannelRef, layout: StructuredLayout): Promise<MessageRef> {
    return this.postCards(channel, renderGoogleChatLayout(layout, randomUUID()), layout.blocks.filter(b => b.kind === "text").map(b => b.content).join("\n"));
  }
  async editLayout(message: MessageRef, layout: StructuredLayout): Promise<void> {
    await this.patchCards(message, renderGoogleChatLayout(layout, message.id), layout.blocks.filter(b => b.kind === "text").map(b => b.content).join("\n"));
  }
  async sendChoiceCard(channel: ChannelRef, card: ChoiceCardPost): Promise<MessageRef> {
    return this.postCards(channel, renderGoogleChatChoiceCard(card), serializePanelText(card.panel));
  }
  async editChoiceCard(message: MessageRef, card: ChoiceCardPost): Promise<void> {
    await this.patchCards(message, renderGoogleChatChoiceCard(card), serializePanelText(card.panel));
  }
  async sendElicitationCard(channel: ChannelRef, card: ElicitationCardPost): Promise<MessageRef> {
    return this.postCards(channel, renderGoogleChatElicitationCard(card, randomUUID()), serializePanelText(card.panel));
  }
  async editElicitationCard(message: MessageRef, card: ElicitationCardPost): Promise<void> {
    await this.patchCards(message, renderGoogleChatElicitationCard(card, message.id), serializePanelText(card.panel));
  }
  private postCards(channel: ChannelRef, card: GoogleChatCardsMessage, text: string, delivery?: DeliveryNonceOptions): Promise<MessageRef> {
    return this.postMessage(channel, { ...card }, delivery, text);
  }
  private patchCards(message: MessageRef, card: GoogleChatCardsMessage, text: string): Promise<void> {
    return this.patchMessage(message, { ...card }, "cardsV2", text);
  }

  async deleteMessage(message: MessageRef): Promise<void> {
    await this.writes.enqueue(names(message.channel).space, async () => {
      await this.opts.api.request("chat", { method: "DELETE", url: `${root}/${message.id}` });
    });
  }

  readonly createThread = undefined;

  async sendFile(channel: ChannelRef, file: ChatMediaFile,
    delivery?: DeliveryNonceOptions): Promise<MessageRef> {
    const route = this.deliveryRoute(channel, delivery);
    const { space } = names(route.channel);
    const mimeType = imageMimeType(file);
    if ((file.speech || !this.opts.driveUploader) && this.opts.nativeImages && this.opts.mediaUser) {
      try {
        if (await this.mediaUserJoined(route.channel, this.opts.mediaUser)) {
          return await this.postFileAttachment(file, mimeType ?? file.mimeType, route, delivery, "media");
        }
      } catch (err) {
        this.opts.logger.error({ err, channel, filename: file.filename }, "Google Chat native attachment delivery failed");
        throw err;
      }
    }
    if (this.opts.driveUploader) {
      const link = await this.opts.driveUploader.uploadForSpace(mimeType ? { ...file, mimeType } : file, space,
        () => chatFileReaders(this.opts.api, space), ...(delivery?.driveFile ? [delivery.driveFile] : []));
      const text = [file.caption, `[${file.filename}](${link})`].filter(Boolean).join("\n\n");
      if (mimeType && !file.speech && this.opts.nativeImages && this.opts.mediaUser) {
        try {
          if (await this.mediaUserJoined(route.channel, this.opts.mediaUser)) {
            delivery ??= { nonce: randomUUID(), enforceNonce: true };
            return await this.postFileAttachment(file, mimeType, route, delivery, "media", text);
          }
        } catch (err) {
          this.opts.logger.error({ err, channel, filename: file.filename }, "Google Chat native image failed; posting the Drive link");
        }
      }
      return this.sendText(route.channel, text, delivery, undefined, route);
    }
    return this.postFileAttachment(file, mimeType ?? file.mimeType, route, delivery, "chat");
  }

  private async mediaUserJoined(channel: ChannelRef, user: string): Promise<boolean> {
    const { space, spaceType } = await this.historyTarget(channel);
    if (spaceType === "DIRECT_MESSAGE") return false;
    try {
      const member = await this.opts.api.request<{ state?: string }>("memberships", { method: "GET",
        url: `${root}/${space}/members/${encodeURIComponent(user.replace(/^users\//, ""))}` });
      return member.state === "JOINED";
    } catch (error) {
      if (googleErrorStatus(error) === 404) return false;
      throw error;
    }
  }

  private async postFileAttachment(file: ChatMediaFile,
    mimeType: string, route: DeliveryChannelContext, delivery: DeliveryNonceOptions | undefined, scope: "media" | "chat",
    driveText?: string): Promise<MessageRef> {
    if (scope === "media" && !this.commandDeps) throw new Error("Google Chat user-authored attachments require durable session storage");
    const { space } = names(route.channel);
    const attachment = await this.writes.enqueue(space, () => uploadChatFile(this.opts.api, space, file, mimeType, scope));
    // The Drive link fallback uses the same client ID.
    const mediaId = scope === "media"
      ? googleChatClientMessageId(delivery?.nonce ?? randomUUID(), driveText === undefined ? "client-seam-" : undefined)
      : undefined;
    const text = driveText === undefined ? { text: file.caption ?? (file.speech ? "" : file.filename) }
      : { text: formatGoogleChatText(driveText), markupSyntax: GOOGLE_CHAT_TEXT_MARKUP_SYNTAX };
    return this.postMessage(route.channel, { ...text, attachment: [attachment] }, delivery, undefined, mediaId, route);
  }

  private async receiveCardClick(event: ChatEvent, interactionId?: string, onAdmitted?: () => void): Promise<void> {
    const thread = event.message?.thread?.name ?? event.thread?.name;
    const space = event.space?.name ?? thread?.split("/threads/")[0];
    if (!space) throw new Error("Google Chat CARD_CLICKED has no space name");
    if (!interactionId) throw new Error("Google Chat CARD_CLICKED has no Pub/Sub delivery id");
    const action = event.action?.actionMethodName ?? event.common?.invokedFunction;
    if (action === GOOGLE_CHAT_SCHEDULE_ACTION || action === GOOGLE_CHAT_CONFIG_ACTION) {
      await this.receiveCommandCardClick(event, space, interactionId, action);
      return;
    }
    const parsed = parseGoogleChatCardClick({ ...event, type: "CARD_CLICKED" },
      { channel: this.channelFor(space, thread), interactionId });
    if (!parsed) return;
    const data = { ...parsed.interaction, userId: resourceId(parsed.interaction.userId, "users") };
    const acknowledgement = parsed.type === "choice" ? this.choiceAcknowledgement : this.componentAcknowledgement;
    const mode = typeof acknowledgement === "function" ? acknowledgement(data) : acknowledgement;
    const privateUser = event.user!.name!;
    let reply: MessageRef | undefined;
    const replyChannel = thread ? channelForThread(thread) : data.channel;
    if (parsed.type === "component" && data.customId.startsWith(resetConfirmPrefix)) {
      const requestId = data.customId.slice(resetConfirmPrefix.length);
      const request = this.commandDeps?.store.getInbound(requestId);
      const selection = request?.commandResult?.resetConfirmation;
      if (!selection || request?.state !== "completed" || request.platform !== this.platform ||
        request.channelRef !== resourceId(space, "spaces") || request.authorId !== data.userId) return;
      await this.receiveCommand({ command: "reset", space, thread: null, args: "", user: { id: privateUser, name: data.userName } },
        inboundId(`reset-confirm:${requestId}`), replyChannel, {
          onAdmitted, confirmation: { ...selection, card: { channel: replyChannel, id: data.messageId } },
        });
      return;
    }
    const replyEphemeral = async (text: string) => { reply = await this.sendText(replyChannel, text, undefined, privateUser); };
    const showModal = async () => { throw new Error("Google Chat Pub/Sub does not support dialogs; use inline card inputs"); };
    this.opts.logger.debug({ interactionId, customId: data.customId, mode }, "Google Chat card interaction");
    // Pub/Sub ACK follows the durable handler; card refreshes use whole-message PATCH.
    if (parsed.type === "choice") {
      if (!this.choiceHandler) throw new Error("Google Chat choice handler not installed");
      await this.choiceHandler({ ...data, replyEphemeral, followUpEphemeral: replyEphemeral, showModal });
    } else {
      if (!this.componentHandler) throw new Error("Google Chat component handler not installed");
      await this.componentHandler({ ...data, interactionId, replyEphemeral, followUpEphemeral: replyEphemeral,
        editReplyEphemeral: async text => { if (reply) await this.editMessage(reply, text); else await replyEphemeral(text); },
        replyPrivateForm: form => this.sendPrivateCards(replyChannel, renderGoogleChatPrivateForm(form, randomUUID()), privateUser),
        replyEphemeralView: async () => { throw new Error("Google Chat cannot render a Discord ephemeral view"); },
        updateEphemeralView: async () => { throw new Error("Google Chat cannot render a Discord ephemeral view"); },
        followUpEphemeralFile: async file => { await replyEphemeral(`${file.filename}\n\n${file.data.toString("utf8")}`); },
        showModal });
    }
  }

  private async receiveCommandCardClick(event: ChatEvent, space: string, interactionId: string,
    action: typeof GOOGLE_CHAT_SCHEDULE_ACTION | typeof GOOGLE_CHAT_CONFIG_ACTION): Promise<void> {
    if (!this.commandDeps) throw new Error("Google Chat command handlers not installed");
    const { store } = this.commandDeps, viewer = event.user!.name!;
    const config = action === GOOGLE_CHAT_CONFIG_ACTION;
    const messageId = inboundId(`${config ? "config" : "schedule"}-click:${interactionId}`);
    const parameters = { ...event.common?.parameters,
      ...Object.fromEntries(event.action?.parameters?.map(({ key, value }) => [key, value]) ?? []) };
    const channel = config ? this.channelFor(space, parameters.thread || null)
      : { platform: this.platform, id: resourceId(space, "spaces") };
    store.admitInbound({ messageId, platform: this.platform, channelRef: channel.id,
      sessionRecordId: store.getByChannel(this.platform, channel.id)?.id ?? `${this.platform}:${channel.id}`,
      authorId: resourceId(viewer, "users"), authorName: event.user?.displayName, text: config ? "config picker action" : "schedule list action",
      createdUtc: new Date().toISOString(), preemptive: false, commandResult: { replies: [] } });
    const admitted = store.getInbound(messageId)!;
    if (admitted.state !== "completed") {
      if (!store.claimInbound(messageId, 0, new Date().toISOString())) return;
      const receipt: InboundCommandResult = { replies: [] };
      try {
        let cards: GoogleChatCardsMessage;
        if (config) {
          const kind = parameters.command;
          if (kind !== "agent" && kind !== "model" && kind !== "effort" && kind !== "repo" && kind !== "queue-mode") throw new Error(`Unknown config command: ${kind}`);
          const command: GoogleChatConfigPickerCommand = { command: kind, space, thread: parameters.thread || null,
            args: parameters.value ?? "", user: { id: resourceId(viewer, "users"), name: event.user?.displayName ?? viewer } };
          const notices: string[] = [];
          const deps = this.configCommandDeps(async (_channel, text) => { notices.push(text); });
          if (parameters.action === "select") {
            try { await executeGoogleChatCommand(command, deps); }
            catch (err) { notices.push(err instanceof Error ? err.message : String(err)); }
          } else if (parameters.action === "cancel") notices.push("Cancelled. Configuration unchanged.");
          else if (parameters.action !== "page") throw new Error(`Unknown config action: ${parameters.action}`);
          cards = await renderGoogleChatConfigPicker(command, deps, { page: Number(parameters.page),
            notice: notices.join("\n"), cancelled: parameters.action === "cancel" });
        } else {
          if (!this.scheduleList) throw new Error("Google Chat schedule list handlers not installed");
          cards = await this.scheduleList.click(space, viewer, parameters, event.common?.formInputs);
        }
        if (!event.message?.name) throw new Error("Google Chat command click has no message name");
        receipt.replies.push({ channel, text: "", index: 0, cards, messageId: event.message.name });
      } catch (err) {
        receipt.replies.push({ channel, text: err instanceof Error ? err.message : String(err), index: 0 });
      }
      store.completeInboundCommand(messageId, receipt, new Date().toISOString());
    }
    await this.drainCommandReplies({ command: "schedules", args: "", space, thread: null,
      user: { id: viewer, name: event.user?.displayName ?? viewer } }, messageId);
  }

  async downloadAttachment(attachment: MessageAttachment): Promise<Buffer> {
    const context = attachment.googleChat;
    if (context?.source === "DRIVE_FILE") {
      if (!this.opts.driveUploader?.download) throw new Error("Google Chat Drive attachment downloads require configured Drive access");
      return this.opts.driveUploader.download(context.driveFileId!);
    }
    let scope: "chat" | "media" = "chat";
    if (context?.source === "UPLOADED_CONTENT" && !context.appAuth && this.opts.mediaUser) {
      let membership: { state?: string } | undefined;
      try {
        membership = await this.opts.api.request("memberships", { method: "GET",
          url: `${root}/${context.space}/members/${encodeURIComponent(this.opts.mediaUser.replace(/^users\//, ""))}` });
      } catch (err) { if (googleErrorStatus(err) !== 404) throw err; }
      if (membership?.state === "JOINED") scope = "media";
    }
    const data = await this.opts.api.request<ArrayBuffer>(scope, { method: "GET",
      url: `${root}/media/${attachment.url}`, params: { alt: "media" }, responseType: "arraybuffer" });
    return Buffer.from(data);
  }

  private async historyTarget(channel: ChannelRef): Promise<GoogleChatHistoryTarget> {
    const { space, thread } = names(channel);
    let metadata = this.space(space);
    if (!metadata?.spaceType) {
      const fetched = await this.opts.api.request<GoogleChatSpace>("chat", { method: "GET", url: `${root}/${space}` });
      metadata = { ...metadata, ...fetched, name: space };
      this.spaces.set(space, metadata);
    }
    return { space, thread, spaceType: metadata.spaceType as GoogleChatHistoryTarget["spaceType"] };
  }

  async fetchMessagePage(threadId: string, request: MessagePageRequest): Promise<MessagePage> {
    if (!this.opts.historyReader) throw new Error("Google Chat history reader is not configured");
    const target = await this.historyTarget({ platform: this.platform, id: threadId });
    const result = await fetchSpaceMessagePage(this.opts.historyReader, target, request);
    if (result.status === "unsupported") throw new Error(result.cause);
    return { ...result.page, messages: result.page.messages.map(message =>
      message.authorName !== message.authorId ? message : { ...message,
        authorName: this.commandDeps?.store.getInbound(inboundId(message.messageId))?.authorName || message.authorName,
      }) };
  }

  async findMessageByNonce(channel: ChannelRef, nonce: string, sinceMs: number): Promise<DeliveryNonceLookup> {
    if (!this.opts.historyReader) return { status: "indeterminate",
      reason: "Google Chat nonce lookup is unsupported until history access is configured with admin-approved chat.app.messages.readonly" };
    const mediaId = googleChatClientMessageId(nonce, "client-seam-");
    const ownMedia = this.commandDeps?.store.googleChatSpaces.isOwnMessage({ name: `${names(channel).space}/messages/${mediaId}` });
    const result = await findSpaceMessageByNonce(this.opts.historyReader,
      await this.historyTarget(this.sessionRoot(names(channel).space) ? channel : await this.resolveChannel(channel)), nonce, sinceMs,
      ownMedia ? mediaId : undefined);
    if (result.status === "unsupported") return { status: "indeterminate", reason: result.cause };
    if (result.status === "absent") return result;
    const { message } = result;
    return { status: "found", message: { channel: message.threadName ? channelForThread(message.threadName) : channel,
      id: message.messageId, jumpLinkUnavailableReason: message.jumpLinkUnavailableReason } };
  }

  getBotUserId(channel?: ChannelRef): string | undefined {
    return (channel ? this.opts.spaceEvents?.appUser(names(channel).space) : undefined) ?? this.botUserId;
  }

  async resolveChannel(channel: ChannelRef): Promise<ChannelRef> {
    const home = this.sessionRoot(names(channel).space);
    if (home) return { platform: this.platform, id: home.channelRef };
    const store = this.commandDeps?.store;
    const record = store?.getByChannel(this.platform, channel.id) ?? store?.get?.(makeSessionId(this.platform, channel.id));
    const { thread } = names(record ? { ...channel, id: record.channelRef } : channel);
    return thread ? channelForThread(thread) : channel;
  }

  async getMessageLink(): Promise<{ jumpLinkUnavailableReason: string }> {
    return { jumpLinkUnavailableReason: "Google Chat message permalink is not supplied by the API" };
  }

  async getThreadName(channel: ChannelRef): Promise<string | undefined> {
    return (this.space(names(channel).space) ?? await this.getSpaceInfo(channel.id))?.displayName;
  }

  async getThreadLiveState(channel: ChannelRef): Promise<{ locked: boolean; archived: boolean } | undefined> {
    return await this.getSpaceInfo(channel.id) ? { locked: false, archived: false } : undefined;
  }

  async getSpaceInfo(id: string): Promise<GoogleChatSpace | undefined> {
    try {
      const name = names({ platform: this.platform, id }).space;
      const space = await this.opts.api.request<GoogleChatSpace>("chat", { method: "GET", url: `${root}/${name}` });
      this.spaces.set(name, { ...this.spaces.get(name), ...space, name });
      return this.spaces.get(name);
    } catch (err) {
      if (googleErrorStatus(err) === 404) return undefined;
      throw err;
    }
  }
}
