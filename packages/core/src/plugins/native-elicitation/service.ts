import { randomUUID } from "node:crypto";
import { metadataLooksSensitive } from "../../core/elicitation/manager.js";
import type { DispatchSpec } from "../../core/dispatch/types.js";
import { SECRET_TTL_MS } from "../../core/thread-secrets.js";
import type { ChatAdapter, ComponentEvent, ElicitationCardPost } from "../../platforms/chat-adapter.js";
import {
  ANSWER_MAX_LENGTH, CODE_TTL_MS, FORM_TTL_MS, NATIVE_ELICITATION_PREFIX, NATIVE_ELICITATION_DISPATCH_PREFIX, requestSchema,
  type NativeElicitationRequests, type NativeRequest, type RequestOwner, type RequestStatus,
} from "./requests.js";

const titles: Record<RequestStatus, string> = {
  open: "Private details requested",
  answered: "Private details received",
  declined: "Request declined",
  cancelled: "Request cancelled",
  expired: "Request expired",
};

const TOKEN_OR_KEY = /api[ _-]?key|access[ _-]?token|private[ _-]?key/iu;
const CODE_OR_SETUP_KEY = /one[ _-]?time[ _-]?(?:code|pass|pin)|otp(?![a-z])|2fa|mfa|two[ _-]?factor|(?:verification|login|sign[ _-]?in)[ _-]?code|setup[ _-]?key|authenticator/iu;

/** Tokens and keys are refused everywhere; logins only where `loginsAllowed` is false. */
function refusal(form: { reason: string; fields: NativeRequest["fields"] }, loginsAllowed: boolean): string | undefined {
  const texts = [["", form.reason], ...form.fields.map(field => [field.name, field.label])] as [string, string][];
  if (texts.some(([name, label]) => TOKEN_OR_KEY.test(name) || TOKEN_OR_KEY.test(label))) {
    return "Use the provider's sign-in or the credential store for tokens and keys.";
  }
  const login = form.fields.some(field => field.kind === "password" || field.kind === "code") ||
    texts.some(([name, label]) => CODE_OR_SETUP_KEY.test(name) || CODE_OR_SETUP_KEY.test(label) ||
      metadataLooksSensitive(name, { type: "string", title: label }));
  return login && !loginsAllowed
    ? "Logins can't be asked for here. Use the provider's sign-in or the credential store."
    : undefined;
}

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error);

function sameOwner(left: RequestOwner, right: RequestOwner): boolean {
  return left.userId === right.userId && left.sessionId === right.sessionId &&
    left.acpSessionId === right.acpSessionId && left.location === right.location &&
    left.channel.platform === right.channel.platform && left.channel.id === right.channel.id;
}

function card(request: NativeRequest): ElicitationCardPost {
  return {
    panel: {
      title: titles[request.status], fields: [], color: 0x315cc5,
      description: request.status === "open" ? "The requester can open a private form. It expires in 15 minutes." : undefined,
    },
    buttons: request.status === "open" ? [
      { label: "Open form", customId: `${NATIVE_ELICITATION_PREFIX}open:${request.id}`, style: "primary" },
      { label: "Decline", customId: `${NATIVE_ELICITATION_PREFIX}decline:${request.id}`, style: "secondary" },
    ] : [],
  };
}

export interface NativeElicitationPorts {
  requests: NativeElicitationRequests;
  cards: Pick<ChatAdapter, "sendElicitationCard" | "editElicitationCard">;
  /** Platforms whose private forms may ask for logins. */
  loginPlatforms: ReadonlySet<string>;
  isCurrent(owner: RequestOwner): boolean;
  writeAnswer(location: string, directory: string, bytes: Buffer, expiresAt: number): Promise<{ path: string }>;
  admit(spec: DispatchSpec, consume: () => void): Promise<void>;
  warn(message: string, err?: string): void;
  now?: () => number;
}

