import { replyToInteraction, acknowledgeComponentInteraction, awaitAcknowledgedInteraction, ignoreCollectorTimeout } from "./interaction-response.js";
import { runAcknowledged } from "../interaction-response.js";
import { discordMessageAgeMs, discordMessageLink } from "./message-link.js";
import { terminalCardState } from "../../core/status-panel.js";
import type { ComponentAcknowledgement } from "../interaction-response.js";
import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  ChannelType,
  REST,
  Routes,
  MessageFlags,
  MessageType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  AttachmentBuilder,
  PermissionFlagsBits,
  type Message,
  type TextChannel,
  type ThreadChannel,
  type VoiceChannel,
  type ChatInputCommandInteraction,
  type AutocompleteInteraction,
  type MessageComponentInteraction,
  type ButtonInteraction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type MessageCreateOptions,
  type VoiceBasedChannel,
  type VoiceState,
} from "discord.js";
import { SyntheticInteraction, validateSlashSpec, type TestInteractionSpec, type TranscriptEntry } from "./synthetic-interaction.js";
import { discordComponentInteractions } from "./component-interactions.js";
import { browserReply, browserReplyFromInteraction } from "./browser-reply.js";
import {
  VoiceConnectionStatus,
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from "@discordjs/voice";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "../../lib/logger.js";
import type { SlashRegistry } from "../../plugins/slash-registry.js";
import type { ComponentRegistry } from "../../plugins/component-registry.js";
import { isThreadDetached, type Config } from "../../config.js";
import {
  isObfuscatedChannel,
  visibleDiscordChannelName,
  type ChannelVisibilityInput,
} from "./channel-visibility.js";
import type {
  ChatAdapter,
  ChannelRef,
  ComponentEvent,
  ChoiceCardPost,
  ChoiceInteraction,
  DeliveryNonceLookup,
  DeliveryNonceOptions,
  PostedForm,
  ElicitationCardPost,
  IncomingMessage,
  MessageAttachment,
  MessageRef,
  MessageLink,
} from "../chat-adapter.js";
import type { PanelButton, StructuredPanel } from "../../core/types.js";
import { clampPanelForDiscord } from "../../core/panel-limits.js";
import { parseElicitationCustomId } from "../../core/elicitation/types.js";
import {
  CHOICE_CUSTOM_ID_PREFIX,
  CHOICE_CUSTOM_TEXT_MAX,
  choiceOptionList,
  makeChoiceConfirmId,
  makeChoiceCustomId,
  makeChoiceModalId,
  makeChoiceSelectId,
} from "../../core/choice/types.js";
import type { MessagePage, MessagePageItem, MessagePageRequest } from "../../core/message-reader.js";
import {
  SEAM_ADMIN_COMMAND_NAME,
  SEAM_COMMAND_NAME,
  buildSlashRegistrationBody,
} from "./commands.js";
import { sanitizeSpeakerName } from "../../core/agent-conventions.js";
import {
  DISCORD_BUTTONS_PER_ROW,
  DISCORD_BUTTON_LABEL_MAX,
  DISCORD_SELECT_LABEL_MAX,
  choiceBodyChunks,
  choicePickerLayout,
  choicePickerPageCaption,
  describeMultiSelectMenu,
  describeChoiceOption,
  finalizeChoicePick,
  sliceChoicePage,
} from "./choice-picker.js";
import {
  GeminiLiveTranscribeClient,
} from "../../core/audio/gemini-live-transcribe.js";
import type {
  ThreadVoiceHost,
} from "../../core/thread-voice/manager.js";
import type { TtsPcm } from "../../core/thread-voice/types.js";
import { DiscordThreadVoiceCall } from "./thread-voice-call.js";
import { ThreadVoiceCaptureCoordinator } from "./thread-voice-host.js";
import {
  DiscordVoiceConsoleCaptureHost,
  type VoiceConsoleCaptureHostDependencies,
  type VoiceConsoleInitialSpeaker,
} from "./voice-console-capture.js";
import type {
  VoiceConsoleCapturePersistencePort,
  VoiceConsoleCaptureRouterCallbacks,
} from "../../core/voice-console/capture-router.js";
import { DiscordVoiceConsolePlayback } from "./voice-console-playback.js";
import type {
  VoiceConsoleComponentRow,
  VoiceConsoleModalSpec,
} from "./voice-console-components.js";
import type {
  VoiceConsolePanelSpec,
  VoiceConsoleRequiredPermission,
} from "./voice-console-panel.js";

export type DiscordFileSend = {
  data: Buffer;
  filename: string;
  mimeType: string;
  caption?: string;
  voiceMessage?: { durationSeconds: number; waveform: string };
};

export interface VoiceConsoleStartInspection {
  ok: true;
  guildId: string;
  voiceChannelId: string;
  channelName: string | null;
  selfMuted: boolean;
  visible: boolean;
  missingPermissions: VoiceConsoleRequiredPermission[];
  initialSpeakers: VoiceConsoleInitialSpeaker[];
}

export type VoiceConsoleStartInspectionResult =
  | VoiceConsoleStartInspection
  | { ok: false; reason: string };

export interface DiscordVoiceConsoleTransport {
  connection: VoiceConnection;
  captureHost: DiscordVoiceConsoleCaptureHost;
  playback: DiscordVoiceConsolePlayback;
  destroyConnection: () => void;
}

export interface CreateDiscordVoiceConsoleTransportOptions {
  consoleId: string;
  guildId: string;
  voiceChannelId: string;
  initialSpeakers: ReadonlyArray<VoiceConsoleInitialSpeaker>;
  persistence: VoiceConsoleCapturePersistencePort;
  isAllowedUser: (userId: string) => boolean;
  inputActive: boolean;
  callbacks?: Pick<
    VoiceConsoleCaptureRouterCallbacks,
    "onCaptureFinalizing" | "onInterim" | "onForwardedBytes" | "onSettled" | "onError"
  > & {
    onConnectionLost?: (reason: string) => void;
  };
  captureDependencies?: VoiceConsoleCaptureHostDependencies;
}

/** Build the Discord payload separately so voice-message semantics stay tested. */
export function buildDiscordFileSendPayload(file: DiscordFileSend): MessageCreateOptions {
  const attachment = new AttachmentBuilder(file.data, { name: file.filename });
  if (file.voiceMessage) {
    attachment
      .setDuration(file.voiceMessage.durationSeconds)
      .setWaveform(file.voiceMessage.waveform);
    return {
      files: [attachment],
      flags: MessageFlags.IsVoiceMessage,
      allowedMentions: { parse: [] },
    };
  }
  return {
    ...(file.caption ? { content: file.caption } : {}),
    files: [attachment],
    flags: MessageFlags.SuppressEmbeds,
    allowedMentions: { parse: [] },
  };
}

const PLATFORM = "discord";

/** Room for this host's clock to run ahead of Discord's. Wider would reach the previous reply. */
const POSTED_CLOCK_SLACK_MS = 2_000;

/** Discord renames some uploads, spaces to underscores for one. */
const plainFileName = (name: string): string => name.replace(/[^A-Za-z0-9.-]/g, "");

/** A renamed upload keeps the original, less its extension, in `title`. A different title is a
 *  different file, even where the renamed names agree. */
function sameFile(attachment: { name: string; title?: string | null }, name: string): boolean {
  const samePlain = plainFileName(attachment.name) === plainFileName(name);
  if (!attachment.title) return samePlain;
  // The title may come back composed or trimmed.
  const tidy = (part: string) => part.normalize("NFC").trim();
  return tidy(attachment.title) === tidy(path.parse(name).name)
    && (samePlain || path.extname(attachment.name) === path.extname(name));
}

/** Discord trims what it stores, and cuts a custom emoji the bot can't use down to `:name:`.
 *  No pattern over the whole text: a long code block is past what one may hold. */
function sameContent(stored: string, posted: string): boolean {
  const text = stored.trim();
  let at = 0;
  // Odd pieces are custom emoji. The two forms start differently, so the first that fits is the only one.
  return posted.trim().split(/(<a?:\w+:\d+>)/).every((piece, index) => {
    const forms = index % 2 ? [piece, `:${piece.split(":")[1]}:`] : [piece];
    const form = forms.find(form => text.startsWith(form, at));
    at += form?.length ?? 0;
    return form !== undefined;
  }) && at === text.length;
}

function looksPosted(message: Message, posted: PostedForm): boolean {
  if (message.createdTimestamp < posted.startedMs - POSTED_CLOCK_SLACK_MS || posted.claimed?.has(message.id)) return false;
  if (posted.text?.trim() && sameContent(message.content ?? "", posted.text)) return true;
  const { file } = posted;
  if (file && [...(message.attachments?.values() ?? [])].some(attachment =>
    (file.size === undefined || attachment.size === file.size)
      && (typeof file.name === "string" ? sameFile(attachment, file.name)
        : file.name.test(attachment.name)))) return true;
  const embed = posted.panel && message.embeds?.[0];
  if (!embed) return false;
  const panel = clampPanelForDiscord(posted.panel!);
  return (embed.title ?? "") === (panel.title ?? "").trim()
    && (embed.description ?? "") === (panel.description ?? "").trim();
}

/** Build Discord action rows for a choice card. Multi-select (#94) is one
 *  String Select + Confirm; single-select layout is unchanged. */
export function buildChoiceCardComponents(
  card: ChoiceCardPost
): ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] {
  if (card.hideButtons) return [];
  const disabled = Boolean(card.disabled);
  if (card.select) {
    const spec = describeMultiSelectMenu({
      choiceId: card.choiceId,
      options: card.options,
      min: card.select.min,
      max: card.select.max,
      pendingSelection: card.pendingSelection,
      disabled,
      makeSelectId: makeChoiceSelectId,
      makeConfirmId: makeChoiceConfirmId,
    });
    const select = new StringSelectMenuBuilder()
      .setCustomId(spec.customId)
      .setPlaceholder(spec.placeholder)
      .setMinValues(spec.minValues)
      .setMaxValues(spec.maxValues)
      .setDisabled(disabled)
      .addOptions(
        spec.options.map((o) => ({
          label: o.label,
          value: o.value,
          ...(o.description ? { description: o.description } : {}),
          ...(o.default ? { default: true } : {}),
        }))
      );
    const confirm = new ButtonBuilder()
      .setCustomId(spec.confirmCustomId)
      .setLabel(spec.confirmLabel)
      .setStyle(ButtonStyle.Success)
      .setDisabled(spec.confirmDisabled);
    return [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
      new ActionRowBuilder<ButtonBuilder>().addComponents(confirm),
    ];
  }
  const prompts = card.options
    .map((o, i) => ({ o, i }))
    .filter((x) => x.o.kind === "prompt");
  const customs = card.options
    .map((o, i) => ({ o, i }))
    .filter((x) => x.o.kind === "custom");
  const layout = choicePickerLayout({
    choiceCount: prompts.length,
    allowCustom: customs.length > 0,
  });
  const rows: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] = [];
  const numbered = choiceOptionList(card.options).length > 0;

  if (layout.useButtons) {
    const buttons = card.options.map((o, i) =>
      new ButtonBuilder()
        .setCustomId(makeChoiceCustomId(card.choiceId, i))
        .setLabel(describeChoiceOption(o.label, i, numbered, DISCORD_BUTTON_LABEL_MAX).label)
        .setStyle(o.kind === "custom" ? ButtonStyle.Primary : ButtonStyle.Secondary)
        .setDisabled(disabled)
    );
    for (let i = 0; i < buttons.length; i += DISCORD_BUTTONS_PER_ROW) {
      rows.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          buttons.slice(i, i + DISCORD_BUTTONS_PER_ROW)
        )
      );
    }
  } else {
    const select = new StringSelectMenuBuilder()
      .setCustomId(makeChoiceSelectId(card.choiceId))
      .setPlaceholder("Choose an option")
      .setDisabled(disabled)
      .addOptions(
        prompts.map(({ o, i }) => ({
          ...describeChoiceOption(o.label, i, numbered, DISCORD_SELECT_LABEL_MAX),
          value: String(i),
        }))
      );
    rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select));
    for (const { o, i } of customs) {
      rows.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(makeChoiceCustomId(card.choiceId, i))
            .setLabel(describeChoiceOption(o.label, i, numbered, DISCORD_BUTTON_LABEL_MAX).label)
            .setStyle(ButtonStyle.Primary)
            .setDisabled(disabled)
        )
      );
    }
  }
  return rows.slice(0, 5);
}

/**
 * Resolve a Discord author's display name per issue #57 D5:
 *   config override map → guild nickname → global name → username,
 * then sanitize (control chars / length) via the shared preamble sanitizer so
 * the result is safe wherever it lands (preamble, history render). The override
 * map matters most because it moves the name from user control to admin control.
 */
export function resolveDiscordSpeakerName(
  author: {
    userId: string;
    nickname?: string | null;
    globalName?: string | null;
    username: string;
  },
  overrides: Map<string, string>
): string {
  const raw =
    overrides.get(author.userId) ??
    author.nickname ??
    author.globalName ??
    author.username ??
    "";
  return sanitizeSpeakerName(raw);
}

/** Discord voice channels expose a built-in text chat and are valid message
 * destinations. Keep this explicit instead of relying on isTextBased(), which
 * would also admit DM channel shapes that this guild-scoped adapter does not
 * support. */
export function isSendableDiscordChannelType(type: ChannelType): boolean {
  return (
    type === ChannelType.GuildText ||
    type === ChannelType.GuildAnnouncement ||
    type === ChannelType.GuildVoice ||
    type === ChannelType.PublicThread ||
    type === ChannelType.PrivateThread ||
    type === ChannelType.AnnouncementThread
  );
}

export type SlashHandler = (
  interaction: ChatInputCommandInteraction
) => Promise<void>;

export type AutocompleteHandler = (
  interaction: AutocompleteInteraction
) => Promise<void>;

