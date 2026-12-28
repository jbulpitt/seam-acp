import type { ChannelRef, MessageAttachment, MessageRef } from "../../platforms/chat-adapter.js";
import type { TurnAuthor } from "../turn-authors.js";
import type { GoogleChatCardsMessage } from "../../platforms/google-chat/card-renderer.js";

export type InboundAdmissionState = "pending" | "running" | "completed";

export interface GoogleChatSpaceSelection {
  agentId: string;
  location: string;
  model: string;
  effort: string;
  repo: string;
}

/** Native setup effects retained in the command's existing receipt JSON. */
export interface GoogleChatSpaceCreationReceipt {
  requestId: string;
  customer: string;
  displayName: string;
  requester: { id: string; name: string };
  mediaUser?: string;
  mediaMemberJoined?: boolean;
  snapshot: GoogleChatSpaceSelection;
  prepared?: boolean;
  space?: { name: string; spaceType?: string; displayName?: string;
    spaceThreadingState?: string; spaceUri?: string; customer?: string };
  membershipName?: string;
  managerPromoted?: boolean;
  appsLocked?: boolean;
  subscribed?: boolean;
  sessionRecordId?: string;
}

export interface SpaceMaintenanceReceipt {
  action: "reset" | "rebuild";
  replyChannel: ChannelRef;
  confirmation?: { recordId: string; acpSessionId: string; card: MessageRef };
  phase?: "reset-cleared" | "applied";
  progressCard?: MessageRef;
  /** Missing until the stop step settles. */
  replyStopped?: boolean;
}

export interface InboundCommandResult {
  spaceMaintenance?: SpaceMaintenanceReceipt;
  resetConfirmation?: { recordId: string; acpSessionId: string };
  /** Cancelled batch files still needing cleanup after a restart. */
  batchCancellation?: import("../parked-prompts/types.js").ParkedPrompt;
  replies: Array<{ channel: ChannelRef; text: string; index: number; cards?: GoogleChatCardsMessage; messageId?: string }>;
  error?: string;
  spaceCreation?: GoogleChatSpaceCreationReceipt;
}

/**
 * Durable ownership record for one platform message. Its platform message id
 * is the idempotency key: reconnect delivery cannot create a second turn.
 */
export interface InboundAdmission {
  userMessageAction?: "interrupt";
  interruptApplied?: boolean;
  messageId: string;
  platform: string;
  channelRef: string;
  parentRef: string | null;
  deliveryChannel?: ChannelRef;
  sessionRecordId: string;
  authorId: string;
  authorName: string | null;
  /** Everyone whose words are in this message, when more than its author's. */
  authors?: TurnAuthor[];
  text: string;
  attachments: MessageAttachment[];
  state: InboundAdmissionState;
  queueEpoch: number | null;
  createdUtc: string;
  updatedUtc: string;
  /** Exact ACP conversation this synthetic admission is allowed to enter. */
  expectedAcpSessionId: string | null;
  /** Real platform messages pre-empt; card-routed async answers wait FIFO. */
  preemptive: boolean;
  /** Command receipt and pending replies; commands never become agent prompts. */
  commandResult?: InboundCommandResult;
}

export interface NewInboundAdmission {
  userMessageAction?: "interrupt";
  messageId: string;
  platform: string;
  channelRef: string;
  parentRef?: string | null;
  deliveryChannel?: ChannelRef;
  sessionRecordId: string;
  authorId: string;
  authorName?: string | null;
  authors?: TurnAuthor[];
  text: string;
  attachments?: MessageAttachment[];
  createdUtc: string;
  expectedAcpSessionId?: string | null;
  preemptive?: boolean;
  commandResult?: InboundCommandResult;
}
