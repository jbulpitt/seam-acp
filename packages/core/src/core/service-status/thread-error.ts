import { redactSecrets, sanitizeErrorMessage } from "./http.js";

// Discord suppresses pings when sending; Google Chat would act on `<users/all>`.
const noMentions = (text: string): string => text.replace(/<(?=users\/)/g, "‹");

/** Redacted and unable to ping, at whatever length it is. */
export const redactedError = (message: string): string => noMentions(redactSecrets(message));

/** A provider's error as people read it in a thread: redacted, one capped line, unable to ping. */
export const threadErrorDetail = (message: string, maxLength?: number): string =>
  noMentions(sanitizeErrorMessage(message, maxLength));

/** That error, and what to do when the conversation no longer fits the model. */
export function threadErrorText(message: string, platform: string, errorKind?: string): string {
  const tooLong = errorKind === "context_length"
    // Claude's and Codex's wordings, for callers that have only the string.
    || /prompt is too long|ran out of room in the model's context window|context_length_exceeded/i.test(message);
  const next = !tooLong ? "" : platform === "google-chat"
    ? "\nThis conversation is too long for the model. `/new` starts a fresh one."
    : "\nThis conversation is too long for the model. `/seam config reset` starts this thread over without its history.";
  return `${threadErrorDetail(message)}${next}`;
}