/**
 * Classify a Discord interaction for the InteractionCreate router.
 * Autocomplete is a first-class branch parallel to chat-input / button / modal
 * — adding it must not steal those routes. Exported so tests can lock the
 * dispatch table without standing up a Client.
 */
export type DiscordInteractionRoute =
  | "autocomplete"
  | "slash"
  | "config-edit"
  | "choice"
  | "elicitation"
  | "plugin-component"
  | "none";

/** Command names this bot owns. #151 split the tree in two, and BOTH halves
 *  need both routes: miss `seamadmin` in the chat-input branch and every
 *  operator verb silently dies; miss it in the autocomplete branch and the
 *  schedule-id / bridge / voice pickers go blank with no error anywhere. */
export function isSeamCommandName(name: string | undefined): boolean {
  return name === SEAM_COMMAND_NAME || name === SEAM_ADMIN_COMMAND_NAME;
}

/**
 * Snowflake tie-break for two rows sharing a millisecond: ids are numeric and
 * monotonic, so the smaller id is older. A non-numeric id (test fixtures,
 * future formats) falls back to string order rather than guessing.
 */
function isOlderSnowflake(candidate: string, incumbent: string | null): boolean {
  if (incumbent === null) return true;
  if (/^\d+$/.test(candidate) && /^\d+$/.test(incumbent)) return BigInt(candidate) < BigInt(incumbent);
  return candidate.localeCompare(incumbent) < 0;
}

export function classifyDiscordInteraction(interaction: {
  isAutocomplete?: () => boolean;
  isChatInputCommand: () => boolean;
  isButton: () => boolean;
  isModalSubmit: () => boolean;
  isStringSelectMenu?: () => boolean;
  commandName?: string;
  customId?: string;
}, components?: ComponentRegistry): DiscordInteractionRoute {
  if (interaction.isAutocomplete?.()) {
    return isSeamCommandName(interaction.commandName) ? "autocomplete" : "none";
  }
  if (interaction.isChatInputCommand()) {
    return isSeamCommandName(interaction.commandName) ? "slash" : "none";
  }
  const isButton = interaction.isButton();
  const isModal = interaction.isModalSubmit();
  const isSelect = interaction.isStringSelectMenu?.() === true;
  const cid = isButton || isModal || isSelect ? (interaction.customId ?? "") : "";
  if (components && (isButton || isModal || isSelect)) {
    if (cid.startsWith(CHOICE_CUSTOM_ID_PREFIX)) return "choice";
    return components.classify(cid, isModal ? "modal" : isSelect ? "select" : "button") === "persistent" ? "plugin-component" : "none";
  }
  if (
    (isButton || isModal || isSelect) &&
    (cid.startsWith("seam-cfg-edit:") ||
      cid.startsWith("seam-tts:") ||
      cid.startsWith("tvc:"))
  ) {
    return "config-edit";
  }
  if (cid.startsWith(CHOICE_CUSTOM_ID_PREFIX)) return "choice";
  if (cid.startsWith("seam-elicit:")) return "elicitation";
  return "none";
}

/** An edit slower than this is logged with its message's age. */
const SLOW_EDIT_MS = 5_000;

/** Discord allows few edits to messages over an hour old, and the channel's other edits wait behind a refused one. */
const OLD_CARD_AGE_MS = 59 * 60_000;
const OLD_CARD_EDIT_SPACING_MS = 60_000;

/**
 * discord.js v14 chat adapter.
 *
 * Responsibilities:
 *  - connect with Guild + GuildMessages + MessageContent + GuildVoiceStates intents
 *  - register `/seam` + `/seamadmin` slash commands (guild-scoped if DEV guild
 *    set, global otherwise)
 *  - filter incoming messages: only thread messages, only the configured owner,
 *    only when the bot is in a thread it created (parent channel match optional)
 *  - send/edit messages
 */
export class DiscordAdapter implements ChatAdapter {
  private readonly pluginSlash?: SlashRegistry;
  private readonly pluginComponents?: ComponentRegistry;
  readonly platform = PLATFORM;

  private readonly client: Client;
  private readonly logger: Logger;
  private statusEditSequence = 0;
  private readonly oldCardEdits = new Map<string, { sentAt: number; state?: string; timer?: NodeJS.Timeout }>();
  private readonly config: Config;
  private readonly slashHandler: SlashHandler;
  private readonly autocompleteHandler?: AutocompleteHandler;

  private messageHandler?: (msg: IncomingMessage) => void | Promise<void>;
  private componentHandler?: (evt: ComponentEvent) => void | Promise<void>;
  private choiceHandler?: (evt: ChoiceInteraction) => void | Promise<void>;
  private componentAcknowledgement: ComponentAcknowledgement = "update";
  private choiceAcknowledgement: ComponentAcknowledgement = "update";
  private threadDeleteHandler?: (channelRef: string) => void | Promise<void>;
  /** DB-backed channel activation (#22): additive to the env allowlist. */
  private activeChannelCheck?: (channelRef: string) => boolean;
  private botUserId?: string;
  private readonly threadVoiceCalls = new Map<
    string,
    { call: DiscordThreadVoiceCall; transcribe: GeminiLiveTranscribeClient }
  >();

