/**
 * Frozen interactive choice cards (#91). Schema, wrap, custom_id, authoring
 * gate. Persistence and Discord live elsewhere; this module is side-effect free.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { StructuredPanel } from "../types.js";
import { isRestrictedParticipant } from "../../config.js";

export const CHOICE_FENCE_LANG = "seam-choice";
export const CHOICE_CUSTOM_ID_PREFIX = "choice:";
export const CHOICE_MAX_CLICKS = 100;
export const CHOICE_DEFAULT_MAX_CLICKS = 1;
export const CHOICE_TITLE_MAX = 256;
export const CHOICE_LABEL_MAX = 500;
export const CHOICE_CUSTOM_TEXT_MAX = 4000;

const CHOICE_LABEL_RULE = " Labels may be up to 500 characters; shortened controls are accompanied by full numbered text, and the selected label is returned in full.";

/** Fence-only authoring bullet — live turns that run emitClosedFence. */
export const CHOICE_FENCE_RULE =
  "To publish a frozen click-card in this thread, output a fenced block tagged `seam-choice` whose body is JSON `{ title, options:[{label, kind:\"prompt\"|\"custom\", payload?}] }`. Default is live in THIS thread, one person, one pick — after they choose, the card shows the selection and buttons go away. For \"pick several of N\", add `select:{min,max}` — the card becomes a dropdown + Confirm and returns one combined prompt (all options must be prompt; not combinable with maxClicks>1). Set maxClicks > 1 only for multi-user. Destinations live|isolated|thread and HTTP ingest: docs/agent-guides/interactive-prompts.md. Participants may click; they cannot create or cancel." + CHOICE_LABEL_RULE;

/** MCP-only authoring bullet — sessions that actually have seam-mcp attached. */
export const CHOICE_MCP_RULE =
  "To publish a frozen click-card in this thread, call `create_choice` with `{ title, options:[{label, kind:\"prompt\"|\"custom\", payload?}] }`. Default is live in THIS thread, one person, one pick — after they choose, the card shows the selection and buttons go away. For \"pick several of N\", add `select:{min,max}` — the card becomes a dropdown + Confirm and returns one combined prompt (all options must be prompt; not combinable with maxClicks>1). Set maxClicks > 1 only for multi-user. Destinations live|isolated|thread and HTTP ingest: docs/agent-guides/interactive-prompts.md. Participants may click; they cannot create or cancel." + CHOICE_LABEL_RULE;

/** Combined fence + MCP bullet when both capabilities are on. */
export const CHOICE_AUTHORING_RULE =
  "To publish a frozen click-card in this thread, output a fenced block tagged `seam-choice` whose body is JSON `{ title, options:[{label, kind:\"prompt\"|\"custom\", payload?}] }` (or call `create_choice`). Default is live in THIS thread, one person, one pick — after they choose, the card shows the selection and buttons go away. For \"pick several of N\", add `select:{min,max}` — the card becomes a dropdown + Confirm and returns one combined prompt (all options must be prompt; not combinable with maxClicks>1). Set maxClicks > 1 only for multi-user. Destinations live|isolated|thread and HTTP ingest: docs/agent-guides/interactive-prompts.md. Participants may click; they cannot create or cancel." + CHOICE_LABEL_RULE;

/** Capability-driven choice ads (#108). Not keyed off agentId. */
export function choiceAuthoringRules(opts: { fence?: boolean; mcp?: boolean }): string[] {
  if (opts.fence && opts.mcp) return [CHOICE_AUTHORING_RULE];
  if (opts.fence) return [CHOICE_FENCE_RULE];
  if (opts.mcp) return [CHOICE_MCP_RULE];
  return [];
}

/** MCP-less declared HTTP result (#92). Stripped like seam-choice. */
export const RESULT_FENCE_LANG = "seam-result";

export type ChoiceDestType = "live" | "isolated" | "thread";

export interface ChoiceTarget {
  type: ChoiceDestType;
  threadId?: string;
}

export interface ChoiceOption {
  label: string;
  kind: "prompt" | "custom";
  payload?: string;
  target?: ChoiceTarget;
}

/** Full numbered text; elicitations always include descriptions. Frozen options stay unchanged. */
export function choiceOptionList(
  options: ReadonlyArray<{ label: string; description?: string }>,
  always = false
): string[] {
  return always || options.some((option) => option.label.length > 80)
    ? options.map((option, index) => `${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`)
    : [];
}

