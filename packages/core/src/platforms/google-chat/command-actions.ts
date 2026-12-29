import type { RuntimeTransition } from "../../core/runtime-transition.js";
import type { ConfigApplyPlan } from "../../core/config-apply-plan.js";
import type { ModelCatalogService } from "../../core/model-catalog/service.js";
import type { SessionRouter } from "../../core/session-router.js";
import type { SessionRecord } from "../../core/types.js";
import type { ConfigMutationService, MutationActor, ThreadPresetChanges } from "../../core/config-mutation.js";
import type { SessionStore } from "../../core/session-store.js";
import { threadPresetKey, type ThreadPreset } from "../../config.js";
import { normalizeLocation } from "../../core/location.js";
import type { ChannelRef } from "../chat-adapter.js";
import type { Orchestrator } from "../discord/orchestrator.js";
import type { GoogleChatCommand } from "./commands.js";

export { GoogleChatSessionSpaces, resolveGoogleChatOrgDefaults, prepareGoogleChatSpaceSelection,
  bindGoogleChatSessionSpace } from "./session-spaces.js";

export interface GoogleChatCommandDeps {
  /** The adapter owns resource-name -> canonical ChannelRef mapping. */
  channelFor(space: string, thread: string | null): ChannelRef;
  router: Pick<SessionRouter, "ensureSessionRecord" | "describeConfig" | "bindRecordLocation" | "listProfiles" | "unregisteredAgentMessage">;
  store: Pick<SessionStore, "getByChannel">;
  mutation: Pick<ConfigMutationService, "readThreadPresetEntry" | "applyThreadOverlay">;
  runtimeTransition: Pick<RuntimeTransition, "applyAgentChange" | "applyModelChange" | "configure">;
  configPlan: Pick<ConfigApplyPlan, "applyRepoChange" | "listRepos">;
  modelCatalog: Pick<ModelCatalogService, "models" | "model" | "effortChoices">;
  cancelChannel: Orchestrator["cancelChannel"];
  submitUserMessage?: Orchestrator["submitUserMessage"];
  messagesWhileBusy?: Orchestrator["messagesWhileBusy"];
  setMessagesWhileBusy?: Orchestrator["setMessagesWhileBusy"];
  cwd: string;
  location?: string;
  respond(channel: ChannelRef, text: string): Promise<void>;
}

type CancelOutcome = Awaited<ReturnType<Orchestrator["cancelChannel"]>>;
type SwitchOutcome = Awaited<ReturnType<RuntimeTransition["applyModelChange"]>>;
type AdapterCommand = "new" | "schedules" | "reset" | "rebuild";
export type GoogleChatConfigCommand = Exclude<GoogleChatCommand["command"], AdapterCommand | "cancel" | "queue" | "interrupt">;
export type GoogleChatCommandResult =
  | { command: "cancel"; channel: ChannelRef; outcome: CancelOutcome }
  | { command: "picker"; requestedCommand: GoogleChatConfigCommand; channel: ChannelRef }
  | { command: "usage"; requestedCommand: GoogleChatCommand["command"]; channel: ChannelRef; message: string }
  | { command: "queue" | "interrupt" | "queue-mode"; channel: ChannelRef }
  | { command: "agent" | "model"; channel: ChannelRef; outcome: SwitchOutcome }
  | { command: "repo"; channel: ChannelRef; outcome: Awaited<ReturnType<ConfigApplyPlan["applyRepoChange"]>> }
  | { command: "effort"; channel: ChannelRef; outcome: Awaited<ReturnType<RuntimeTransition["configure"]>> };