  constructor(opts: {
    config: Config;
    logger: Logger;
    slashHandler: SlashHandler;
    autocompleteHandler?: AutocompleteHandler;
    plugins?: { slash: SlashRegistry; components: ComponentRegistry };
  }) {
    this.config = opts.config;
    this.logger = opts.logger.child({ adapter: PLATFORM });
    this.slashHandler = opts.slashHandler;
    this.autocompleteHandler = opts.autocompleteHandler;
    this.pluginSlash = opts.plugins?.slash;
    this.pluginComponents = opts.plugins?.components;
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates,
      ],
      partials: [Partials.Channel, Partials.Message],
    });
  }

  onMessage(handler: (msg: IncomingMessage) => void | Promise<void>): void {
    this.messageHandler = handler;
  }

  onComponent(handler: (evt: ComponentEvent) => void | Promise<void>, acknowledgement: ComponentAcknowledgement): void {
    this.componentHandler = handler;
    this.componentAcknowledgement = acknowledgement;
  }

  restoreBrowserReply(target: string, userId: string, channelId: string) {
    return browserReply(target, userId, channelId, async (saved) => {
      const channel = await this.fetchSendableChannel(saved.channelId);
      const message = await channel.messages.fetch(saved.messageId);
      return { client: this.client, channel: channel as import("./synthetic-interaction.js").SyntheticContext["channel"],
        user: this.client.user!, member: null, message };
    });
  }

  onChoiceInteraction(handler: (evt: ChoiceInteraction) => void | Promise<void>, acknowledgement: ComponentAcknowledgement): void {
    this.choiceHandler = handler;
    this.choiceAcknowledgement = acknowledgement;
  }

  onThreadDelete(handler: (channelRef: string) => void | Promise<void>): void {
    this.threadDeleteHandler = handler;
  }

  setActiveChannelCheck(check: (channelRef: string) => boolean): void {
    this.activeChannelCheck = check;
  }

  async start(): Promise<void> {
    this.wire();
    await this.client.login(this.config.DISCORD_BOT_TOKEN);
    await new Promise<void>((resolve) => {
      if (this.client.isReady()) return resolve();
      this.client.once(Events.ClientReady, () => resolve());
    });
    this.botUserId = this.client.user?.id;
    this.logger.info({ botUserId: this.botUserId }, "discord adapter ready");
    await this.registerSlashCommands();
    await this.applyAvatarIfNeeded();
  }

  /**
   * Replay thread messages this process never took (#653): those refused
   * after shutdown closed admission, and those sent while no process held the
   * gateway. A thread whose last message predates `after` costs nothing past
   * the one active-threads call per guild. Inbound admission is keyed by
   * message id, so a message that was taken live is ignored.
   */
  async catchUpMessagesAfter(after: string): Promise<number> {
    const cutoff = BigInt(after);
    const pending = new Set<Promise<void>>();
    let found = 0, failedThreads = 0, failedGuilds = 0;
    const readThread = async (thread: ThreadChannel, guildId: string): Promise<void> => {
      const through = BigInt(thread.lastMessageId!);
      let cursor = after;
      try {
        while (true) {
          const page = await thread.messages.fetch({ after: cursor, limit: 100 });
          const messages = [...page.values()].sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
          for (const msg of messages) {
            if (BigInt(msg.id) <= cutoff || !this.isPersonAuthor(msg.author)
              || !this.config.DISCORD_ALLOWED_USER_IDS.has(msg.author.id)) continue;
            found++;
            this.handleMessage(msg).catch((err) => {
              this.logger.error({ err, guildId, threadId: thread.id, messageId: msg.id }, "caught-up message handler crashed");
            });
          }
          const newest = messages.at(-1)?.id;
          if (page.size < 100 || !newest || BigInt(newest) >= through) break;
          cursor = newest;
        }
      } catch (err) {
        failedThreads++;
        this.logger.warn({ err, guildId, threadId: thread.id }, "restart message catch-up thread fetch failed");
      }
    };
    for (const guild of this.client.guilds.cache.values()) {
      try {
        const { threads } = await guild.channels.fetchActiveThreads();
        for (const thread of threads.values()) {
          if (!thread.lastMessageId || BigInt(thread.lastMessageId) <= cutoff) continue;
          const work = readThread(thread, guild.id).finally(() => { pending.delete(work); });
          pending.add(work);
          if (pending.size >= 5) await Promise.race(pending);
        }
      } catch (err) {
        failedGuilds++;
        this.logger.warn({ err, guildId: guild.id }, "restart message catch-up active-thread listing failed");
      }
    }
    await Promise.all(pending);
    this.logger.info({ found, failedThreads, failedGuilds }, "restart message catch-up scan finished");
    return found;
  }

  async configurationThread(channel: ChannelRef) {
    try {
      const thread = await this.client.channels.fetch(channel.id, { force: true });
      if (!thread?.isThread() || !thread.parentId || isObfuscatedChannel(thread)) return undefined;
      return { name: thread.name, parentId: thread.parentId, guildId: thread.guildId };
    } catch (error) {
      if ((error as { code?: number }).code === 10003) return undefined;
      throw error;
    }
  }

  async configParentChannels() {
    const parents: Array<{ id: string; name: string; guildId: string; guildName: string }> = [];
    for (const guild of this.client.guilds.cache.values()) {
      const channels = await guild.channels.fetch();
      for (const channel of channels.values()) {
        if (channel && !channel.isThread() && channel.type !== ChannelType.GuildCategory) {
          parents.push({ id: channel.id, name: channel.name, guildId: guild.id, guildName: guild.name });
        }
      }
    }
    return parents;
  }

  /** A person, or a bot listed in DISCORD_ALLOWED_BOT_IDS; never this bot. */
  private isPersonAuthor(author: { id: string; bot?: boolean | null }): boolean {
    if (author.id === this.getBotUserId()) return false;
    return !author.bot || this.config.DISCORD_ALLOWED_BOT_IDS?.has(author.id) === true;
  }

  /**
   * Test deployments only: build a stand-in interaction acting as `actorId`
   * and emit it on the client's own interactionCreate stream, so slash
   * commands, persistent components, choice cards and awaitMessageComponent
   * waits all receive it as they would a real one. Resolves with what the
   * handlers did once they have been quiet for `quietMs`.
   */
  async injectTestInteraction(
    spec: TestInteractionSpec,
    actorId: string,
    opts: { quietMs?: number; maxMs?: number } = {}
  ): Promise<{ transcript: TranscriptEntry[]; replied: boolean; deferred: boolean }> {
    const channel = await this.client.channels.fetch(spec.channelId);
    if (!channel?.isTextBased() || !("send" in channel)) {
      throw new Error(`channel ${spec.channelId} is not a text channel this bot can see`);
    }
    const user = await this.client.users.fetch(actorId);
    const guild = "guild" in channel ? channel.guild : null;
    const member = guild ? await guild.members.fetch(actorId).catch(() => null) : null;
    const messageId = "messageId" in spec ? spec.messageId : undefined;
    const message = messageId ? await channel.messages.fetch(messageId) : undefined;
    const slashTypes = spec.kind === "slash" || spec.kind === "autocomplete" ? validateSlashSpec(spec, buildSlashRegistrationBody(this.pluginSlash)) : undefined;
    const interaction = new SyntheticInteraction(
      spec,
      { client: this.client, channel: channel as never, user, member, ...(message ? { message } : {}) },
      slashTypes
    );
    this.client.emit(Events.InteractionCreate, interaction as never);
    const quietMs = opts.quietMs ?? 3_000;
    const maxMs = opts.maxMs ?? 60_000;
    const started = Date.now();
    let seen = -1;
    let changedAt = started;
    while (Date.now() - started < maxMs) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (interaction.transcript.length !== seen) {
        seen = interaction.transcript.length;
        changedAt = Date.now();
      } else if (Date.now() - changedAt >= quietMs) {
        break;
      }
    }
    return { transcript: interaction.transcript, replied: interaction.replied, deferred: interaction.deferred };
  }

  getBotUserId(): string | undefined {
    return this.botUserId ?? this.client?.user?.id;
  }

  /** Gateway heartbeat RTT in ms; undefined if the WS isn't ready. */
  gatewayPingMs(): number | undefined {
    const ping = this.client.ws.ping;
    if (!Number.isFinite(ping) || ping < 0) return undefined;
    return Math.round(ping);
  }

  /**
   * Live-help spike step 1: join the allowlisted test VC, play Kore.ogg, leave.
   * Uses this adapter's Client — never a second bot login.
   */
  async playSpikeOgg(): Promise<string> {
    const { spikePlayOgg } = await import("./voice-spike.js");
    this.logger.info("voice spike play start");
    const result = await spikePlayOgg({ client: this.client });
    if (result.ok) {
      this.logger.info(result, "voice spike play ok");
      return `Played Kore.ogg in **${result.channelName}** (${result.playedMs}ms), then left.`;
    }
    this.logger.warn(result, "voice spike play failed");
    return `Voice spike failed: ${result.reason}`;
  }

  /**
   * Live-help spike step 2: join the test VC undeafened, capture one
   * speaker to 16 kHz PCM, attach a listen-back clip, delete the pcm.
   */
  async playSpikeCapture(
    preferUserId: string,
    hooks?: { onListening?: () => void | Promise<void> }
  ): Promise<{ text: string; ogg?: Buffer }> {
    const { spikeCapturePcm } = await import("./voice-spike.js");
    this.logger.info({ preferUserId }, "voice spike capture start");
    const result = await spikeCapturePcm({
      client: this.client,
      preferUserId,
      ...(hooks?.onListening ? { onListening: hooks.onListening } : {}),
    });
    if (result.ok) {
      this.logger.info(
        {
          userId: result.userId,
          pcmBytes: result.pcmBytes,
          durationMs: result.durationMs,
          peakPct: result.peakPct,
        },
        "voice spike capture ok"
      );
      return {
        text:
          `Captured <@${result.userId}> in **${result.channelName}**: ` +
          `${result.durationMs}ms, ${result.pcmBytes} bytes PCM 16 kHz mono, ` +
          `peak ${result.peakPct}%. PCM file written then deleted. Clip attached.`,
        ogg: result.ogg,
      };
    }
    this.logger.warn(result, "voice spike capture failed");
    return { text: `Voice capture failed: ${result.reason}` };
  }

  /**
   * Live-help spike step 4: capture → Gemini Live → play in the test VC.
   */
  async playSpikeLiveRoundTrip(
    preferUserId: string,
    hooks?: {
      onListening?: () => void | Promise<void>;
      onCaptured?: (info: { durationMs: number }) => void | Promise<void>;
    }
  ): Promise<{ text: string; ogg?: Buffer }> {
    const { spikeLiveRoundTrip } = await import("./voice-spike.js");
    this.logger.info({ preferUserId }, "voice spike live round-trip start");
    const result = await spikeLiveRoundTrip({
      client: this.client,
      preferUserId,
      apiKey: this.config.SEAM_GEMINI_API_KEY,
      ...(hooks?.onListening ? { onListening: hooks.onListening } : {}),
      ...(hooks?.onCaptured ? { onCaptured: hooks.onCaptured } : {}),
    });
    if (result.ok) {
      this.logger.info(
        {
          userId: result.userId,
          captureMs: result.captureMs,
          replyMs: result.replyMs,
          playedMs: result.playedMs,
        },
        "voice spike live round-trip ok"
      );
      const heard = result.inputTranscript ? ` Heard: "${result.inputTranscript}".` : "";
      const said = result.outputTranscript ? ` Said: "${result.outputTranscript}".` : "";
      return {
        text:
          `Live round-trip in **${result.channelName}** for <@${result.userId}>: ` +
          `captured ${result.captureMs}ms (peak ${result.capturePeakPct}%), ` +
          `Gemini replied ${result.replyMs}ms, played ${result.playedMs}ms.` +
          heard +
          said +
          ` Clip attached.`,
        ogg: result.ogg,
      };
    }
    this.logger.warn(result, "voice spike live round-trip failed");
    return { text: `Voice live round-trip failed: ${result.reason}` };
  }

  async inspectLiveHelpVoice(voiceChannelId: string) {
    const { inspectLiveHelpVoiceChannel } = await import("./live-help-call.js");
    return inspectLiveHelpVoiceChannel(this.client, voiceChannelId);
  }

  async inspectThreadVoiceOwner(
    userId: string,
    guildId: string
  ): ReturnType<ThreadVoiceHost["inspectOwnerVoiceState"]> {
    const guild = await this.client.guilds.fetch(guildId).catch(() => null);
    if (!guild) return { ok: false, reason: "This thread's guild is not available to Seam." };
    await guild.members.fetch(userId).catch(() => null);
    const voice = guild.voiceStates.cache.get(userId);
    if (!voice?.channelId) {
      return { ok: false, reason: "Join a voice channel in this thread's guild before starting Thread Voice." };
    }
    const channel = voice.channel ?? await guild.channels.fetch(voice.channelId).catch(() => null);
    if (!channel?.isVoiceBased()) {
      return { ok: false, reason: "Your current voice channel is not available to Seam." };
    }
    const visible = !isObfuscatedChannel(channel) &&
      !(channel.parent && isObfuscatedChannel(channel.parent));
    return {
      ok: true,
      guildId: guild.id,
      voiceChannelId: channel.id,
      channelName: visibleDiscordChannelName(channel) ?? null,
      selfMuted: voice.selfMute === true,
      visible,
    };
  }

  /**
   * Fail-closed Shared Voice Console preflight. The voice channel id is also
   * the only permitted canonical-card channel id; callers must not substitute
   * the invoking ACP thread when any permission is missing.
   */
  async inspectVoiceConsoleStart(
    userId: string,
    guildId: string
  ): Promise<VoiceConsoleStartInspectionResult> {
    const guild = await this.client.guilds.fetch(guildId).catch(() => null);
    if (!guild) return { ok: false, reason: "This thread's guild is not available to Seam." };
    const [, fetchedMe] = await Promise.all([
      guild.members.fetch(userId).catch(() => null),
      guild.members.fetchMe().catch(() => null),
    ]);
    const voice = guild.voiceStates.cache.get(userId);
    if (!voice?.channelId) {
      return { ok: false, reason: "Join a voice channel in this thread's guild before starting Voice Console." };
    }
    const fetched = voice.channel ?? await guild.channels.fetch(voice.channelId).catch(() => null);
    if (!fetched?.isVoiceBased()) {
      return { ok: false, reason: "Your current voice channel is not available to Seam." };
    }
    const channel = fetched as VoiceBasedChannel;
    const permissions = fetchedMe ? channel.permissionsFor(fetchedMe) : null;
    const required: Array<[VoiceConsoleRequiredPermission, bigint]> = [
      ["ViewChannel", PermissionFlagsBits.ViewChannel],
      ["Connect", PermissionFlagsBits.Connect],
      ["SendMessages", PermissionFlagsBits.SendMessages],
      ["EmbedLinks", PermissionFlagsBits.EmbedLinks],
      ["ReadMessageHistory", PermissionFlagsBits.ReadMessageHistory],
    ];
    const missingPermissions = required
      .filter(([, bit]) => !permissions?.has(bit))
      .map(([name]) => name);
    const visible = !isObfuscatedChannel(channel) &&
      !(channel.parent && isObfuscatedChannel(channel.parent));
    const initialSpeakers: VoiceConsoleInitialSpeaker[] = [];
    for (const member of channel.members.values()) {
      if (member.user.bot) continue;
      const state = guild.voiceStates.cache.get(member.id);
      initialSpeakers.push({
        userId: member.id,
        speakerName: sanitizeSpeakerName(member.displayName),
        selfMuted: state?.selfMute === true,
        sessionId: state?.sessionId ?? null,
      });
    }
    return {
      ok: true,
      guildId: guild.id,
      voiceChannelId: channel.id,
      channelName: visibleDiscordChannelName(channel) ?? null,
      selfMuted: voice.selfMute === true,
      visible,
      missingPermissions,
      initialSpeakers,
    };
  }

  /** Revalidate the canonical VC-chat permissions during boot/card recovery. */
  async inspectVoiceConsoleChannel(
    voiceChannelId: string
  ): Promise<
    | {
        ok: true;
        guildId: string;
        missingPermissions: VoiceConsoleRequiredPermission[];
        initialSpeakers: VoiceConsoleInitialSpeaker[];
      }
    | { ok: false; reason: string }
  > {
    const fetched = await this.client.channels.fetch(voiceChannelId).catch(() => null);
    if (!fetched?.isVoiceBased()) {
      return { ok: false, reason: "Voice Console channel is unavailable." };
    }
    const channel = fetched as VoiceBasedChannel;
    const fetchedMe = await channel.guild.members.fetchMe().catch(() => null);
    const permissions = fetchedMe ? channel.permissionsFor(fetchedMe) : null;
    const required: Array<[VoiceConsoleRequiredPermission, bigint]> = [
      ["ViewChannel", PermissionFlagsBits.ViewChannel],
      ["Connect", PermissionFlagsBits.Connect],
      ["SendMessages", PermissionFlagsBits.SendMessages],
      ["EmbedLinks", PermissionFlagsBits.EmbedLinks],
      ["ReadMessageHistory", PermissionFlagsBits.ReadMessageHistory],
    ];
    const initialSpeakers: VoiceConsoleInitialSpeaker[] = [];
    for (const member of channel.members.values()) {
      if (member.user.bot) continue;
      const state = channel.guild.voiceStates.cache.get(member.id);
      initialSpeakers.push({
        userId: member.id,
        speakerName: sanitizeSpeakerName(member.displayName),
        selfMuted: state?.selfMute === true,
        sessionId: state?.sessionId ?? null,
      });
    }
    return {
      ok: true,
      guildId: channel.guild.id,
      missingPermissions: required
        .filter(([, bit]) => !permissions?.has(bit))
        .map(([name]) => name),
      initialSpeakers,
    };
  }

  /** Observe owner membership only; the controller owns the grace timer. */
  watchVoiceConsoleOwnerPresence(
    voiceChannelId: string,
    ownerUserId: string,
    onPresence: (present: boolean) => void
  ): () => void {
    const listener = (oldState: VoiceState, newState: VoiceState): void => {
      if (newState.id !== ownerUserId) return;
      const wasPresent = oldState.channelId === voiceChannelId;
      const isPresent = newState.channelId === voiceChannelId;
      if (wasPresent !== isPresent) onPresence(isPresent);
    };
    this.client.on("voiceStateUpdate", listener);
    return () => this.client.off("voiceStateUpdate", listener);
  }

  /**
   * Create exactly one Discord connection and pass the identical object to B
   * capture and C playback. Neither borrowed consumer destroys the connection.
   */
  async createVoiceConsoleTransport(
    opts: CreateDiscordVoiceConsoleTransportOptions
  ): Promise<DiscordVoiceConsoleTransport> {
    const fetched = await this.client.channels.fetch(opts.voiceChannelId).catch(() => null);
    if (!fetched?.isVoiceBased() || fetched.guild.id !== opts.guildId) {
      throw new Error("Voice Console channel is unavailable or belongs to another guild.");
    }
    if (getVoiceConnection(opts.guildId)) {
      throw new Error("Discord already has a voice connection in this guild.");
    }
    const channel = fetched as VoiceBasedChannel;
    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator as DiscordGatewayAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });
    let captureHost: DiscordVoiceConsoleCaptureHost | undefined;
    let playback: DiscordVoiceConsolePlayback | undefined;
    let intentionalDestroy = false;
    let disconnectEpoch = 0;
    const connectionStateListener = (
      _oldState: { status: string },
      newState: { status: string }
    ): void => {
      if (intentionalDestroy) return;
      if (newState.status === VoiceConnectionStatus.Destroyed) {
        opts.callbacks?.onConnectionLost?.("Discord voice connection was destroyed");
        return;
      }
      if (newState.status !== VoiceConnectionStatus.Disconnected) return;
      const epoch = ++disconnectEpoch;
      void entersState(connection, VoiceConnectionStatus.Ready, 5_000).catch(() => {
        if (!intentionalDestroy && disconnectEpoch === epoch) {
          opts.callbacks?.onConnectionLost?.("Discord voice connection did not recover");
        }
      });
    };
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
      connection.on("stateChange", connectionStateListener);
      captureHost = new DiscordVoiceConsoleCaptureHost({
        client: this.client,
        connection,
        voiceChannelId: opts.voiceChannelId,
        initialSpeakers: opts.initialSpeakers,
        persistence: opts.persistence,
        isAllowedUser: opts.isAllowedUser,
        inputActive: opts.inputActive,
        logger: this.logger,
        createTranscriber: async ({ speakerId, handlers }) =>
          GeminiLiveTranscribeClient.connect({
            provider: this.config.SEAM_GEMINI_SPEECH_PROVIDER,
            apiKey: this.config.SEAM_GEMINI_API_KEY,
            vertexProjectId: this.config.SEAM_GEMINI_VERTEX_PROJECT_ID,
            vertexLocation: this.config.SEAM_GEMINI_VERTEX_LOCATION,
            liveModel: this.config.SEAM_GEMINI_VERTEX_LIVE_STT_MODEL,
            unaryModel: this.config.SEAM_GEMINI_SPEECH_PROVIDER === "vertex"
              ? this.config.SEAM_GEMINI_VERTEX_STT_MODEL
              : this.config.SEAM_GEMINI_STT_MODEL,
            customVocabulary: this.config.SEAM_GEMINI_STT_CUSTOM_VOCABULARY,
            handlers: {
              onInterim: handlers.onInterim,
              onForwardedBytes: ({ bytes }) => handlers.onForwardedBytes(bytes),
              onSessionEvent: (event) => {
                this.logger.info(
                  { consoleId: opts.consoleId, speakerId, event },
                  "voice-console transcribe session event"
                );
              },
            },
          }),
        ...(opts.callbacks ? { callbacks: opts.callbacks } : {}),
        ...(opts.captureDependencies ? { dependencies: opts.captureDependencies } : {}),
      });
      playback = new DiscordVoiceConsolePlayback({ connection, logger: this.logger });
      if (captureHost.sharedConnection !== connection) {
        throw new Error("Voice Console capture did not retain the shared connection.");
      }
      return {
        connection,
        captureHost,
        playback,
        destroyConnection: () => {
          intentionalDestroy = true;
          disconnectEpoch++;
          connection.off("stateChange", connectionStateListener);
          if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
        },
      };
    } catch (err) {
      intentionalDestroy = true;
      disconnectEpoch++;
      connection.off("stateChange", connectionStateListener);
      playback?.destroy();
      await captureHost?.destroy().catch(() => undefined);
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      throw err;
    }
  }

  async runThreadVoiceSession(
    opts: Parameters<ThreadVoiceHost["runSession"]>[0]
  ): Promise<{ reason: string }> {
    let coordinator!: ThreadVoiceCaptureCoordinator;
    const transcribe = await GeminiLiveTranscribeClient.connect({
      provider: this.config.SEAM_GEMINI_SPEECH_PROVIDER,
      apiKey: this.config.SEAM_GEMINI_API_KEY,
      vertexProjectId: this.config.SEAM_GEMINI_VERTEX_PROJECT_ID,
      vertexLocation: this.config.SEAM_GEMINI_VERTEX_LOCATION,
      liveModel: this.config.SEAM_GEMINI_VERTEX_LIVE_STT_MODEL,
      unaryModel: this.config.SEAM_GEMINI_SPEECH_PROVIDER === "vertex"
        ? this.config.SEAM_GEMINI_VERTEX_STT_MODEL
        : this.config.SEAM_GEMINI_STT_MODEL,
      customVocabulary: this.config.SEAM_GEMINI_STT_CUSTOM_VOCABULARY,
      handlers: {
        onInterim: (text) => coordinator?.onInterim(text),
        onForwardedBytes: ({ bytes }) => coordinator?.onForwardedBytes(bytes),
        onSessionEvent: (event) => {
          this.logger.info(
            { threadVoiceId: opts.row.id, event },
            "thread-voice transcribe session event"
          );
        },
      },
    });
    coordinator = new ThreadVoiceCaptureCoordinator({
      ownerUserId: opts.row.ownerUserId,
      transcribe,
      logger: this.logger,
      callbacks: {
        onInterim: opts.onInterim,
        onFinal: opts.onFinal,
        onDropped: opts.onDropped,
        onAudioSent: opts.onAudioSent,
        onTranscribing: () => opts.onState("transcribing"),
      },
    });

    let call: DiscordThreadVoiceCall | undefined;
    try {
      call = await DiscordThreadVoiceCall.connect({
        client: this.client,
        guildId: opts.row.guildId,
        voiceChannelId: opts.row.voiceChannelId,
        ownerUserId: opts.row.ownerUserId,
        signal: opts.signal,
        logger: this.logger,
        allocateSequence: opts.nextSequence,
        callbacks: {
          onCaptureStart: (capture) => coordinator.onCaptureStart(capture),
          onPcm: (chunk) => coordinator.onPcm(chunk),
          onCaptureEnd: (capture) => coordinator.onCaptureEnd(capture),
          onState: (state) => {
            if (state === "capturing") opts.onState("capturing");
            else if (state === "playback-started") opts.onState("speaking");
            else if (state === "ready" || state === "playback-idle") opts.onState("ready");
          },
        },
      });
      this.threadVoiceCalls.set(opts.row.id, { call, transcribe });
      const result = await call.done;
      await coordinator.idle();
      return result;
    } finally {
      this.threadVoiceCalls.delete(opts.row.id);
      transcribe.close();
      if (call) await call.destroy("ended").catch(() => {});
    }
  }

  async speakThreadVoice(sessionId: string, pcm: TtsPcm): Promise<void> {
    const active = this.threadVoiceCalls.get(sessionId);
    if (!active) throw new Error("Thread Voice session is not connected");
    active.call.enqueueTtsPcm(pcm);
  }

  async waitForThreadVoicePlaybackIdle(sessionId: string): Promise<void> {
    await this.threadVoiceCalls.get(sessionId)?.call.waitForPlaybackIdle();
  }

  async stopThreadVoicePlayback(sessionId: string): Promise<void> {
    this.threadVoiceCalls.get(sessionId)?.call.stopPlayback();
  }

  async runLiveHelpCall(opts: {
    row: import("../../core/live-help/types.js").LiveHelpSession;
    signal: AbortSignal;
    onLive: () => void;
    onTranscript: (side: "input" | "output", text: string) => void;
  }): Promise<{ reason: string }> {
    const { runLiveHelpCall } = await import("./live-help-call.js");
    return runLiveHelpCall({
      client: this.client,
      apiKey: this.config.SEAM_GEMINI_API_KEY,
      row: opts.row,
      signal: opts.signal,
      logger: this.logger,
      onLive: opts.onLive,
      onTranscript: opts.onTranscript,
    });
  }

  async stop(): Promise<void> {
    for (const held of this.oldCardEdits.values()) clearTimeout(held.timer);
    try {
      await this.client.destroy();
    } catch (err) {
      this.logger.warn({ err }, "discord client destroy failed");
    }
  }

  async sendMessage(
    channel: ChannelRef,
    text: string,
    delivery?: DeliveryNonceOptions
  ): Promise<MessageRef> {
    const ch = await this.fetchSendableChannel(channel.id);
    const sent = await ch.send({
      content: text,
      flags: MessageFlags.SuppressEmbeds,
      // M0 (#57): never turn a model-emitted <@id> into a real ping. Mentions
      // still render as a highlighted name; they just don't notify.
      allowedMentions: { parse: [] },
      ...(delivery ?? {}),
    });
    return { channel, id: sent.id, ...discordMessageLink(ch.guildId, channel.id, sent.id) };
  }

  async getMessageLink(channel: ChannelRef, messageId: string | null): Promise<MessageLink> {
    if (!messageId) return discordMessageLink(undefined, channel.id, messageId);
    try {
      const ch = await this.fetchSendableChannel(channel.id);
      return discordMessageLink(ch.guildId, channel.id, messageId);
    } catch (err) {
      return { jumpLinkUnavailableReason: err instanceof Error ? err.message : String(err) };
    }
  }

  async editMessage(message: MessageRef, text: string): Promise<void> {
    const ch = await this.fetchSendableChannel(message.channel.id);
    // PATCH by id. A post-restart backlog is exactly when the message cache is
    // cold, and fetching first is a second round trip on every card (#445).
    // A missing message still fails the edit; the turn that owns the card
    // keeps running because callers treat a status edit as best-effort.
    const startedAt = Date.now();
    try {
      await ch.messages.edit(message.id, {
        content: text,
        flags: MessageFlags.SuppressEmbeds,
        allowedMentions: { parse: [] },
      });
    } finally { this.logSlowEdit(message, startedAt); }
  }

  async sendFile(
    channel: ChannelRef,
    file: DiscordFileSend,
    delivery?: DeliveryNonceOptions
  ): Promise<MessageRef> {
    const ch = await this.fetchSendableChannel(channel.id);
    const sent = await ch.send({
      ...buildDiscordFileSendPayload(file),
      ...(delivery ?? {}),
    });
    return { channel, id: sent.id, ...discordMessageLink(ch.guildId, channel.id, sent.id) };
  }

  async appendFile(message: MessageRef, file: { data: Buffer; filename: string; mimeType: string }): Promise<void> {
    const channel = await this.fetchSendableChannel(message.channel.id);
    const existing = await channel.messages.fetch(message.id);
    if ([...existing.attachments.values()].some(attachment => attachment.name === file.filename)) return;
    await existing.edit({
      attachments: [...existing.attachments.values()].map(attachment => ({ id: attachment.id })),
      files: [{ attachment: file.data, name: file.filename }],
    });
  }

  async findMessageByNonce(
    channel: ChannelRef,
    nonce: string,
    sinceMs: number,
    posted?: PostedForm
  ): Promise<DeliveryNonceLookup> {
    const ch = await this.fetchSendableChannel(channel.id);
    const botId = this.client.user?.id;
    // Protects against treating another author's coincident nonce as proof;
    // deleting this check can falsely acknowledge an undelivered Seam result.
    if (!botId) return { status: "indeterminate", reason: "Discord bot identity unavailable" };

    let before: string | undefined;
    // History carries no nonce; only a message still cached from its own send does.
    let lookalike: Message | undefined;
    const scanned = (): DeliveryNonceLookup => lookalike
      ? { status: "found", message: { channel, id: lookalike.id }, by: "content" } : { status: "absent" };
    const maxPages = 50;
    for (let page = 0; page < maxPages; page += 1) {
      const messages = await ch.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      // Protects end-of-history as authoritative absence; deleting it turns an
      // empty channel into an indeterminate boot-time retry.
      if (messages.size === 0) return scanned();
      let oldestMs = Number.POSITIVE_INFINITY;
      for (const message of messages.values()) {
        oldestMs = Math.min(oldestMs, message.createdTimestamp);
        // Protects accepted-but-unacknowledged creates from replay; deleting it
        // ignores the Discord evidence this repair exists to consume.
        if (message.author.id === botId && String(message.nonce ?? "") === nonce) {
          return { status: "found", message: { channel, id: message.id } };
        }
        if (posted && message.author.id === botId && !message.nonce && looksPosted(message, posted)
          && (!lookalike || (posted.newest ? message.createdTimestamp > lookalike.createdTimestamp
            : message.createdTimestamp < lookalike.createdTimestamp))) lookalike = message;
      }
      // Protects absence from being inferred before the full relevant interval
      // was inspected; deleting the boundary can duplicate an older result.
      if (oldestMs <= sinceMs || messages.size < 100) return scanned();
      before = messages.last()?.id;
      // Protects against a cursor stall becoming an unbounded boot loop; if
      // deleted, a malformed/cached page can prevent startup from settling.
      if (!before) return { status: "indeterminate", reason: "Discord history cursor did not advance" };
    }
    // Protects boot from lifetime-sized Discord history; deleting this bound
    // can turn delivery reconciliation into unbounded startup work.
    return {
      status: "indeterminate",
      reason: `Discord nonce search exceeded ${maxPages * 100} messages`,
    };
  }

  async sendTyping(channel: ChannelRef): Promise<void> {
    try {
      const ch = await this.fetchSendableChannel(channel.id);
      await ch.sendTyping();
    } catch {
      // Best-effort — typing indicators must never break a turn.
    }
  }

  /**
   * Show an interactive picker. Small lists are buttons; larger lists are a
   * string-select (Discord's 25-option cap). Lists bigger than 25 paginate
   * instead of being truncated. Optional `allowCustom` adds a modal for a
   * free-typed value. Returns null on timeout or unauthorized interaction.
   */
  async sendChoicePicker(
    channel: ChannelRef,
    opts: {
      prompt?: string;
      panel?: import("../../core/types.js").StructuredPanel;
      choices: ReadonlyArray<{ value: string; label: string; description?: string }>;
      timeoutMs?: number;
      authorizedUserIds?: ReadonlySet<string>;
      successPanel?: (picked: { value: string; label: string }, username: string) => import("../../core/types.js").StructuredPanel;
      commit?: (
        picked: { value: string; label: string },
        username: string
      ) => Promise<
        | { ok: true; successPanel?: import("../../core/types.js").StructuredPanel }
        | { ok: false; error: string; failurePanel?: import("../../core/types.js").StructuredPanel }
      >;
      allowCustom?: {
        buttonLabel?: string;
        modalTitle?: string;
        inputLabel?: string;
        placeholder?: string;
      };
      validate?: (value: string) => Promise<string | null | undefined> | string | null | undefined;
    }
  ): Promise<{ value: string; userId: string } | null> {
    const ch = await this.fetchSendableChannel(channel.id);
    const timeoutMs = opts.timeoutMs ?? 5 * 60 * 1000;
    const choices = opts.choices;
    if (choices.length === 0 && !opts.allowCustom) return null;

    const layout = choicePickerLayout({
      choiceCount: choices.length,
      allowCustom: Boolean(opts.allowCustom),
    });
    const customId = `seam-pick:${Date.now()}`;

    const panelForPage = (page: number) => {
      if (!opts.panel) return undefined;
      const caption = choicePickerPageCaption(choices.length, page, layout.pageSize);
      if (!caption) return opts.panel;
      const description = opts.panel.description
        ? `${opts.panel.description}\n${caption}`
        : caption;
      return { ...opts.panel, description };
    };

    const buildEmbeds = (page: number) => {
      const panel = panelForPage(page);
      return panel ? [DiscordAdapter.buildEmbed(panel)] : [];
    };

    const buildComponents = (page: number) => {
      const rows: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] = [];
      const { items, start, page: p } = sliceChoicePage(
        choices,
        page,
        layout.pageSize
      );
      if (layout.useButtons && items.length > 0) {
        const buttons = items.map((c, idx) =>
          new ButtonBuilder()
            .setCustomId(`${customId}:c:${start + idx}`)
            .setLabel(c.label.slice(0, 80))
            .setStyle(ButtonStyle.Secondary)
        );
        for (let i = 0; i < buttons.length; i += DISCORD_BUTTONS_PER_ROW) {
          rows.push(
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              buttons.slice(i, i + DISCORD_BUTTONS_PER_ROW)
            )
          );
        }
      } else if (!layout.useButtons && items.length > 0) {
        const select = new StringSelectMenuBuilder()
          .setCustomId(`${customId}:s`)
          .setPlaceholder(
            layout.pageCount > 1
              ? `Page ${p + 1}/${layout.pageCount} — Choose…`
              : "Choose…"
          )
          .addOptions(
            items.map((c, idx) => ({
              value: String(start + idx),
              label: c.label.slice(0, 100),
              ...(c.description
                ? { description: c.description.slice(0, 100) }
                : {}),
            }))
          );
        rows.push(
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)
        );
      }

      const nav: ButtonBuilder[] = [];
      if (layout.pageCount > 1) {
        nav.push(
          new ButtonBuilder()
            .setCustomId(`${customId}:prev`)
            .setLabel("◀ Prev")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(p === 0),
          new ButtonBuilder()
            .setCustomId(`${customId}:page`)
            .setLabel(`${p + 1} / ${layout.pageCount}`)
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true),
          new ButtonBuilder()
            .setCustomId(`${customId}:next`)
            .setLabel("Next ▶")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(p >= layout.pageCount - 1)
        );
      }
      if (opts.allowCustom) {
        nav.push(
          new ButtonBuilder()
            .setCustomId(`${customId}:custom`)
            .setLabel((opts.allowCustom.buttonLabel ?? "Custom…").slice(0, 80))
            .setStyle(ButtonStyle.Primary)
        );
      }
      if (nav.length > 0) {
        rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(nav));
      }
      return rows;
    };

    const successPayload = (
      chosen: { value: string; label: string },
      username: string,
      panel?: import("../../core/types.js").StructuredPanel
    ) => {
      const successPanel = panel ?? opts.successPanel?.(chosen, username);
      if (successPanel) {
        return {
          content: opts.prompt,
          embeds: [DiscordAdapter.buildEmbed(successPanel)],
          components: [],
        };
      }
      if (opts.panel) {
        const successEmbed = DiscordAdapter.buildEmbed(opts.panel).setColor(0x57f287);
        const newDesc = opts.panel.description
          ? `${opts.panel.description}\n\n✅ **${chosen.label}** (${username})`
          : `✅ **${chosen.label}** (${username})`;
        successEmbed.setDescription(newDesc.slice(0, 4096));
        return { content: opts.prompt, embeds: [successEmbed], components: [] };
      }
      return {
        content: `${opts.prompt ?? ""}\n✅ **${chosen.label}** (${username})`,
        embeds: [],
        components: [],
      };
    };

    const failurePayload = (
      chosen: { value: string; label: string },
      error: string,
      panel?: import("../../core/types.js").StructuredPanel
    ) => {
      if (panel) {
        return {
          content: opts.prompt,
          embeds: [DiscordAdapter.buildEmbed(panel)],
          components: [],
        };
      }
      const failEmbed = DiscordAdapter.buildEmbed(
        opts.panel ?? { color: 0xed4245, title: "Choice failed", fields: [] }
      ).setColor(0xed4245);
      failEmbed.setDescription(`❌ **${chosen.label}** — ${error}`.slice(0, 4096));
      return { content: opts.prompt, embeds: [failEmbed], components: [] };
    };

    const settlePick = async (
      interaction: MessageComponentInteraction | ModalSubmitInteraction,
      chosen: { value: string; label: string },
      username: string
    ): Promise<{ value: string; userId: string } | null> => {
      if (opts.commit) {
        const settled = await finalizeChoicePick({
          picked: chosen,
          username,
          successPanel: opts.successPanel,
          commit: opts.commit,
          showSuccess: async (panel) => {
            await msg.edit(successPayload(chosen, username, panel));
          },
          showFailure: async (error, panel) => {
            await msg.edit(failurePayload(chosen, error, panel));
          },
        });
        if (!settled.applied) return null;
        if (settled.error) {
          this.logger.warn({ error: settled.error }, "choice applied but confirmation update failed");
          await replyToInteraction(interaction, {
            content: `Your choice **${chosen.label}** was applied, but its confirmation could not be updated: ${settled.error}`,
            flags: MessageFlags.Ephemeral,
          }).catch(err => this.logger.warn({ err }, "applied choice warning could not be delivered"));
        }
        return { value: chosen.value, userId: interaction.user.id };
      }
      await msg.edit(successPayload(chosen, username));
      return { value: chosen.value, userId: interaction.user.id };
    };

    const msg = await ch.send({
      content: opts.prompt,
      embeds: buildEmbeds(0),
      components: buildComponents(0),
    });

    const filter = (i: MessageComponentInteraction) => {
      if (opts.authorizedUserIds && !opts.authorizedUserIds.has(i.user.id)) {
        replyToInteraction(i, {
          content: "This bot is not available to you.",
          flags: MessageFlags.Ephemeral,
        }).catch(() => {});
        return false;
      }
      return true;
    };

    const rejectPick = async (
      interaction: MessageComponentInteraction | ModalSubmitInteraction,
      reason: string
    ) => {
      await replyToInteraction(interaction, {
          content: `❌ ${reason}`,
          flags: MessageFlags.Ephemeral,
        })
        .catch(() => {});
    };

    let page = 0;
    const deadline = Date.now() + timeoutMs;
    try {
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("timeout");
        const interaction = await awaitAcknowledgedInteraction(() => msg.awaitMessageComponent({
          filter,
          time: remaining,
        }), evt => evt.customId === `${customId}:custom` && opts.allowCustom ? "modal" : "update");
        const cid = interaction.customId;

        if (cid === `${customId}:prev`) {
          page = Math.max(0, page - 1);
          await replyToInteraction(interaction, {
            embeds: buildEmbeds(page),
            components: buildComponents(page),
          });
          continue;
        }
        if (cid === `${customId}:next`) {
          page = Math.min(layout.pageCount - 1, page + 1);
          await replyToInteraction(interaction, {
            embeds: buildEmbeds(page),
            components: buildComponents(page),
          });
          continue;
        }
        if (cid === `${customId}:page`) {
          continue;
        }

        if (cid === `${customId}:custom` && opts.allowCustom) {
          const modal = new ModalBuilder()
            .setCustomId(`${customId}:modal`)
            .setTitle((opts.allowCustom.modalTitle ?? "Custom value").slice(0, 45))
            .addComponents(
              new ActionRowBuilder<TextInputBuilder>().addComponents(
                new TextInputBuilder()
                  .setCustomId(`${customId}:input`)
                  .setLabel((opts.allowCustom.inputLabel ?? "Value").slice(0, 45))
                  .setStyle(TextInputStyle.Short)
                  .setRequired(true)
                  .setMaxLength(400)
                  .setPlaceholder(
                    (opts.allowCustom.placeholder ?? "Type a value").slice(0, 100)
                  )
              )
            );
          await interaction.showModal(modal);
          const modalMs = Math.min(
            Math.max(1_000, deadline - Date.now()),
            5 * 60 * 1000
          );
          const submitted = await awaitAcknowledgedInteraction(() => interaction.awaitModalSubmit({
              filter: (m) =>
                m.customId === `${customId}:modal` &&
                m.user.id === interaction.user.id,
              time: modalMs,
            }), "update")
            .catch(ignoreCollectorTimeout);
          if (!submitted) continue;
          const raw = submitted.fields
            .getTextInputValue(`${customId}:input`)
            .trim();
          if (!raw) {
            await rejectPick(submitted, "Value was empty — pick again or retype.");
            continue;
          }
          const err = await opts.validate?.(raw);
          if (err) {
            await rejectPick(submitted, err);
            continue;
          }
          return await settlePick(
            submitted,
            { value: raw, label: raw },
            submitted.user.username
          );
        }

        let pickedIdx: number | undefined;
        if (interaction.componentType === ComponentType.Button) {
          const suffix = cid.split(":").pop() ?? "";
          pickedIdx = Number.parseInt(suffix, 10);
        } else if (interaction.componentType === ComponentType.StringSelect) {
          pickedIdx = Number.parseInt(interaction.values[0] ?? "", 10);
        }
        if (pickedIdx === undefined || Number.isNaN(pickedIdx)) {
          continue;
        }
        const chosen = choices[pickedIdx];
        if (!chosen) {
          if (opts.panel) {
            const errEmbed = DiscordAdapter.buildEmbed(opts.panel).setColor(0xed4245);
            errEmbed.setDescription("_Invalid choice._");
            await replyToInteraction(interaction, {
              content: opts.prompt,
              embeds: [errEmbed],
              components: [],
            });
          } else {
            await replyToInteraction(interaction, {
              content: `${opts.prompt ?? ""}\n_Invalid choice._`,
              components: [],
            });
          }
          return null;
        }
        const err = await opts.validate?.(chosen.value);
        if (err) {
          await rejectPick(interaction, err);
          continue;
        }
        return await settlePick(
          interaction,
          { value: chosen.value, label: chosen.label },
          interaction.user.username
        );
      }
    } catch (err) {
      const timedOut = (err as { code?: string })?.code === "InteractionCollectorError"
        || (err instanceof Error && err.message === "timeout");
      if (!timedOut) this.logger.warn({ err }, "choice picker failed");
      try {
        await msg.edit({
          content: `${opts.prompt ?? ""}\n${timedOut ? "⏱️ _Timed out._" : `❌ ${err instanceof Error ? err.message : String(err)}`}`,
          components: [],
        });
      } catch (replyError) {
        this.logger.warn({ err: replyError }, "choice picker result failed");
      }
      return null;
    }
  }

  async createThread(parent: ChannelRef, name: string): Promise<ChannelRef> {
    let ch = await this.client.channels.fetch(parent.id);
    if (!ch) throw new Error(`Channel ${parent.id} not found`);

    // If invoked from inside a thread, walk up to its parent.
    if (ch.isThread()) {
      const parentId = ch.parentId;
      if (!parentId) {
        throw new Error(`Thread ${parent.id} has no parent channel`);
      }
      const parentCh = await this.client.channels.fetch(parentId);
      if (!parentCh) {
        throw new Error(`Parent channel ${parentId} not found`);
      }
      ch = parentCh;
    }

    if (isObfuscatedChannel(ch)) {
      throw new Error(
        `Channel ${ch.id} is obfuscated (bot lacks VIEW_CHANNEL); cannot create a thread there`
      );
    }

    if (
      ch.type !== ChannelType.GuildText &&
      ch.type !== ChannelType.GuildAnnouncement
    ) {
      throw new Error(
        `Channel ${ch.id} (type ${ch.type}) does not support threads`
      );
    }

    const thread = await (ch as TextChannel).threads.create({
      name,
      autoArchiveDuration: 1440,
      type: ChannelType.PublicThread,
    });
    return {
      platform: PLATFORM,
      id: thread.id,
      parentId: ch.id,
    };
  }

  async renameThread(channel: ChannelRef, name: string): Promise<boolean> {
    try {
      const ch = await this.client.channels.fetch(channel.id);
      if (!ch?.isThread()) return false;
      await (ch as ThreadChannel).edit({ name: name.slice(0, 100) });
      return true;
    } catch (err) {
      this.logger.warn({ err, channelId: channel.id }, "renameThread failed");
      return false;
    }
  }

  async addThreadMember(channel: ChannelRef, userId: string): Promise<void> {
    try {
      const ch = await this.client.channels.fetch(channel.id);
      if (!ch?.isThread()) return;
      await (ch as ThreadChannel).members.add(userId);
    } catch (err) {
      this.logger.warn({ err, channelId: channel.id, userId }, "addThreadMember failed");
      throw err;
    }
  }

  async getThreadName(channel: ChannelRef): Promise<string | undefined> {
    try {
      const ch = await this.client.channels.fetch(channel.id);
      if (!ch?.isThread()) return undefined;
      // #52: never surface Discord's obfuscation sentinel as a real name.
      return visibleDiscordChannelName(ch as ThreadChannel);
    } catch {
      return undefined;
    }
  }

  /** Resolve a thread's parent without treating a channel's category as one. */
  async resolveChannel(channel: ChannelRef, options?: { fresh?: boolean }): Promise<ChannelRef> {
    const ch = options?.fresh
      ? await this.client.channels.fetch(channel.id, { force: true })
      : await this.client.channels.fetch(channel.id);
    if (!ch) throw new Error(`Discord channel ${channel.id} was not found`);
    return { platform: this.platform, id: ch.id,
      ...(ch.isThread() && ch.parentId ? { parentId: ch.parentId } : {}) };
  }

  /** Hidden channel names and failed lookups omit the display label. */
  async getChannelName(channelId: string): Promise<string | undefined> {
    try {
      const ch = await this.client.channels.fetch(channelId);
      if (!ch) return undefined;
      return visibleDiscordChannelName(ch as unknown as ChannelVisibilityInput);
    } catch {
      return undefined;
    }
  }

  async fetchThreadMessages(
    channel: ChannelRef
  ): Promise<Array<{ authorIsBot: boolean; text: string; authorName?: string }>> {
    const ch = await this.fetchSendableChannel(channel.id);
    if (!ch.isThread()) throw new Error("Channel is not a thread.");

    const messages: Array<{ authorIsBot: boolean; text: string; authorName?: string }> = [];
    let lastId: string | undefined;

    while (true) {
      const options: { limit: number; before?: string } = { limit: 100 };
      if (lastId) options.before = lastId;

      const chunk = await ch.messages.fetch(options);
      if (chunk.size === 0) break;

      for (const msg of chunk.values()) {
        if (msg.type !== MessageType.Default && msg.type !== MessageType.Reply) continue;
        if (!msg.content?.trim() && msg.attachments.size === 0) continue;

        // Skip bot messages that are status cards / panels. These are embed-
        // only messages (or embed + minimal content) that show operational info
        // (model, context usage, timing) — useless noise for Compact from Thread.
        if (!this.isPersonAuthor(msg.author) && msg.embeds.length > 0 && !msg.content?.trim()) continue;

        let text = msg.content ?? "";
        if (msg.attachments.size > 0) {
          const names = msg.attachments.map((a: any) => a.name).join(", ");
          text += ` [Attachments: ${names}]`;
        }

        messages.push({
          authorIsBot: !this.isPersonAuthor(msg.author),
          text: text.trim(),
          ...(this.isPersonAuthor(msg.author) ? { authorName: this.resolveAuthorName(msg) } : {}),
        });
      }

      lastId = chunk.last()?.id;
    }

    return messages.reverse();
  }

  async fetchMessagePage(
    threadId: string,
    request: MessagePageRequest
  ): Promise<MessagePage> {
    const ch = await this.fetchSendableChannel(threadId);
    if (!ch.isThread()) throw new Error("Channel is not a thread.");
    const options: {
      limit: number;
      around?: string;
      before?: string;
      after?: string;
    } = {
      limit: Math.max(1, Math.min(100, Math.floor(request.limit))),
      ...(request.around ? { around: request.around } : {}),
      ...(request.before ? { before: request.before } : {}),
      ...(request.after ? { after: request.after } : {}),
    };
    const chunk = await ch.messages.fetch(options);
    const messages: MessagePageItem[] = [];
    // Raw-page facts, recorded BEFORE any content filtering (#278). Discord
    // ships pages newest→oldest, but the pagination cursor must not depend on
    // that: take the genuine minimum so a reordered or partially cached page
    // still advances correctly.
    let rawCount = 0;
    let oldestRawId: string | null = null;
    let oldestRawTimestampMs: number | null = null;
    for (const msg of chunk.values()) {
      rawCount += 1;
      if (
        oldestRawTimestampMs === null ||
        msg.createdTimestamp < oldestRawTimestampMs ||
        (msg.createdTimestamp === oldestRawTimestampMs && isOlderSnowflake(msg.id, oldestRawId))
      ) {
        oldestRawId = msg.id;
        oldestRawTimestampMs = msg.createdTimestamp;
      }
      // Content filtering: system rows (joins, pins, thread-started) are never
      // conversation. Dropping them here is intentional and stays intentional —
      // it just no longer decides pagination.
      if (msg.type !== MessageType.Default && msg.type !== MessageType.Reply) continue;
      const attachmentNames = msg.attachments.map((attachment) => attachment.name);
      const embedText = msg.embeds
        .flatMap((embed) => [
          embed.author?.name,
          embed.title,
          embed.description,
          ...embed.fields.flatMap((field) => [field.name, field.value]),
          embed.footer?.text,
        ])
        .filter((value): value is string => Boolean(value))
        .join("\n")
        .trim();
      messages.push({
        messageId: msg.id,
        ...discordMessageLink(ch.guildId, threadId, msg.id),
        timestampMs: msg.createdTimestamp,
        ...(msg.editedTimestamp != null ? { editedTimestampMs: msg.editedTimestamp } : {}),
        authorId: msg.author.id,
        authorName: this.resolveAuthorName(msg),
        authorType: this.isPersonAuthor(msg.author) ? "human" : "bot",
        content: msg.content?.trim() || embedText,
        attachmentNames,
        hasEmbeds: msg.embeds.length > 0,
        hasComponents: msg.components.length > 0,
        ...(msg.embeds.length ? { embeds: msg.embeds.map(embed => ({
          title: embed.title, description: embed.description,
          fields: embed.fields.map(({ name, value }) => ({ name, value })),
        })) } : {}),
      });
    }
    return { messages, rawCount, oldestRawId, oldestRawTimestampMs };
  }

  async getThreadLiveState(
    channel: ChannelRef
  ): Promise<{ locked: boolean; archived: boolean } | undefined> {
    try {
      // This method is the authoritative existence check for threads(). A
      // cache-first fetch can return a ThreadChannel after its Discord thread
      // was deleted while the gateway event was missed, leaving a dead session
      // looking addressable indefinitely. Force REST so Unknown Channel is
      // observed even when Discord.js still holds a stale cache entry.
      const ch = await this.client.channels.fetch(channel.id, { force: true });
      if (!ch) return undefined; // gone
      // Obfuscated = bot lacks VIEW_CHANNEL. Treat as locked (do not post);
      // do not treat as deleted (would drop schedules).
      if (isObfuscatedChannel(ch)) return { locked: true, archived: false };
      if (ch.isThread()) return { locked: ch.locked ?? false, archived: ch.archived ?? false };
      if (ch.isTextBased()) return { locked: false, archived: false }; // plain channel — always postable
      return undefined; // not a postable channel
    } catch (err) {
      // 10003 = Unknown Channel → confirmed deleted. Anything else is transient;
      // rethrow so the caller skips this run rather than dropping the schedule.
      if ((err as { code?: number })?.code === 10003) {
        this.logger.warn({ err, channel: channel.id }, "Discord thread lookup: Unknown Channel");
        return undefined;
      }
      throw err;
    }
  }

  async fetchThreadMessagesTimed(
    channel: ChannelRef,
    opts?: { fromTs?: number; toTs?: number }
  ): Promise<Array<{ ts: number; authorIsBot: boolean; text: string; authorName?: string }>> {
    const ch = await this.fetchSendableChannel(channel.id);
    if (!ch.isThread()) throw new Error("Channel is not a thread.");
    const from = opts?.fromTs ?? -Infinity;
    const to = opts?.toTs ?? Infinity;

    const messages: Array<{ ts: number; authorIsBot: boolean; text: string; authorName?: string }> = [];
    let lastId: string | undefined;

    while (true) {
      const options: { limit: number; before?: string } = { limit: 100 };
      if (lastId) options.before = lastId;

      const chunk = await ch.messages.fetch(options);
      if (chunk.size === 0) break;

      let allOlderThanFrom = true;
      for (const msg of chunk.values()) {
        const ts = msg.createdTimestamp;
        if (ts >= from) allOlderThanFrom = false;
        if (msg.type !== MessageType.Default && msg.type !== MessageType.Reply) continue;
        if (!msg.content?.trim() && msg.attachments.size === 0) continue;
        if (ts < from || ts > to) continue;

        let text = msg.content ?? "";
        if (msg.attachments.size > 0) {
          const names = msg.attachments.map((a: any) => a.name).join(", ");
          text += ` [Attachments: ${names}]`;
        }
        messages.push({
          ts,
          authorIsBot: !this.isPersonAuthor(msg.author),
          text: text.trim(),
          ...(this.isPersonAuthor(msg.author) ? { authorName: this.resolveAuthorName(msg) } : {}),
        });
      }

      // We page backwards (newest→oldest). Once an entire page is older than the
      // lower bound, everything further back is too — stop paginating.
      if (allOlderThanFrom) break;
      lastId = chunk.last()?.id;
    }

    return messages.sort((a, b) => a.ts - b.ts);
  }

  async sendPanel(
    channel: ChannelRef,
    panel: StructuredPanel,
    delivery?: DeliveryNonceOptions
  ): Promise<MessageRef> {
    const ch = await this.fetchSendableChannel(channel.id);
    const embed = DiscordAdapter.buildEmbed(panel);
    const components = DiscordAdapter.buildActionRows(panel.actions);
    const files = (panel.files ?? []).map(
      (f) => new AttachmentBuilder(f.data, { name: f.filename })
    );
    const sent = await ch.send({
      embeds: [embed],
      ...(components.length > 0 ? { components } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(delivery ?? {}),
      ...(delivery?.silent ? { flags: MessageFlags.SuppressNotifications, allowedMentions: { parse: [] } } : {}),
    });
    return { channel, id: sent.id, ...discordMessageLink(ch.guildId, channel.id, sent.id) };
  }

  async sendVoiceConsolePanel(
    voiceChannelId: string,
    panel: VoiceConsolePanelSpec
  ): Promise<MessageRef> {
    const channel: ChannelRef = { platform: PLATFORM, id: voiceChannelId };
    const ch = await this.fetchSendableChannel(voiceChannelId);
    const sent = await ch.send({
      embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
      components: DiscordAdapter.buildVoiceConsoleRows(panel.components),
      allowedMentions: { parse: [] },
    });
    return { channel, id: sent.id, ...discordMessageLink(ch.guildId, channel.id, sent.id) };
  }

  async editVoiceConsolePanel(
    message: MessageRef,
    panel: VoiceConsolePanelSpec
  ): Promise<void> {
    const ch = await this.fetchSendableChannel(message.channel.id);
    const msg = await ch.messages.fetch(message.id);
    await msg.edit({
      content: "",
      embeds: [DiscordAdapter.buildVoiceConsoleEmbed(panel)],
      components: DiscordAdapter.buildVoiceConsoleRows(panel.components),
      allowedMentions: { parse: [] },
    });
  }

  async voiceConsoleMessageExists(voiceChannelId: string, messageId: string): Promise<boolean> {
    try {
      const ch = await this.fetchSendableChannel(voiceChannelId);
      await ch.messages.fetch(messageId);
      return true;
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code === 10008 || code === 10003) return false;
      throw err;
    }
  }

  /** Discord holds some edits for a long time; the message's age says whether that is why. */
  private logSlowEdit(message: MessageRef, startedAt: number): void {
    const durationMs = Date.now() - startedAt;
    if (durationMs <= SLOW_EDIT_MS) return;
    const ageMs = discordMessageAgeMs(message.id, startedAt);
    this.logger.info({ channelId: message.channel.id, messageId: message.id, durationMs,
      ...(ageMs === undefined ? {} : { ageSeconds: Math.round(ageMs / 1000) }) }, "slow message edit");
  }

  /**
   * True when the edit was put off. A running card over an hour old is written
   * at most once a minute unless its state changes; the latest panel wins.
   */
  private deferOldCardEdit(message: MessageRef, panel: StructuredPanel): boolean {
    const held = this.oldCardEdits.get(message.id);
    clearTimeout(held?.timer);
    const state = panel.status?.state;
    if (!state || terminalCardState(state) || (discordMessageAgeMs(message.id) ?? 0) < OLD_CARD_AGE_MS) {
      this.oldCardEdits.delete(message.id);
      return false;
    }
    const wait = held?.state === state ? held.sentAt + OLD_CARD_EDIT_SPACING_MS - Date.now() : 0;
    if (wait <= 0) {
      this.oldCardEdits.set(message.id, { sentAt: Date.now(), state });
      return false;
    }
    held!.timer = setTimeout(() => {
      held!.sentAt = Date.now();
      void this.writePanel(message, panel).catch((err) =>
        this.logger.warn({ err, channelId: message.channel.id, messageId: message.id }, "old status card edit failed"));
    }, wait);
    held!.timer.unref?.();
    return true;
  }

  async editPanel(
    message: MessageRef,
    panel: StructuredPanel
  ): Promise<void> {
    if (!this.deferOldCardEdit(message, panel)) await this.writePanel(message, panel);
  }

  private async writePanel(message: MessageRef, panel: StructuredPanel): Promise<void> {
    const sequence = panel.status ? ++this.statusEditSequence : undefined;
    const terminal = panel.status?.state === "Done" || panel.status?.state === "Failed" || panel.status?.state === "Interrupted"
      ? { sequence, channelId: message.channel.id, messageId: message.id, targetState: panel.status.state }
      : undefined;
    if (terminal) this.logger.info(terminal, "status card terminal PATCH intent");
    try {
      const ch = await this.fetchSendableChannel(message.channel.id);
      const embed = DiscordAdapter.buildEmbed(panel);
      const payload: {
        content: string;
        embeds: EmbedBuilder[];
        components?: ReturnType<typeof DiscordAdapter.buildActionRows>;
        files?: AttachmentBuilder[];
        attachments?: [];
      } = {
        content: "",
        embeds: [embed],
      };
      if (panel.actions !== undefined) {
        payload.components = DiscordAdapter.buildActionRows(panel.actions);
      }
      if (panel.files !== undefined) {
        payload.files = panel.files.map((f) => new AttachmentBuilder(f.data, { name: f.filename }));
        payload.attachments = [];
      }
      const startedAt = Date.now();
      const ack = await ch.messages.edit(message.id, payload)
        .finally(() => this.logSlowEdit(message, startedAt));
      if (terminal) {
        this.logger.info({ ...terminal, ack: {
          messageId: ack.id, channelId: ack.channelId, editedTimestamp: ack.editedTimestamp,
          stateLabel: ack.embeds[0]?.title ?? ack.embeds[0]?.author?.name ?? null,
          color: ack.embeds[0]?.color ?? null,
        } }, "status card terminal PATCH acknowledged");
      }
    } catch (err) {
      // A state that never landed must not hold its retry.
      const held = this.oldCardEdits.get(message.id);
      if (held) held.state = undefined;
      if (terminal) this.logger.warn({ ...terminal, err }, "status card terminal PATCH failed");
      throw err;
    }
  }

  async sendLayout(
    channel: ChannelRef,
    layout: import("../../core/types.js").StructuredLayout
  ): Promise<MessageRef> {
    const ch = await this.fetchSendableChannel(channel.id);
    const sent = await ch.send({
      flags: MessageFlags.IsComponentsV2,
      components: [
        DiscordAdapter.buildContainer(layout),
        ...DiscordAdapter.buildActionRows(layout.actions),
      ],
    });
    return { channel, id: sent.id, ...discordMessageLink(ch.guildId, channel.id, sent.id) };
  }

  async editLayout(
    message: MessageRef,
    layout: import("../../core/types.js").StructuredLayout
  ): Promise<void> {
    const ch = await this.fetchSendableChannel(message.channel.id);
    const msg = await ch.messages.fetch(message.id);
    await msg.edit({
      flags: MessageFlags.IsComponentsV2,
      content: "",
      embeds: [],
      components: [
        DiscordAdapter.buildContainer(layout),
        ...DiscordAdapter.buildActionRows(layout.actions),
      ],
    });
  }

  async deleteMessage(message: MessageRef): Promise<void> {
    const ch = await this.fetchSendableChannel(message.channel.id);
    const msg = await ch.messages.fetch(message.id);
    await msg.delete();
  }

  async reusePinnedMessage(channel: ChannelRef, saved?: MessageRef): Promise<MessageRef | undefined> {
    const ch = await this.fetchSendableChannel(channel.id);
    const pins: Message[] = [];
    let before: number | undefined;
    for (;;) {
      const page = await ch.messages.fetchPins({ limit: 50, before, cache: false });
      pins.push(...page.items.map(item => item.message));
      if (!page.hasMore) break;
      before = page.items.at(-1)!.pinnedTimestamp;
    }
    const own = pins.filter(message => message.author.id === this.client.user!.id);
    let current = own.find(message => message.id === saved?.id);
    if (!current && saved) {
      try {
        const message = await ch.messages.fetch(saved.id);
        if (message.author.id === this.client.user!.id) current = message;
      } catch (err) {
        if ((err as { code?: number })?.code !== 10008) throw err;
      }
    }
    current ??= own.sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0];
    for (const stale of own) {
      if (stale.id === current?.id) continue;
      try {
        await stale.delete();
      } catch (err) {
        if ((err as { code?: number })?.code === 10008) continue;
        // Failed deletes remain pinned, so the next refresh finds them again.
        this.logger.warn({ err, channelId: channel.id, messageId: stale.id }, "failed to delete superseded pinned card");
      }
    }
    return current ? { channel, id: current.id, ...discordMessageLink(ch.guildId, channel.id, current.id) } : undefined;
  }

  async bumpThread(channel: ChannelRef): Promise<void> {
    const ch = await this.fetchSendableChannel(channel.id);
    const sent = await ch.send({
      content: "\u200B",
      flags: MessageFlags.SuppressNotifications,
      allowedMentions: { parse: [] },
    });
    await sent.delete();
  }

  async pinMessage(message: MessageRef): Promise<void> {
    const ch = await this.fetchSendableChannel(message.channel.id);
    const msg = await ch.messages.fetch(message.id);
    if (msg.pinned) return;
    await msg.pin();
    // Pin emits a system "pinned a message" notice; the status thread is
    // meant to hold only the card, so drop that extra message.
    try {
      const recent = await ch.messages.fetch({ limit: 5 });
      const notice = recent.find((m) => m.type === MessageType.ChannelPinnedMessage);
      if (notice) await notice.delete();
    } catch (err) {
      this.logger.warn({ err }, "failed to delete pin notice");
    }
  }

  async unpinMessage(message: MessageRef): Promise<void> {
    const ch = await this.fetchSendableChannel(message.channel.id);
    const msg = await ch.messages.fetch(message.id);
    await msg.unpin();
  }

  private static buttonStyle(style: PanelButton["style"]): ButtonStyle {
    switch (style) {
      case "primary":
        return ButtonStyle.Primary;
      case "success":
        return ButtonStyle.Success;
      case "danger":
        return ButtonStyle.Danger;
      default:
        return ButtonStyle.Secondary;
    }
  }

  private static buildActionRows(
    actions: PanelButton[][] | undefined
  ): ActionRowBuilder<ButtonBuilder>[] {
    if (!actions || actions.length === 0) return [];
    return actions.slice(0, 5).map((row) => {
      const built = new ActionRowBuilder<ButtonBuilder>();
      for (const btn of row.slice(0, 5)) {
        const b = new ButtonBuilder()
          .setCustomId(btn.customId.slice(0, 100))
          .setLabel(btn.label.slice(0, 80))
          .setStyle(DiscordAdapter.buttonStyle(btn.style));
        if (btn.disabled) b.setDisabled(true);
        if (btn.emoji) b.setEmoji(btn.emoji);
        built.addComponents(b);
      }
      return built;
    });
  }

  static buildVoiceConsoleEmbed(panel: VoiceConsolePanelSpec): EmbedBuilder {
    const embed = new EmbedBuilder().setColor(panel.color).setTitle(panel.title);
    if (panel.description !== undefined) embed.setDescription(panel.description);
    if (panel.fields.length > 0) {
      embed.addFields(panel.fields.map((field) => ({
        name: field.name,
        value: field.value,
        ...(field.inline !== undefined ? { inline: field.inline } : {}),
      })));
    }
    if (panel.footer !== undefined) embed.setFooter({ text: panel.footer });
    return embed;
  }

  static buildVoiceConsoleRows(
    rows: ReadonlyArray<VoiceConsoleComponentRow>
  ): Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>> {
    return rows.map((row) => {
      const first = row.components[0];
      if (first?.kind === "select") {
        const built = new ActionRowBuilder<StringSelectMenuBuilder>();
        for (const component of row.components) {
          if (component.kind !== "select") throw new Error("Voice Console component row is mixed");
          built.addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(component.customId)
              .setPlaceholder(component.placeholder)
              .setMinValues(component.minValues)
              .setMaxValues(component.maxValues)
              .setDisabled(component.disabled ?? false)
              .addOptions(component.options.map((option) => ({
                label: option.label,
                value: option.value,
                ...(option.description !== undefined ? { description: option.description } : {}),
                ...(option.default !== undefined ? { default: option.default } : {}),
              })))
          );
        }
        return built;
      }
      const built = new ActionRowBuilder<ButtonBuilder>();
      for (const component of row.components) {
        if (component.kind !== "button") throw new Error("Voice Console component row is mixed");
        built.addComponents(
          new ButtonBuilder()
            .setCustomId(component.customId)
            .setLabel(component.label)
            .setStyle(DiscordAdapter.voiceConsoleButtonStyle(component.style))
            .setDisabled(component.disabled ?? false)
        );
      }
      return built;
    });
  }

  private static voiceConsoleButtonStyle(
    style: "primary" | "secondary" | "success" | "danger"
  ): ButtonStyle {
    switch (style) {
      case "primary": return ButtonStyle.Primary;
      case "success": return ButtonStyle.Success;
      case "danger": return ButtonStyle.Danger;
      case "secondary": return ButtonStyle.Secondary;
    }
  }

  private async handlePersistentComponent(
    interaction: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction
  ): Promise<void> {
    if (!this.componentHandler) return;
    const acknowledgement = acknowledgeComponentInteraction(interaction, this.componentAcknowledgement);
    const isButton = interaction.isButton();
    const isModal = interaction.isModalSubmit();
    const isSelect = interaction.isStringSelectMenu();

    const channelId = interaction.channelId ?? "";
    const ch = interaction.channel as { parentId?: string | null } | null;
    const parentId = ch?.parentId ?? undefined;
    const messageId = interaction.message?.id ?? "";

    const fields: Record<string, string> = {};
    if (isModal) {
      for (const [id] of interaction.fields.fields) {
        try {
          fields[id] = interaction.fields.getTextInputValue(id);
        } catch {
          /* optional field */
        }
      }
    }

    const evt: ComponentEvent = {
      cardReply: browserReplyFromInteraction(interaction),
      interactionId: interaction.id,
      customId: interaction.customId,
      userId: interaction.user.id,
      userName: interaction.user.displayName ?? interaction.user.username,
      channel: {
        platform: PLATFORM,
        id: channelId,
        ...(parentId ? { parentId } : {}),
      },
      messageId,
      kind: isModal ? "modal" : isSelect ? "select" : "button",
      ...(isSelect ? { values: [...interaction.values] } : {}),
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
      replyEphemeral: async (text: string) => {
        await replyToInteraction(interaction, { content: text, flags: MessageFlags.Ephemeral });
      },
      followUpEphemeral: async (text: string) => {
        await replyToInteraction(interaction, { content: text, flags: MessageFlags.Ephemeral }, { followUp: true });
      },
      editReplyEphemeral: async (text: string) => {
        await replyToInteraction(interaction, { content: text, flags: MessageFlags.Ephemeral });
      },
      replyEphemeralView: async (view) => {
        return replyToInteraction(interaction, {
          embeds: view.embeds as EmbedBuilder[],
          ...(view.components
            ? { components: view.components as ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] }
            : {}),
          flags: MessageFlags.Ephemeral,
        }, { fetchReply: true });
      },
      updateEphemeralView: async (view) => {
        if (interaction.isModalSubmit()) throw new Error("modal submit cannot update a component view");
        const payload = {
          embeds: view.embeds as EmbedBuilder[],
          ...(view.components
            ? { components: view.components as ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] }
            : {}),
        };
        await replyToInteraction(interaction, payload);
      },
      followUpEphemeralFile: async (file) => {
        await replyToInteraction(interaction, {
          files: [new AttachmentBuilder(file.data, { name: file.filename })],
          flags: MessageFlags.Ephemeral,
        }, { followUp: true });
      },
      showModal: async (opts) => {
        if (!interaction.isButton() && !interaction.isStringSelectMenu()) {
          throw new Error("showModal is only valid on a message component interaction");
        }
        const modal = new ModalBuilder()
          .setCustomId(opts.customId.slice(0, 100))
          .setTitle(opts.title.slice(0, 45));
        for (const input of opts.inputs.slice(0, 5)) {
          const ti = new TextInputBuilder()
            .setCustomId(input.id.slice(0, 100))
            .setLabel(input.label.slice(0, 45))
            .setStyle(input.style === "short" ? TextInputStyle.Short : TextInputStyle.Paragraph)
            .setRequired(input.required ?? false);
          if (input.maxLength) ti.setMaxLength(Math.min(input.maxLength, 4000));
          if (input.placeholder) ti.setPlaceholder(input.placeholder.slice(0, 100));
          if (input.value) ti.setValue(input.value.slice(0, input.maxLength ?? 4000));
          modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(ti));
        }
        await interaction.showModal(modal);
      },
    };
    discordComponentInteractions.set(evt, interaction);
    try { await runAcknowledged(acknowledgement, async () => { await this.componentHandler!(evt); }); }
    catch (err) {
      this.logger.error({ err, customId: interaction.customId }, "component handler failed");
      await replyToInteraction(interaction, { content: `Could not complete this action: ${err instanceof Error ? err.message : String(err)}`, flags: MessageFlags.Ephemeral });
    }
  }

  async sendChoiceCard(channel: ChannelRef, card: ChoiceCardPost): Promise<MessageRef> {
    const ch = await this.fetchSendableChannel(channel.id);
    const embed = DiscordAdapter.buildEmbed(card.panel);
    const components = DiscordAdapter.buildChoiceComponents(card);
    const chunks = choiceBodyChunks(card.options);
    for (const content of chunks.slice(0, -1)) await ch.send({ content });
    const sent = await ch.send({ ...(chunks.length ? { content: chunks.at(-1) } : {}), embeds: [embed], components });
    return { channel, id: sent.id, ...discordMessageLink(ch.guildId, channel.id, sent.id) };
  }

  async editChoiceCard(message: MessageRef, card: ChoiceCardPost): Promise<void> {
    const ch = await this.fetchSendableChannel(message.channel.id);
    const msg = await ch.messages.fetch(message.id);
    const embed = DiscordAdapter.buildEmbed(card.panel);
    const components = DiscordAdapter.buildChoiceComponents(card);
    await msg.edit({ content: choiceBodyChunks(card.options).at(-1) ?? "", embeds: [embed], components });
  }

  async sendElicitationCard(
    channel: ChannelRef,
    card: ElicitationCardPost
  ): Promise<MessageRef> {
    const ch = await this.fetchSendableChannel(channel.id);
    const chunks = choiceBodyChunks(card.choiceOptions ?? [], true);
    for (const content of chunks.slice(0, -1)) await ch.send({ content, allowedMentions: { parse: [] } });
    const sent = await ch.send({
      ...(chunks.length ? { content: chunks.at(-1) } : {}),
      embeds: [DiscordAdapter.buildEmbed(card.panel)],
      components: DiscordAdapter.buildElicitationComponents(card),
      allowedMentions: { parse: [] },
    });
    return { channel, id: sent.id, ...discordMessageLink(ch.guildId, channel.id, sent.id) };
  }

  async editElicitationCard(message: MessageRef, card: ElicitationCardPost): Promise<void> {
    const ch = await this.fetchSendableChannel(message.channel.id);
    const msg = await ch.messages.fetch(message.id);
    await msg.edit({
      content: choiceBodyChunks(card.choiceOptions ?? [], true).at(-1) ?? "",
      embeds: [DiscordAdapter.buildEmbed(card.panel)],
      components: DiscordAdapter.buildElicitationComponents(card),
      allowedMentions: { parse: [] },
    });
  }

  private static buildElicitationComponents(
    card: ElicitationCardPost
  ): ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] {
    const rows: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] = [];
    if (card.select) {
      const select = new StringSelectMenuBuilder()
        .setCustomId(card.select.customId.slice(0, 100))
        .setPlaceholder(card.select.placeholder.slice(0, 150))
        .setMinValues(Math.max(0, Math.min(card.select.min, card.select.options.length)))
        .setMaxValues(Math.max(1, Math.min(card.select.max, card.select.options.length)))
        .setDisabled(card.select.disabled ?? false)
        .addOptions(
          card.select.options.slice(0, 25).map((option, index) => ({
            ...describeChoiceOption(option.label, index, !!card.choiceOptions?.length, DISCORD_SELECT_LABEL_MAX),
            value: option.value,
            ...(option.description ? {
              description: describeChoiceOption(option.description, index, false, DISCORD_SELECT_LABEL_MAX).label,
            } : {}),
          }))
        );
      rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select));
    }
    if (card.buttons?.length) {
      const row = new ActionRowBuilder<ButtonBuilder>();
      for (const button of card.buttons.slice(0, 5)) {
        const action = button.customId ? parseElicitationCustomId(button.customId) : null;
        const built = new ButtonBuilder()
          .setLabel(describeChoiceOption(
            button.label, action?.kind === "choice" ? action.index : 0,
            action?.kind === "choice", DISCORD_BUTTON_LABEL_MAX
          ).label)
          .setStyle(
            button.style === "link"
              ? ButtonStyle.Link
              : DiscordAdapter.buttonStyle(button.style)
          )
          .setDisabled(button.disabled ?? false);
        if (button.style === "link") {
          if (!button.url) throw new Error("elicitation link button requires a URL");
          built.setURL(button.url);
        } else {
          if (!button.customId) throw new Error("elicitation action requires a custom id");
          built.setCustomId(button.customId.slice(0, 100));
        }
        row.addComponents(built);
      }
      rows.push(row);
    }
    return rows;
  }

  private static buildChoiceComponents(
    card: ChoiceCardPost
  ): ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] {
    return buildChoiceCardComponents(card);
  }

  private async handleChoiceInteraction(
    interaction: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction
  ): Promise<void> {
    if (!this.choiceHandler) return;
    const acknowledgement = acknowledgeComponentInteraction(interaction, this.choiceAcknowledgement);
    const channelId = interaction.channelId ?? "";
    const ch = interaction.channel as { parentId?: string | null } | null;
    const parentId = ch?.parentId ?? undefined;
    const messageId = interaction.message?.id ?? "";
    const kind: ChoiceInteraction["kind"] = interaction.isModalSubmit()
      ? "modal"
      : interaction.isStringSelectMenu()
        ? "select"
        : "button";
    const fields: Record<string, string> = {};
    if (interaction.isModalSubmit()) {
      try {
        fields.payload = interaction.fields.getTextInputValue("payload");
      } catch {
        /* empty */
      }
    }
    const values = interaction.isStringSelectMenu() ? [...interaction.values] : undefined;
    const evt: ChoiceInteraction = {
      customId: interaction.customId,
      userId: interaction.user.id,
      userName: interaction.user.displayName ?? interaction.user.username,
      channel: {
        platform: PLATFORM,
        id: channelId,
        ...(parentId ? { parentId } : {}),
      },
      messageId,
      kind,
      ...(values ? { values } : {}),
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
      replyEphemeral: async (text: string) => {
        await replyToInteraction(interaction, { content: text, flags: MessageFlags.Ephemeral });
      },
      followUpEphemeral: async (text: string) => {
        await replyToInteraction(interaction, { content: text, flags: MessageFlags.Ephemeral }, { followUp: true });
      },
      showModal: async (opts) => {
        if (!interaction.isButton() && !interaction.isStringSelectMenu()) {
          throw new Error("showModal is only valid on a component click");
        }
        const modal = new ModalBuilder()
          .setCustomId(opts.customId.slice(0, 100))
          .setTitle(opts.title.slice(0, 45));
        const input = new TextInputBuilder()
          .setCustomId("payload")
          .setLabel(opts.label.slice(0, 45))
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setMaxLength(Math.min(opts.maxLength ?? CHOICE_CUSTOM_TEXT_MAX, CHOICE_CUSTOM_TEXT_MAX));
        modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
        await interaction.showModal(modal);
      },
    };
    try { await runAcknowledged(acknowledgement, async () => { await this.choiceHandler!(evt); }); }
    catch (err) {
      this.logger.error({ err, customId: interaction.customId }, "choice handler failed");
      await replyToInteraction(interaction, { content: `Could not complete this choice: ${err instanceof Error ? err.message : String(err)}`, flags: MessageFlags.Ephemeral });
    }
  }

  private static buildEmbed(
    input: StructuredPanel
  ): EmbedBuilder {
    // One grapheme-safe pass enforces every per-part cap AND the aggregate
    // 6000-char embed budget, so a card carrying prompt excerpts + provenance
    // (#153/#154/#155) can never 400 the whole post or cut an emoji in half.
    const panel = clampPanelForDiscord(input);
    const embed = new EmbedBuilder()
      .setColor(panel.color);
    if (panel.title) {
      embed.setTitle(panel.title);
    }
    if (panel.author) {
      embed.setAuthor({
        name: panel.author,
        ...(panel.authorIconURL ? { iconURL: panel.authorIconURL } : {}),
      });
    }
    if (panel.description) {
      embed.setDescription(panel.description);
    }
    for (const f of panel.fields) {
      embed.addFields({
        name: f.name,
        value: f.value || "\u200B",
        inline: f.inline ?? false,
      });
    }
    if (panel.footer) {
      embed.setFooter({ text: panel.footer });
    }
    if (panel.imageUrl) {
      embed.setImage(panel.imageUrl);
    }
    return embed;
  }

  static buildContainer(
    layout: import("../../core/types.js").StructuredLayout
  ): ContainerBuilder {
    const container = new ContainerBuilder();
    if (layout.color != null) container.setAccentColor(layout.color);
    for (const block of layout.blocks) {
      if (block.kind === "separator") {
        const spacing =
          block.spacing === "large" ? SeparatorSpacingSize.Large : SeparatorSpacingSize.Small;
        container.addSeparatorComponents(
          new SeparatorBuilder().setDivider(block.divider !== false).setSpacing(spacing)
        );
      } else {
        const content = block.content.trim() || "\u200B";
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(content.slice(0, 4000)));
      }
    }
    return container;
  }

  // --- internals ---

  private wire(): void {
    this.client.on(Events.MessageCreate, (msg) => {
      this.handleMessage(msg).catch((err) => {
        this.logger.error({ err }, "message handler crashed");
      });
    });
    this.client.on(Events.InteractionCreate, (interaction) => {
      // Autocomplete is a parallel branch — checked first so it can never
      // fall through into chat-input / button / modal routing (#93).
      switch (classifyDiscordInteraction(interaction, this.pluginComponents)) {
        case "autocomplete":
          this.handleAutocomplete(interaction as AutocompleteInteraction).catch((err) => {
            this.logger.error({ err }, "autocomplete handler crashed");
          });
          return;
        case "slash":
          this.handleSlash(interaction as ChatInputCommandInteraction).catch((err) => {
            this.logger.error({ err }, "slash handler crashed");
          });
          return;
        case "plugin-component":
        case "config-edit":
          this.handlePersistentComponent(
            interaction as ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction
          ).catch((err) => {
            this.logger.error({ err }, "config-editor component handler crashed");
          });
          return;
        case "choice":
          this.handleChoiceInteraction(
            interaction as ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction
          ).catch((err) => {
            this.logger.error({ err }, "choice-card interaction handler crashed");
          });
          return;
        case "elicitation":
          this.handlePersistentComponent(
            interaction as ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction
          ).catch((err) => {
            this.logger.error({ err }, "elicitation component handler crashed");
          });
          return;
        default:
          return;
      }
    });
    this.client.on(Events.ThreadDelete, (thread) => {
      void Promise.resolve(this.threadDeleteHandler?.(thread.id)).catch((err) => {
        this.logger.error({ err }, "thread-delete handler crashed");
      });
    });
  }

  /** Resolve a message author's display name for speaker identity (issue #57 D5). */
  private resolveAuthorName(msg: Message): string {
    return resolveDiscordSpeakerName(
      {
        userId: msg.author.id,
        nickname: msg.member?.displayName ?? null,
        globalName: msg.author.globalName ?? null,
        username: msg.author.username,
      },
      this.config.DISCORD_USER_NAMES
    );
  }

  private async handleMessage(msg: Message): Promise<void> {
    if (!this.messageHandler) return;
    if (!this.isPersonAuthor(msg.author)) return;
    if (msg.type !== MessageType.Default && msg.type !== MessageType.Reply) return;
    if (!this.config.DISCORD_ALLOWED_USER_IDS.has(msg.author.id)) return;
    if (!msg.channel.isThread()) return;

    const thread = msg.channel as ThreadChannel;
    // #52: Gateway still delivers channels the bot cannot view, with name
    // `___hidden___` and CHANNEL_OBFUSCATED. Do not bind a session on those.
    if (isObfuscatedChannel(thread)) return;
    if (thread.parent && isObfuscatedChannel(thread.parent)) return;

    // If parent isn't accessible / not text, ignore.
    const parentId = thread.parentId ?? undefined;

    // Channel gate: the static env allowlist OR a DB-backed activation row (#22).
    // The env path is unchanged; an enabled active_projects row (keyed on the
    // parent channel) makes a channel respond at runtime without a redeploy.
    const allowedChannels = this.config.DISCORD_ALLOWED_CHANNEL_IDS;
    const envAllows = !allowedChannels || (!!parentId && allowedChannels.has(parentId));
    const dbAllows = !!parentId && (this.activeChannelCheck?.(parentId) ?? false);
    if (!envAllows && !dbAllows) return;

    // #80: detached threads stay in a seam-enabled channel but do not bind a
    // session and do not reply. Gate HERE — after allowlist/parent checks,
    // BEFORE IncomingMessage / messageHandler — because handleIncomingMessage
    // already ensureSessionRecords on the abort-in-flight path.
    //
    // v1 is a MESSAGE GATE only: inbound schedules / wakes / watches /
    // handoffs / steer synthesize an IncomingMessage and still fire. Do not
    // treat detach as a full mute.
    if (isThreadDetached(this.config, thread.id)) {
      this.logger.debug({ threadId: thread.id }, "skipping message in detached thread");
      return;
    }

    const text = (msg.content ?? "").trim();
    const attachments: MessageAttachment[] = msg.attachments.map((a) => ({
      url: a.url,
      filename: a.name ?? "attachment",
      contentType: a.contentType ?? null,
      size: a.size ?? 0,
    }));
    if (!text && attachments.length === 0) return;

    const channel: ChannelRef = {
      platform: PLATFORM,
      id: thread.id,
      ...(parentId ? { parentId } : {}),
    };

    const incoming: IncomingMessage = {
      messageId: msg.id,
      channel,
      authorId: msg.author.id,
      authorName: this.resolveAuthorName(msg),
      authorIsBot: false,
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      raw: msg,
    };

    await this.messageHandler(incoming);
  }

  private async handleSlash(
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    if (!this.config.DISCORD_ALLOWED_USER_IDS.has(interaction.user.id)) {
      await replyToInteraction(interaction, {
        content: "This bot is not available to you.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    try {
      await this.slashHandler(interaction);
    } catch (err) {
      this.logger.error({ err }, "slash handler crashed");
      const content = `That command failed: ${err instanceof Error ? err.message : String(err)}`;
      try {
        await replyToInteraction(interaction, { content, flags: MessageFlags.Ephemeral });
      } catch (replyErr) {
        this.logger.warn({ err: replyErr }, "failed to report slash command error");
      }
    }
  }

  /**
   * Autocomplete MUST respond (even with `[]`) and MUST NOT throw — Discord
   * otherwise leaves the focused option broken. Allowlist misses and missing
   * handlers still `respond([])`.
   */
  private async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    try {
      if (!this.config.DISCORD_ALLOWED_USER_IDS.has(interaction.user.id)) {
        await interaction.respond([]);
        return;
      }
      if (!this.autocompleteHandler) {
        await interaction.respond([]);
        return;
      }
      await this.autocompleteHandler(interaction);
    } catch (err) {
      this.logger.warn({ err }, "autocomplete handler failed");
      if (!interaction.responded) {
        try {
          await interaction.respond([]);
        } catch {
          /* Discord will time the field out */
        }
      }
    }
  }

  /** Push the PNG avatar. Resolves with true on success, false if file not found. */
  async pushAvatar(): Promise<boolean> {
    const avatarPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../assets/seam-acp-avatar.png"
    );
    if (!fs.existsSync(avatarPath)) {
      this.logger.warn({ avatarPath }, "avatar file not found; skipping");
      return false;
    }
    await this.client.user!.setAvatar(avatarPath);
    this.logger.info("bot avatar updated");
    return true;
  }

  /** Push the PNG banner. Resolves with true on success, false if file not found. */
  async pushBanner(): Promise<boolean> {
    const bannerPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../assets/seam-acp-banner.png"
    );
    if (!fs.existsSync(bannerPath)) {
      this.logger.warn({ bannerPath }, "banner file not found; skipping");
      return false;
    }
    await this.client.user!.setBanner(bannerPath);
    this.logger.info("bot banner updated");
    return true;
  }

  private async applyAvatarIfNeeded(): Promise<void> {
    if (this.client.user?.avatar) return; // already has one
    try {
      await this.pushAvatar();
      await this.pushBanner();
    } catch (err) {
      this.logger.warn({ err }, "failed to set bot avatar/banner (rate-limited or missing file)");
    }
  }

  private async fetchSendableChannel(
    channelId: string
  ): Promise<TextChannel | ThreadChannel | VoiceChannel> {
    const ch = await this.client.channels.fetch(channelId);
    if (!ch) throw new Error(`Channel ${channelId} not found`);
    if (isObfuscatedChannel(ch)) {
      throw new Error(`Channel ${channelId} is obfuscated (bot lacks VIEW_CHANNEL)`);
    }
    if (isSendableDiscordChannelType(ch.type)) {
      return ch as TextChannel | ThreadChannel | VoiceChannel;
    }
    throw new Error(`Channel ${channelId} is not a supported message channel (${ch.type})`);
  }

  private async registerSlashCommands(): Promise<void> {
    const appId = this.client.user?.id;
    if (!appId) {
      this.logger.warn("no client user id; skipping slash registration");
      return;
    }
    const rest = new REST({ version: "10" }).setToken(
      this.config.DISCORD_BOT_TOKEN
    );
    // BOTH commands, in one PUT — Discord replaces the full set, so shipping
    // only `/seam` here would silently unregister `/seamadmin` (#151).
    const body = buildSlashRegistrationBody(this.pluginSlash);
    const guildIds = this.config.DISCORD_DEV_GUILD_ID;
    if (guildIds.length > 0) {
      // Register to each listed guild — instant, and scoped to servers we
      // explicitly opt in (vs global, which exposes /seam in every server the
      // bot is in and takes ~1h to propagate).
      for (const guildId of guildIds) {
        // Per-guild try/catch: a guild the bot hasn't been invited to (or lost
        // access to) returns Missing Access / Unknown Guild. Skip it with a
        // clear warning so it can't abort registration for the other guilds or
        // disrupt boot — important now that the list is multi-guild.
        try {
          await rest.put(
            Routes.applicationGuildCommands(appId, guildId),
            { body }
          );
          this.logger.info({ guildId }, "registered guild slash commands");
        } catch (err) {
          this.logger.warn(
            { err, guildId },
            "failed to register guild slash commands; skipping; other guilds unaffected"
          );
        }
      }
    } else {
      await rest.put(Routes.applicationCommands(appId), { body });
      this.logger.info("registered global slash commands");
    }
  }
}
