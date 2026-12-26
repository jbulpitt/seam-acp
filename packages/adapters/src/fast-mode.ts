/** Fast-mode wire descriptors; support comes only from live configOptions. */

/** ACP session config id claude-agent-acp exposes Fast mode under. */
export const FAST_MODE_CONFIG_ID = "fast";
/** Select value that enables Fast; boolean options use the corresponding bool. */
export const FAST_MODE_ON = "on";
/** Value that disables Fast. */
export const FAST_MODE_OFF = "off";

/** The advertised value that turns Fast on: `on`, or `fast` from codex-acp 2.17.
 *  Never another tier. Any value but `offValue` reads as on. */
export function fastModeOnValue(advertised: ReadonlyArray<string>): string | undefined {
  return ["on", "fast"].find((value) => advertised.includes(value));
}

/** Eligibility is not proof: the current model must advertise this option. */
export interface FastModeDescriptor {
  /** ACP session config id. */
  readonly configId: string;
  /** Value that enables it, when the session offers it: see `fastModeOnValue`. */
  readonly onValue: string;
  /** Value that disables it (`off`). */
  readonly offValue: string;
  /** Omitted preserves Claude's fresh-session policy. */
  readonly applicationMode?: "live" | "newSession";
}

/** The descriptor every direct-Anthropic Claude profile declares. */
export const CLAUDE_FAST_MODE: FastModeDescriptor = {
  configId: FAST_MODE_CONFIG_ID,
  onValue: FAST_MODE_ON,
  offValue: FAST_MODE_OFF,
};

export const CODEX_FAST_MODE: FastModeDescriptor = {
  configId: "fast-mode",
  onValue: FAST_MODE_ON,
  offValue: FAST_MODE_OFF,
  applicationMode: "live",
};

/** Compatibility only for hosts that omit the Fast declaration. */
export function resolveLegacyControllerFastMode(
  id: string,
  metadata: { claudeSessionOptions?: unknown; fastMode?: FastModeDescriptor | null } | undefined,
  supplied?: FastModeDescriptor,
): FastModeDescriptor | undefined {
  if (id === "claude" || id.startsWith("claude-") || metadata?.claudeSessionOptions) {
    return metadata?.fastMode ?? supplied ?? (id === "claude" ? CLAUDE_FAST_MODE : undefined);
  }
  if (id.startsWith("copilot")) return supplied;
  if (id === "codex" || id.startsWith("codex-")) {
    return metadata?.fastMode ?? supplied ?? (id === "codex" ? CODEX_FAST_MODE : undefined);
  }
  return supplied;
}
