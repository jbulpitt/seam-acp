import type { MessageLink } from "../../platforms/chat-adapter.js";
import type { ChoiceCard } from "./types.js";

export interface ChoiceSelectionInput {
  choiceId: string;
  optionIndex?: number;
  optionIndices?: number[];
  customText?: string;
}

export type ChoiceReview = Pick<ChoiceCard,
  "id" | "title" | "body" | "channelRef" | "parentRef" | "status" | "defaultTarget" |
  "targetUserId" | "maxClicks" | "clickCount" | "select"> & MessageLink & {
  options: Array<ChoiceCard["options"][number] & { index: number }>;
  canSelect: boolean;
  selectedBy: { id: string; name: string | null } | null;
  delivery: { dispatchId: string; state: string; outcome?: string } | null;
};
export type ChoiceReviewResult = { ok: true; card: ChoiceReview } | { ok: false; error: string };
export type ChoiceListResult = { ok: true; cards: ChoiceReview[] } | { ok: false; error: string };
export type ChoiceSelectionResult =
  | { ok: true; dispatchId: string; card: ChoiceReview }
  | { ok: false; error: string };
