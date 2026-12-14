import { resolveThreadTtsVoice, resolveThreadTtsPace, resolveThreadTtsStyle, type Config } from "../../config.js";

/** Both automatic and explicit reply speech use the same effective settings. */
export function replyTtsSettings(config: Config, threadId: string) {
  return {
    provider: config.SEAM_GEMINI_SPEECH_PROVIDER,
    apiKey: config.SEAM_GEMINI_API_KEY,
    vertexProjectId: config.SEAM_GEMINI_VERTEX_PROJECT_ID,
    vertexLocation: config.SEAM_GEMINI_VERTEX_LOCATION,
    model: config.SEAM_GEMINI_TTS_MODEL,
    voice: resolveThreadTtsVoice(config, threadId) ?? config.SEAM_GEMINI_TTS_VOICE,
    pace: resolveThreadTtsPace(config, threadId),
    style: resolveThreadTtsStyle(config, threadId),
  };
}