/** Uses the same core cancellation and configuration operations as Discord. */
export async function executeGoogleChatCommand(
  command: Omit<GoogleChatCommand, "command"> & { command: Exclude<GoogleChatCommand["command"], AdapterCommand> },
  deps: GoogleChatCommandDeps,
): Promise<GoogleChatCommandResult> {
  const channel = deps.channelFor(command.space, command.thread);
  if (command.command === "queue" || command.command === "interrupt") {
    if (!command.args.trim()) {
      const message = `Use /${command.command} <prompt>.`;
      await deps.respond(channel, message);
      return { command: "usage", requestedCommand: command.command, channel, message };
    }
    if (!deps.submitUserMessage || !command.messageId) throw new Error("Google Chat user-message admission is not installed");
    const record = deps.store.getByChannel(channel.platform, channel.id);
    const agent = record && deps.router.describeConfig(record).agent.value;
    const refusal = agent === "grok" && deps.router.unregisteredAgentMessage(agent, "");
    if (refusal) {
      await deps.respond(channel, refusal);
      return { command: "usage", requestedCommand: command.command, channel, message: refusal };
    }
    await deps.submitUserMessage({ channel, messageId: command.messageId, deliveryChannel: command.deliveryChannel,
      text: command.args, attachments: command.attachments, authorId: command.user.id,
      authorName: command.user.name, authorIsBot: false, userMessageAction: command.command });
    await deps.respond(channel, command.command === "queue" ? "⏳ Queued. The waiting card shows what it's waiting for."
      : "Interrupt accepted — your message replaces any current reply. Messages that were waiting will not run.");
    return { command: command.command, channel };
  }
  if (command.command === "queue-mode") {
    if (!deps.messagesWhileBusy || !deps.setMessagesWhileBusy) throw new Error("Google Chat queue-mode handlers are not installed");
    if (!command.args.trim()) return { command: "picker", requestedCommand: "queue-mode", channel };
    const value = command.args.trim().toLowerCase();
    if (value !== "on" && value !== "off") {
      const message = "Use /queue-mode on|off, or /queue-mode for the current mode.";
      await deps.respond(channel, message);
      return { command: "usage", requestedCommand: "queue-mode", channel, message };
    }
    deps.setMessagesWhileBusy(channel, value === "on" ? "queue" : "interrupt");
    await deps.respond(channel, `Messages while busy: ${value === "on" ? "Queue" : "Interrupt"}. Applies to new messages; the session and pending batch are preserved.`);
    return { command: "queue-mode", channel };
  }
  if (command.command === "cancel") return {
    command: "cancel", channel, outcome: await deps.cancelChannel(channel, { force: true }),
  };
  const record = deps.store.getByChannel(channel.platform, channel.id);
  if (!record) {
    const message = "Start a session Space with /new before changing its configuration.";
    await deps.respond(channel, message);
    return { command: "usage", requestedCommand: command.command, channel, message };
  }
  deps.router.bindRecordLocation(record);
  if (!command.args.trim()) {
    return { command: "picker", requestedCommand: command.command, channel };
  }
  const actor = { id: command.user.id, name: command.user.name };
  const respond = (text: string) => deps.respond(channel, text);
  if (command.command === "repo") {
    const outcome = await deps.configPlan.applyRepoChange(channel, record, command.args, actor);
    await respond(outcome.ok ? outcome.message : outcome.error);
    return { command: "repo", channel, outcome };
  }
  if (command.command === "effort") {
    const outcome = await deps.runtimeTransition.configure(record, record, { effort: command.args }, actor);
    await respond(outcome.ok
      ? `Effort set to ${outcome.applied.effort}. ${outcome.sessionReset ? "Session reset."
        : `Session not reset.${outcome.runtimeReloaded ? " Runtime reloaded with the same context." : ""}`}${outcome.warnings.length ? `\n${outcome.warnings.join("\n")}` : ""}`
      : outcome.error);
    return { command: "effort", channel, outcome };
  }
  const outcome = command.command === "agent"
    ? await deps.runtimeTransition.applyAgentChange(channel, record, command.args, actor, respond)
    : await deps.runtimeTransition.applyModelChange(channel, record, command.args, actor, respond);
  return { command: command.command, channel, outcome };
}

/** Seed new Chat sessions through the same persisted overlay and bridge binding as thread config. */
export function bindGoogleChatSession(
  channel: ChannelRef,
  deps: Pick<GoogleChatCommandDeps, "store" | "router" | "mutation" | "cwd" | "location">,
  actor: MutationActor,
): SessionRecord {
  if (!deps.store.getByChannel(channel.platform, channel.id)) {
    const preset = deps.mutation.readThreadPresetEntry(threadPresetKey(channel.platform, channel.id)) as ThreadPreset | undefined;
    const location = normalizeLocation(deps.location);
    const changes: ThreadPresetChanges = {
      ...(!preset?.location && location !== "local" ? { location } : {}),
      ...(!preset?.cwd ? { cwd: deps.cwd } : {}),
    };
    if (Object.keys(changes).length) {
      const applied = deps.mutation.applyThreadOverlay({ threadId: channel.id, platform: channel.platform,
        parentRef: channel.parentId, changes, actor });
      if (!applied.ok) throw new Error(applied.error);
    }
  }
  const record = deps.router.ensureSessionRecord({
    platform: channel.platform, channelRef: channel.id,
    ...(channel.parentId ? { parentRef: channel.parentId } : {}), cwd: deps.cwd,
  });
  deps.router.bindRecordLocation(record);
  return record;
}