export interface ChoiceIngress {
  /** Which frozen option HTTP POST activates (default: first custom, else 0). */
  optionIndex?: number;
  /** Authoring agent's contract with the page. Optional JSON Schema. */
  resultSchema?: unknown;
  corsOrigins?: string[];
  /** Frozen wrapper merged ahead of the POST body (rubric, persist path, …). */
  wrapper?: string;
}

/** Multi-select bounds (#94). Present on the spec ⇒ dropdown + Confirm. */
export interface ChoiceSelect {
  min?: number;
  max?: number;
}

export interface ChoiceSpec {
  title: string;
  body?: string;
  maxClicks?: number;
  targetUserId?: string | null;
  defaultTarget?: ChoiceTarget;
  options: ChoiceOption[];
  /**
   * Multi-select (#94). Present ⇒ one String Select + Confirm, one combined
   * prompt. Cannot combine with `kind:"custom"` or `maxClicks>1` (v1).
   * Omitted min defaults to 1; omitted max defaults to `options.length`.
   * Both clamp to `[1, min(options.length, 25)]`; min must be ≤ max.
   */
  select?: ChoiceSelect;
  /** When set, mint a site token and expose POST /ingest. */
  ingress?: boolean | ChoiceIngress;
}

export type ChoiceCardStatus = "open" | "exhausted" | "cancelled";

export interface ChoiceCard {
  id: string;
  platform: string;
  channelRef: string;
  parentRef: string | null;
  messageId: string | null;
  title: string;
  body: string | null;
  maxClicks: number;
  targetUserId: string | null;
  defaultTarget: ChoiceTarget;
  options: ChoiceOption[];
  clickCount: number;
  status: ChoiceCardStatus;
  lastClickerId: string | null;
  lastClickerName: string | null;
  /** Index of the last successful option. Single-user cards show this label. */
  lastOptionIndex: number | null;
  /** Full pick list after a multi-select Confirm (#94). */
  lastOptionIndices?: number[] | null;
  /**
   * Resolved multi-select bounds. Present ⇒ this card is multi-select.
   * Persisted so the card survives restart as a dropdown + Confirm.
   */
  select?: { min: number; max: number };
  createdBy: string;
  createdUtc: string;
  ingestTokenHash: string | null;
  ingestOptionIndex: number | null;
  resultSchema: unknown | null;
  ingestWrapper: string | null;
  ingestCors: string[] | null;
}

/**
 * `admitting` is durable but not yet runnable. HTTP ingest writes this state
 * before publishing the dispatch artifact, then advances it to `pending`.
 * A worker may still win that tiny post-rename window and finish it directly.
 */
export type ChoiceResultStatus = "admitting" | "pending" | "ok" | "missing" | "error";

export interface ChoiceResultRow {
  dispatchId: string;
  choiceId: string;
  status: ChoiceResultStatus;
  body: unknown | null;
  error: string | null;
  schema: unknown | null;
  createdUtc: string;
  finishedUtc: string | null;
}

const TargetSchema = z
  .object({
    type: z.enum(["live", "isolated", "thread"]),
    threadId: z.string().min(1).optional(),
  })
  .superRefine((t, ctx) => {
    if (t.type === "thread" && !t.threadId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'target type "thread" requires threadId' });
    }
  });

const OptionSchema = z.object({
  label: z.string().trim().min(1, "choice label must not be empty")
    .max(CHOICE_LABEL_MAX, `Seam choice label sanity bound: at most ${CHOICE_LABEL_MAX} characters`),
  kind: z.enum(["prompt", "custom"]),
  payload: z.string().optional(),
  target: TargetSchema.optional(),
});

