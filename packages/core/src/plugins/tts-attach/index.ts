import type { Plugin } from "../types.js";
import type { McpInvocation } from "../mcp-registry.js";
import { invalidArgumentError } from "../../lib/invalid-argument.js";
import type { SpeechInput } from "../../core/audio/speech-input.js";
import type { ReplyAudioReceipt } from "../../core/audio/explicit-reply-audio.js";

export function createTtsAttachPlugin(prepare: (caller: McpInvocation, input: SpeechInput) => Promise<ReplyAudioReceipt>): Plugin {
  return { id: "tts-attach", apiVersion: 1, builtin: true, internal: true, contributions: { mcp: [{
    descriptor: { name: "tts_attach", description: "Prepare one playable speech clip for this turn's final Discord or Google Chat reply, even with auto TTS off. Supply text OR SSML (speak, sub alias, break time). Preparation is not delivery. Identical calls reuse the clip; a different second passage is refused.",
      inputSchema: { type: "object", properties: { text: { type: "string", minLength: 1 }, ssml: { type: "string", minLength: 1 } },
        oneOf: [{ required: ["text"] }, { required: ["ssml"] }], additionalProperties: false } },
    access: "read-only", authorization: "user", available: invocation => invocation.platform === "discord" || invocation.platform === "google-chat",
    instruction: "tts_attach({text}) or tts_attach({ssml}) prepares one spoken excerpt on your current turn's final reply. Discord attaches it to the message. Google Chat sends it alongside the reply. Works with auto TTS off. Write your final normally: no attachment fence or path. SSML supports a speak root, sub alias and break time in ms/s. Same request is deduplicated; a different second request in one turn is refused.",
    handle: async invocation => {
      const { args } = invocation;
      if (Object.keys(args).some(key => key !== "text" && key !== "ssml") ||
          (typeof args.text === "string") === (typeof args.ssml === "string") ||
          (args.text !== undefined && typeof args.text !== "string") || (args.ssml !== undefined && typeof args.ssml !== "string")) {
        throw invalidArgumentError(new Error("Provide exactly one nonempty string, text or ssml, and no other arguments."));
      }
      try {
        const result = await prepare(invocation, args as SpeechInput);
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] };
      }
    },
  }] } };
}