export class NativeElicitation {
  private readonly working = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly ports: NativeElicitationPorts) {
    this.now = ports.now ?? Date.now;
  }

  async request(owner: RequestOwner, args: unknown) {
    const parsed = requestSchema.safeParse(args);
    if (!parsed.success) {
      throw new Error("Provide a reason and 1–5 uniquely named text fields, with labels up to 45 characters.");
    }
    const refused = refusal(parsed.data, this.ports.loginPlatforms.has(owner.channel.platform));
    if (refused) throw new Error(refused);
    if (!this.ports.isCurrent(owner) || !this.ports.cards.sendElicitationCard) {
      throw new Error("The requesting session is unavailable.");
    }
    const request: NativeRequest = {
      ...owner, ...parsed.data, id: randomUUID(), expiresAt: this.now() + FORM_TTL_MS, status: "open",
    };
    this.ports.requests.create(request);
    try {
      const message = await this.ports.cards.sendElicitationCard(owner.channel, card(request));
      if (!this.ports.requests.attach(request.id, "message", message)) {
        await this.ports.cards.editElicitationCard?.(message, card({ ...request, status: "expired" }));
        throw new Error("The request closed before its card was posted.");
      }
    } catch (error) {
      this.ports.requests.removeUnposted(request.id);
      this.ports.warn("Could not post the private form request.", reason(error));
      throw new Error(`Could not post the private form request: ${reason(error)}`, { cause: error });
    }
    return { requestId: request.id, status: request.status, expiresAt: new Date(request.expiresAt).toISOString() };
  }

  async cancel(owner: RequestOwner, id: string) {
    const request = this.ports.requests.get(id);
    if (!request || !sameOwner(request, owner)) throw new Error("Request unavailable.");
    if (request.status !== "open") return { requestId: id, status: request.status };
    const status = request.expiresAt <= this.now() ? "expired" : "cancelled";
    // The agent asked for this, so it gets no follow-up turn about it.
    await this.finish(request, status, false);
    return { requestId: id, status };
  }

  async interact(event: ComponentEvent): Promise<void> {
    const [, action, id] = event.customId.split(":");
    const request = id && this.ports.requests.get(id);
    if (!request || request.userId !== event.userId ||
        request.channel.platform !== event.channel.platform || request.channel.id !== event.channel.id) {
      return event.replyEphemeral("This private request is unavailable to you.");
    }
    if (request.status !== "open") return event.replyEphemeral("This request is closed.");
    if (this.working.has(request.id)) return event.replyEphemeral("This request is being processed. Try again shortly.");
    if (request.expiresAt <= this.now() || !this.ports.isCurrent(request)) {
      await event.replyEphemeral("This request is closed.");
      return this.finish(request, request.expiresAt <= this.now() ? "expired" : "cancelled");
    }

    if (action === "decline" && event.kind === "button" && request.message?.id === event.messageId) {
      await this.finish(request, "declined");
      return event.replyEphemeral("Request declined.");
    }

    if (action === "open" && event.kind === "button" && request.message?.id === event.messageId) {
      return this.open(request, event);
    }

    if (action === "submit" && event.kind === "modal") {
      if (request.channel.platform === "google-chat" && request.privateForm?.id !== event.messageId) {
        return event.replyEphemeral("Open the form from the request card.");
      }
      return this.submit(request, event);
    }

    return event.replyEphemeral("This request action is unavailable.");
  }

  private async open(request: NativeRequest, event: ComponentEvent): Promise<void> {
    const form = {
      customId: `${NATIVE_ELICITATION_PREFIX}submit:${request.id}`, title: request.reason,
      note: "What you type is visible on screen.",
      inputs: request.fields.map(field => ({
        id: field.name, label: field.label, style: field.style ?? "short",
        required: field.required ?? true, maxLength: ANSWER_MAX_LENGTH,
      })),
    } as const;
    this.working.add(request.id);
    try {
      if (event.replyPrivateForm) {
        if (request.privateForm) return await event.replyEphemeral("The private form is already posted.");
        const message = await event.replyPrivateForm(form);
        if (!this.ports.requests.attach(request.id, "privateForm", message)) {
          const closed = this.ports.requests.get(request.id);
          if (closed) await this.ports.cards.editElicitationCard?.(message, card(closed));
        }
      } else {
        await event.showModal(form);
      }
    } catch (error) {
      this.ports.warn("Could not open native elicitation form.", reason(error));
      await event.replyEphemeral(`Could not open the form (${reason(error)}). Try again from the request card.`);
    } finally {
      this.working.delete(request.id);
    }
  }

  private async submit(request: NativeRequest, event: ComponentEvent): Promise<void> {
    const answers = new Map<string, string>();
    for (const field of request.fields) {
      const value = Object.hasOwn(event.fields ?? {}, field.name) ? event.fields?.[field.name] : undefined;
      if ((value?.length ?? 0) > ANSWER_MAX_LENGTH || ((field.required ?? true) && !value?.trim())) {
        return event.replyEphemeral("Fill in the required fields and keep each answer within 4,000 characters.");
      }
      if (value) answers.set(field.name, value);
    }

    this.working.add(request.id);
    try {
      const expiresAt = this.now() + (request.fields.some(field => field.kind === "code") ? CODE_TTL_MS : SECRET_TTL_MS);
      const bytes = Buffer.from(JSON.stringify(Object.fromEntries(answers)), "utf8");
      const result = await this.ports.writeAnswer(request.location, "native-" + randomUUID(), bytes, expiresAt);
      const current = this.ports.requests.get(request.id);
      if (!current || current.status !== "open") return await event.replyEphemeral("This request is closed.");
      if (current.expiresAt <= this.now() || !this.ports.isCurrent(current)) {
        await this.finish(current, current.expiresAt <= this.now() ? "expired" : "cancelled");
        return await event.replyEphemeral("This request is closed.");
      }
      await this.finish({ ...current, answer: { path: result.path, expiresAt } }, "answered");
    } catch (error) {
      // The real cause, with anything that was typed taken out.
      const cause = [...answers.values()].reduce((text, value) => text.split(value).join("[redacted]"), reason(error));
      this.ports.warn("Native elicitation answer could not be delivered to its session.", cause);
      // An inline private form keeps its fields and Submit button; a dialog has closed.
      const retry = request.privateForm ? "Press Submit again." : "Open the request and try again.";
      return await event.replyEphemeral(`Could not deliver the response (${cause}). ${retry}`);
    } finally {
      this.working.delete(request.id);
    }
    await event.replyEphemeral("Response submitted.");
  }

  private async finish(request: NativeRequest, status: Exclude<RequestStatus, "open">, followUp = true): Promise<void> {
    const closed = { ...request, status };
    const consume = () => this.ports.requests.close(closed, this.now());
    if (followUp && request.message && this.ports.isCurrent(request)) {
      await this.ports.admit({
        id: NATIVE_ELICITATION_DISPATCH_PREFIX + request.id, kind: "choice", session: "live",
        target: request.channel.id, targetPlatform: request.channel.platform,
        correlationId: request.id, responderUserId: request.userId,
        originPrompt: titles[status], prompt: `${titles[status]}. Follow the native elicitation instructions.`,
        // The person is waiting and a code is short-lived: the answer goes ahead of waiting reports.
        ...(status === "answered" ? { interrupt: { fresh: false } } : {}),
        ...(request.restricted ? { restricted: true } : {}),
        createdUtc: new Date(this.now()).toISOString(),
      }, consume);
    } else {
      consume();
    }
    await this.refresh(closed);
  }

  private async refresh(request: NativeRequest): Promise<void> {
    try {
      for (const message of [request.message, request.privateForm]) {
        if (message) await this.ports.cards.editElicitationCard?.(message, card(request));
      }
      this.ports.requests.refreshed(request.id);
    } catch (error) {
      this.ports.warn("Native elicitation card update deferred.", reason(error));
    }
  }

  async sweep(): Promise<void> {
    let requests: NativeRequest[];
    try {
      requests = this.ports.requests.due(this.now());
    } catch (error) {
      this.ports.warn("Native elicitation sweep could not read the request store.", reason(error));
      return;
    }
    for (const request of requests) {
      if (this.working.has(request.id)) continue;
      try {
        if (request.status === "open") await this.finish(request, "expired");
        else await this.refresh(request);
      } catch (error) {
        this.ports.warn("Native elicitation maintenance will retry.", reason(error));
      }
    }
  }

  instructions(spec: DispatchSpec, session: Pick<RequestOwner, "channel" | "sessionId" | "acpSessionId" | "location">): string[] {
    if (!spec.id.startsWith(NATIVE_ELICITATION_DISPATCH_PREFIX)) return [];
    const request = this.ports.requests.get(spec.id.slice(NATIVE_ELICITATION_DISPATCH_PREFIX.length));
    if (!request || !sameOwner(request, { ...session, userId: spec.responderUserId ?? "" }) ||
        !this.ports.isCurrent(request)) {
      return ["The native elicitation request is no longer bound to this session. Do not continue dependent work."];
    }
    if (request.status !== "answered" || !request.answer) {
      return [`Native elicitation ${request.id} was ${request.status}. Stop work that depends on the response.`];
    }
    if (request.answer.expiresAt <= this.now()) {
      return ["The native elicitation response expired. Ask again if the work still needs it."];
    }
    const keys = request.fields.map(field => `${field.name} (${field.kind ?? "text"})`).join(", ");
    return [
      `Continue the task for native elicitation ${request.id}. Its response is a JSON object at ${request.answer.path}, with string values under: ${keys}.`,
      "Use the response only for the requested task, from inside a script that reads the file. Never print its values, and keep them and the file path out of chat and logs.",
      ...(request.fields.some(field => field.kind === "code")
        ? ["It holds a one-time code: use it now. The file is deleted about five minutes after submission."] : []),
    ];
  }
}
