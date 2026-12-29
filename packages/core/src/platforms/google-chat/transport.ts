import type { Logger } from "pino";
import { setTimeout as delay } from "node:timers/promises";
import type { GoogleApi } from "./api.js";
import { parseGoogleChatWorkspaceMessages, type ParsedWorkspaceChatMessage, type WorkspacePubSubMessage } from "./workspace-message-event.js";

export interface PubSubMessage {
  ackId?: string;
  message?: WorkspacePubSubMessage;
}

interface InFlightAdmission {
  spaces: string[];
  admission: Promise<void>;
  completion: Promise<void>;
}

export class PubSubPullTransport {
  private controller?: AbortController;
  private loop?: Promise<void>;
  private readonly inFlight = new Map<string, InFlightAdmission>();

  constructor(private readonly opts: { api: GoogleApi; subscription: string;
    receive: (event: unknown, signal?: AbortSignal, messageId?: string, source?: "direct", onAdmitted?: () => void) => Promise<void>;
    receiveWorkspaceMessage?: (message: ParsedWorkspaceChatMessage, signal?: AbortSignal, onAdmitted?: () => void) => Promise<void>;
    logger: Logger }) {}

  async start(): Promise<void> {
    if (this.loop) return;
    this.controller = new AbortController();
    this.loop = this.pull(this.controller.signal);
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    await this.loop;
    await Promise.allSettled([...this.inFlight.values()].map(entry => entry.completion));
    this.loop = undefined;
  }

  async process(received: PubSubMessage, signal?: AbortSignal): Promise<void> {
    if (!received.ackId || !received.message?.data) throw new Error("Pub/Sub event missing ackId or data");
    const id = received.message.messageId ?? received.ackId;
    let entry = this.inFlight.get(id);
    if (!entry) {
      let admit!: () => void;
      const admission = new Promise<void>(resolve => { admit = resolve; });
      let spaces: string[], receive: () => Promise<void>;
      if (received.message.attributes?.["ce-type"]) {
        const messages = parseGoogleChatWorkspaceMessages(received.message);
        spaces = messages.map(message => message.space);
        receive = async () => {
          for (const [index, message] of messages.entries()) {
            if (!this.opts.receiveWorkspaceMessage) throw new Error("Google Chat Workspace handler not installed");
            await this.opts.receiveWorkspaceMessage(message, signal, index === messages.length - 1 ? admit : undefined);
          }
        };
      } else {
        // Buffer accepts missing padding and URL-safe base64 seen on the real subscription.
        const event: unknown = JSON.parse(Buffer.from(received.message.data, "base64").toString("utf8"));
        const space = (event as { space?: { name?: string } }).space?.name;
        spaces = space ? [space] : [];
        receive = () => this.opts.receive(event, signal, id, "direct", admit);
      }
      // Admission releases the Space; completion releases the ACK.
      const prior = [...this.inFlight.values()].filter(pending => pending.spaces.some(space => spaces.includes(space)));
      const completion = Promise.all(prior.map(pending => pending.admission)).then(() => {
        signal?.throwIfAborted();
        return receive();
      }).finally(admit);
      entry = { spaces, admission, completion };
      this.inFlight.set(id, entry);
    }
    try {
      await entry.completion;
      signal?.throwIfAborted();
      await this.opts.api.request("pubsub", { method: "POST",
        url: `https://pubsub.googleapis.com/v1/${this.opts.subscription}:acknowledge`,
        data: { ackIds: [received.ackId] }, signal });
      this.opts.logger.debug({ messageId: id }, "Google Chat event acknowledged after admission");
    } finally {
      if (this.inFlight.get(id) === entry) this.inFlight.delete(id);
    }
  }

  private async pull(signal: AbortSignal): Promise<void> {
    let retryMs = 1000;
    while (!signal.aborted) {
      try {
        const result = await this.opts.api.request<{ receivedMessages?: PubSubMessage[] }>("pubsub", { method: "POST",
          url: `https://pubsub.googleapis.com/v1/${this.opts.subscription}:pull`, data: { maxMessages: 10 }, signal });
        for (const message of result.receivedMessages ?? []) {
          void this.process(message, signal).catch(err => {
            if (!signal.aborted) this.opts.logger.error({ err, messageId: message.message?.messageId },
              "Google Chat event not acknowledged; awaiting redelivery");
          });
        }
        retryMs = 1000;
        if (!result.receivedMessages?.length) await delay(1000, undefined, { signal });
      } catch (err) {
        if (signal.aborted) break;
        this.opts.logger.warn({ err, retryMs }, "Google Chat Pub/Sub pull retry");
        try { await delay(retryMs, undefined, { signal }); } catch { break; }
        retryMs = Math.min(30_000, retryMs * 2);
      }
    }
  }
}
