/**
 * #1098 pilot: agy's own ACP server (`agy acp`) over stdio, one process per
 * session. Shares the `agy` adapter's launch runtime and model list, not its
 * shim or stores.
 */
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { asLocalAdapter, type AgentAdapter } from "../agent-profile.js";
import type { AgyLaunchRuntime } from "../agy-native-runtime.js";
import { makeAgyProfile } from "./agy.js";

export function makeAgyAcpProfile(opts: { runtime: AgyLaunchRuntime; defaultModel: string }): AgentAdapter {
  const agy = makeAgyProfile({ ...opts, id: "agy-acp", displayName: "Antigravity (ACP)" });
  return asLocalAdapter({
    id: agy.id,
    // Not "agy": the controller keys shim-only behaviour on that harness.
    harness: "unknown",
    provider: agy.provider,
    account: agy.account,
    displayName: agy.displayName,
    defaultModel: agy.defaultModel,
    catalog: agy.catalog,
    effort: agy.effort,
    sessionMetaCodec: "unknown",
    errorClassifier: "agy",
    classifyError: agy.classifyError,
    // The model is set on the session; MCP servers arrive with it too.
    spawn(_model, _effort, _mcpServers, slot) {
      // The start folder joins the session's workspace, so it must be the session's.
      return opts.runtime.prepare(["acp"], slot?.cwd ?? process.cwd(), {
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      }).spawn() as ChildProcessByStdio<Writable, Readable, Readable>;
    },
  });
}