export const ChoiceSpecSchema = z
  .object({
    title: z.string().trim().min(1).max(CHOICE_TITLE_MAX, `Discord embed title limit: at most ${CHOICE_TITLE_MAX} characters`),
    body: z.string().optional(),
    maxClicks: z.number().int().min(1).max(CHOICE_MAX_CLICKS).optional(),
    targetUserId: z.string().regex(/^\d+$/).nullable().optional(),
    defaultTarget: TargetSchema.optional(),
    options: z.array(OptionSchema).min(1),
    select: z
      .object({
        min: z.number().int().optional(),
        max: z.number().int().optional(),
      })
      .optional(),
    ingress: z
      .union([
        z.boolean(),
        z.object({
          optionIndex: z.number().int().min(0).optional(),
          resultSchema: z.unknown().optional(),
          corsOrigins: z.array(z.string().min(1)).optional(),
          wrapper: z.string().optional(),
        }),
      ])
      .optional(),
  })
  .superRefine((spec, ctx) => {
    const hasCustom = spec.options.some((o) => o.kind === "custom");
    const cap = hasCustom ? 24 : 25;
    if (spec.options.length > cap) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: hasCustom
          ? `Discord choice layout limit: at most 24 options when a custom option is present (got ${spec.options.length})`
          : `Discord choice layout limit: at most 25 options (got ${spec.options.length})`,
      });
    }
    spec.options.forEach((o, i) => {
      if (o.kind === "prompt" && !(o.payload && o.payload.trim())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `options[${i}]: kind "prompt" requires a non-empty payload`,
        });
      }
    });
    if (spec.select) {
      if (hasCustom) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'select cannot be combined with kind:"custom" options (all options must be kind:"prompt")',
        });
      }
      const clicks = spec.maxClicks ?? (spec.ingress ? CHOICE_MAX_CLICKS : CHOICE_DEFAULT_MAX_CLICKS);
      if (clicks > 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "select + maxClicks>1 is unsupported (v1)",
        });
      }
      const bounds = clampChoiceSelect(spec.select, spec.options.length);
      if (bounds.min > bounds.max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `select.min (${bounds.min}) must be ≤ select.max (${bounds.max})`,
        });
      }
    }
  })
  .transform((spec) => {
    if (!spec.select) return spec;
    return { ...spec, select: clampChoiceSelect(spec.select, spec.options.length) };
  });

export function newChoiceId(): string {
  return randomBytes(9).toString("base64url");
}

export function parseChoiceSpec(raw: unknown): { ok: true; spec: ChoiceSpec } | { ok: false; error: string } {
  const parsed = ChoiceSpecSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return { ok: false, error: issues };
  }
  return { ok: true, spec: parsed.data as ChoiceSpec };
}

export function parseChoiceFence(content: string): { ok: true; spec: ChoiceSpec } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(content.trim());
  } catch {
    return { ok: false, error: "seam-choice body must be JSON" };
  }
  return parseChoiceSpec(json);
}

export function resolveOptionTarget(card: ChoiceCard, option: ChoiceOption): ChoiceTarget {
  return option.target ?? card.defaultTarget ?? { type: "live" };
}

export function makeChoiceCustomId(choiceId: string, optionIndex: number): string {
  return `${CHOICE_CUSTOM_ID_PREFIX}${choiceId}:${optionIndex}`;
}

export function makeChoiceSelectId(choiceId: string): string {
  return `${CHOICE_CUSTOM_ID_PREFIX}${choiceId}:s`;
}

export function makeChoiceModalId(choiceId: string, optionIndex: number): string {
  return `${CHOICE_CUSTOM_ID_PREFIX}${choiceId}:m:${optionIndex}`;
}

export function makeChoiceConfirmId(choiceId: string): string {
  return `${CHOICE_CUSTOM_ID_PREFIX}${choiceId}:c`;
}

export function parseChoiceCustomId(
  customId: string
): { choiceId: string; optionIndex?: number; kind: "option" | "select" | "modal" | "confirm" } | null {
  if (!customId.startsWith(CHOICE_CUSTOM_ID_PREFIX)) return null;
  const rest = customId.slice(CHOICE_CUSTOM_ID_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length === 2 && parts[1] === "s") {
    return { choiceId: parts[0]!, kind: "select" };
  }
  if (parts.length === 2 && parts[1] === "c") {
    return { choiceId: parts[0]!, kind: "confirm" };
  }
  if (parts.length === 3 && parts[1] === "m") {
    const idx = Number.parseInt(parts[2]!, 10);
    if (!Number.isFinite(idx)) return null;
    return { choiceId: parts[0]!, optionIndex: idx, kind: "modal" };
  }
  if (parts.length === 2) {
    const idx = Number.parseInt(parts[1]!, 10);
    if (!Number.isFinite(idx)) return null;
    return { choiceId: parts[0]!, optionIndex: idx, kind: "option" };
  }
  return null;
}

/** Clamp multi-select bounds to `[1, min(options.length, 25)]`. */
export function clampChoiceSelect(
  select: { min?: number; max?: number },
  optionCount: number
): { min: number; max: number } {
  const cap = Math.min(Math.max(optionCount, 1), 25);
  const min = Math.min(cap, Math.max(1, select.min ?? 1));
  const max = Math.min(cap, Math.max(1, select.max ?? optionCount));
  return { min, max };
}

export function isChoiceMultiSelect(card: { select?: { min: number; max: number } | null }): boolean {
  return card.select != null;
}

/** In-memory pending map key: one pick-list per (card, user). */
export function choicePendingKey(choiceId: string, userId: string): string {
  return `${choiceId}:${userId}`;
}

