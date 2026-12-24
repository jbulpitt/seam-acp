import type { McpInvocation } from "../mcp-registry.js";
import type { Plugin } from "../types.js";
import { NATIVE_ELICITATION_PREFIX, type RequestOwner } from "./requests.js";
import type { NativeElicitation } from "./service.js";

export function createNativeElicitationPlugin(
  service: NativeElicitation,
  currentOwner: (call: McpInvocation) => RequestOwner,
): Plugin {
  const common = {
    access: "read-only",
    authorization: "user",
    available: ({ platform }: Pick<McpInvocation, "platform">) => platform === "discord" || platform === "google-chat",
  } as const;
  let timer: NodeJS.Timeout | undefined;
  let sweep: Promise<void> | undefined;

  async function invoke(run: () => Promise<object>) {
    try {
      const result = await run();
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      return { isError: true, content: [{ type: "text" as const,
        text: error instanceof Error ? error.message : "Native elicitation is unavailable." }] };
    }
  }

  return {
    id: "native-elicitation", apiVersion: 1, builtin: true, internal: true,
    contributions: {
      mcp: [{
        ...common,
        descriptor: {
          name: "request_native_input",
          description: "Ask the current human for confidential details in a native Discord modal or private Google Chat card. Use labels only, and give a secret field kind password or code. Logins are accepted only on platforms this deployment allows; tokens and API keys never are.",
          inputSchema: {
            type: "object", required: ["reason", "fields"], additionalProperties: false,
            properties: {
              reason: { type: "string", minLength: 1, maxLength: 45 },
              fields: {
                type: "array", minItems: 1, maxItems: 5,
                items: {
                  type: "object", required: ["name", "label"], additionalProperties: false,
                  properties: {
                    name: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,47}$" },
                    label: { type: "string", minLength: 1, maxLength: 45 },
                    style: { type: "string", enum: ["short", "paragraph"] },
                    required: { type: "boolean" },
                    kind: { type: "string", enum: ["text", "password", "code"] },
                  },
                },
              },
            },
          },
        },
        instruction: "Use request_native_input for confidential text details. Set each field's kind (text, password or code). End the turn after the request and wait for the automatic continuation. If a login is refused on this platform, use the provider's sign-in or the credential store.",
        handle: call => invoke(() => service.request(currentOwner(call), call.args)),
      }, {
        ...common,
        descriptor: {
          name: "cancel_native_input",
          description: "Close an open native form for the current requester in the same session.",
          inputSchema: { type: "object", required: ["requestId"], additionalProperties: false,
            properties: { requestId: { type: "string", format: "uuid" } } },
        },
        instruction: "Use cancel_native_input({requestId}) to withdraw a pending request.",
        handle: call => invoke(() => service.cancel(currentOwner(call), String(call.args.requestId))),
      }],
      components: [{
        namespace: NATIVE_ELICITATION_PREFIX, lifetime: "persistent", types: ["button", "modal"],
        access: "read-only", authorization: "user",
        platformUsers: true,
        submitsWhileRestarting: true,
        acknowledgement: event => event.kind === "button" &&
          event.customId.startsWith(NATIVE_ELICITATION_PREFIX + "open:") ? "modal" : "ephemeral",
        handle: event => service.interact(event),
      }],
      jobs: [{
        name: "native-elicitation-expiry", phase: "after-admission", intervalMs: 15_000,
        start({ intervalMs }) {
          const tick = () => {
            sweep ??= service.sweep().finally(() => { sweep = undefined; });
          };
          timer = setInterval(tick, intervalMs);
          timer.unref();
          tick();
        },
        stop() { clearInterval(timer); },
        async drain() { await sweep; },
      }],
    },
  };
}
