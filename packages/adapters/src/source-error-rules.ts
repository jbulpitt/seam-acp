import type { ErrorRule } from "./error-resolver.js";

/** Shared by controller and child-owned recovery before either retries. */
export const GROK_SPENDING_LIMIT_RULE: ErrorRule = Object.freeze({
  id: "grok_spending_limit",
  when: Object.freeze({ errorKind: "quota_exhausted", sourceKind: "personal-team-blocked:spending-limit" }),
  then: Object.freeze({
    transience: "terminal", startRung: 5, action: "stop", needsHuman: "unknown",
    charged: "unknown", sideEffects: "unknown", sessionUsable: "unknown",
  }),
});