export function parseChoiceSelectValues(
  values: ReadonlyArray<string> | undefined,
  optionCount: number
): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const v of values ?? []) {
    const n = Number.parseInt(v, 10);
    if (!Number.isInteger(n) || n < 0 || n >= optionCount || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  out.sort((a, b) => a - b);
  return out;
}

export function choiceSelectionInRange(count: number, select: { min: number; max: number }): boolean {
  return count >= select.min && count <= select.max;
}

export function choiceConfirmNudge(select: { min: number; max: number }): string {
  if (select.min === select.max) {
    return `Pick exactly ${select.min} option${select.min === 1 ? "" : "s"} before confirming.`;
  }
  return `Pick between ${select.min} and ${select.max} options before confirming.`;
}

/** D8: bridge-stamped provenance wrapping the creator payload / typed custom text. */
export function wrapChoicePrompt(opts: {
  cardId: string;
  optionLabel: string;
  clickerName: string;
  clickerId: string;
  authoringThread: string;
  destination: string;
  payload: string;
  source?: "discord" | "http" | "agent";
  wrapper?: string;
  untrustedStudentId?: string | null;
}): string {
  const http = opts.source === "http";
  const who = http
    ? `HTTP ingest (site token; not a Discord user). Actor ${opts.clickerName} (id ${opts.clickerId}). Claimed student id (untrusted): ${opts.untrustedStudentId || "(none)"}.`
    : opts.source === "agent"
      ? `selected by agent ${opts.clickerName.replace(/^Agent /, "")} (id ${opts.clickerId}).`
      : `clicked by ${opts.clickerName} (id ${opts.clickerId}).`;
  const resultHint = http
    ? `Declare the student-facing HTTP body with submit_result({...}) or a seam-result fence. That JSON is the HTTP response — not the Discord transcript.`
    : "";
  const head = [
    "<seam-choice>",
    `Card ${opts.cardId} option "${opts.optionLabel}" ${who}`,
    `Authoring thread: ${opts.authoringThread}. Destination: ${opts.destination}.`,
    resultHint,
    "</seam-choice>",
  ].filter((l) => l.length > 0);
  const wrapper = (opts.wrapper ?? "").trim();
  const payload = opts.payload ?? "";
  return [...head, "", ...(wrapper ? [wrapper, ""] : []), payload].join("\n");
}

/** Combined multi-select emit (#94): labels joined in the frame; body is a
 *  `Selected: …` header then each chosen payload on its own line. */
export function wrapChoiceMultiPrompt(opts: {
  cardId: string;
  optionLabels: readonly string[];
  clickerName: string;
  clickerId: string;
  authoringThread: string;
  destination: string;
  payloads: readonly string[];
  source?: "discord" | "http" | "agent";
  wrapper?: string;
  untrustedStudentId?: string | null;
}): string {
  const labels = opts.optionLabels.join(", ");
  const http = opts.source === "http";
  const who = http
    ? `HTTP ingest (site token; not a Discord user). Actor ${opts.clickerName} (id ${opts.clickerId}). Claimed student id (untrusted): ${opts.untrustedStudentId || "(none)"}.`
    : opts.source === "agent"
      ? `selected by agent ${opts.clickerName.replace(/^Agent /, "")} (id ${opts.clickerId}).`
      : `clicked by ${opts.clickerName} (id ${opts.clickerId}).`;
  const resultHint = http
    ? `Declare the student-facing HTTP body with submit_result({...}) or a seam-result fence. That JSON is the HTTP response — not the Discord transcript.`
    : "";
  const head = [
    "<seam-choice>",
    `Card ${opts.cardId} options "${labels}" ${who}`,
    `Authoring thread: ${opts.authoringThread}. Destination: ${opts.destination}.`,
    resultHint,
    "</seam-choice>",
  ].filter((l) => l.length > 0);
  const wrapper = (opts.wrapper ?? "").trim();
  const body = [`Selected: ${labels}`, ...opts.payloads];
  return [...head, "", ...(wrapper ? [wrapper, ""] : []), ...body].join("\n");
}

export function normalizeIngress(spec: ChoiceSpec): ChoiceIngress | null {
  if (!spec.ingress) return null;
  if (spec.ingress === true) return {};
  return spec.ingress;
}

export function resolveIngestOptionIndex(
  options: ReadonlyArray<ChoiceOption>,
  requested?: number
): number {
  if (requested != null && requested >= 0 && requested < options.length) return requested;
  const custom = options.findIndex((o) => o.kind === "custom");
  return custom >= 0 ? custom : 0;
}

export function defaultMaxClicks(spec: ChoiceSpec): number {
  if (spec.maxClicks != null) return spec.maxClicks;
  return spec.ingress ? CHOICE_MAX_CLICKS : CHOICE_DEFAULT_MAX_CLICKS;
}

export function formatDestination(target: ChoiceTarget): string {
  if (target.type === "thread") return `thread ${target.threadId}`;
  return target.type;
}

/**
 * D9 authoring gate. `authorId` is the Discord author of the *user* turn.
 * `null`/`undefined` = injected turn (dispatch/isolated/wake) → authoring allowed.
 * Independent of SPEAKER_IDENTITY_ENABLED.
 */
export function isChoiceAuthoringRefused(
  authorId: string | null | undefined,
  participantIds: ReadonlySet<string> | undefined,
  adminIds: ReadonlySet<string> | undefined
): boolean {
  return Boolean(authorId && isRestrictedParticipant(authorId, participantIds, adminIds));
}

/** D5 click auth (not a consume). */
export function choiceClickRefusal(
  userId: string,
  card: Pick<ChoiceCard, "targetUserId" | "status">,
  allowedUserIds: Pick<ReadonlySet<string>, "has">
): "ok" | "not-allowed" | "not-target" | "closed" {
  if (card.status !== "open") return "closed";
  if (!allowedUserIds.has(userId)) return "not-allowed";
  if (card.targetUserId && card.targetUserId !== userId) return "not-target";
  return "ok";
}

/** Default: one person, one pick (`maxClicks` 1). `targetUserId` does not change this. */
export function isChoiceSingleUser(card: Pick<ChoiceCard, "maxClicks">): boolean {
  return card.maxClicks <= 1;
}

export function selectedChoiceLabel(card: ChoiceCard): string | null {
  const indices =
    card.lastOptionIndices && card.lastOptionIndices.length > 0
      ? card.lastOptionIndices
      : card.lastOptionIndex == null
        ? null
        : [card.lastOptionIndex];
  if (!indices) return null;
  const labels = indices
    .map((i) => card.options[i]?.label)
    .filter((l): l is string => Boolean(l));
  return labels.length > 0 ? labels.join(", ") : null;
}

/** Single-user closed/cancelled cards drop action rows instead of leaving dead buttons. */
export function choiceCardHideButtons(card: ChoiceCard): boolean {
  return isChoiceSingleUser(card) && card.status !== "open";
}

export function renderChoicePanel(card: ChoiceCard, statusLabel?: string): StructuredPanel {
  const title = `🗳️ ${card.title}`.slice(0, 256);
  const description = card.body ? card.body.slice(0, 4096) : undefined;
  const color = card.status === "open" ? 0x5865f2 : 0x99aab5;
  const selected = selectedChoiceLabel(card);
  const who = card.lastClickerName;

  if (isChoiceSingleUser(card)) {
    const fields: NonNullable<StructuredPanel["fields"]> = [];
    if (card.status === "exhausted" && selected) {
      fields.push({
        name: "Selected",
        value: who ? `**${selected}** · ${who}` : `**${selected}**`,
      });
    }
    if (card.status !== "open" && (statusLabel || card.status === "cancelled")) {
      fields.push({ name: "Status", value: statusLabel ?? "Cancelled" });
    }
    const footer =
      card.status === "open"
        ? isChoiceMultiSelect(card)
          ? "Select one or more"
          : "Pick one"
        : statusLabel ?? (card.status === "exhausted" ? "Done" : "Cancelled");
    return { color, title, ...(description ? { description } : {}), fields, footer };
  }

  const last = who ? ` · last: ${who}` : "";
  const status =
    statusLabel?.toLowerCase() ?? (card.status === "open" ? "open" : card.status === "exhausted" ? "closed" : "cancelled");
  return {
    color,
    title,
    ...(description ? { description } : {}),
    fields: [],
    footer: `${card.clickCount}/${card.maxClicks} · ${status}${last}`,
  };
}

export function choiceLayoutCapError(options: ReadonlyArray<Pick<ChoiceOption, "kind">>): string | null {
  const hasCustom = options.some((o) => o.kind === "custom");
  const cap = hasCustom ? 24 : 25;
  if (options.length < 1) return "at least one option is required";
  if (options.length > cap) {
    return hasCustom
      ? `Discord choice layout limit: at most 24 options when a custom option is present (got ${options.length})`
      : `Discord choice layout limit: at most 25 options (got ${options.length})`;
  }
  return null;
}
