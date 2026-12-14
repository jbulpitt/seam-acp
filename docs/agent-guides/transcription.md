# Inbound speech transcription

Discord and Google Chat voice notes share unary transcription. With the existing
Developer API key configured, opt in with:

```dotenv
SEAM_GEMINI_SPEECH_PROVIDER=developer
SEAM_GEMINI_STT_MODEL=gemini-transcribe-1
```

This selects the documented [Interactions transcription API](https://aistudio.google.com/docs/transcribe)
with Smart settings. Configured vocabulary and the voice-note speaker label are
normalized, deduplicated and capped at Seam's existing 100 terms. Raw PCM from
streaming fallback retains its sample rate using the documented L16 MIME type.
Synthetic tests establish request transport, not recognition or provider acceptance.

The unary default remains `gemini-3.5-transcribe`. Old dedicated names and custom
generic models retain their paths. Transient dedicated failures still report
fallback to `gemini-3.7-flash`; that generic request does not carry dedicated
vocabulary settings. Original audio and visible transcription failures are preserved.

Thread Voice and Voice Console select streaming models independently:

- Developer: `SEAM_GEMINI_LIVE_STT_MODEL`, default `gemini-3.5-transcribe-live`.
- Vertex: `SEAM_GEMINI_VERTEX_LIVE_STT_MODEL`, unchanged preview default.

If a Developer streaming override was previously stored in the Vertex setting as
a workaround, select it explicitly in `SEAM_GEMINI_LIVE_STT_MODEL` instead.

`SEAM_GEMINI_STT_MODEL` also selects Developer unary fallback for streaming.
Vertex retains its separate unary model, project, location and ADC configuration;
this opt-in does not migrate endpoints or regions.

## New Live model remains pending

Do not select `gemini-transcribe-live-1` as a compatibility migration yet.
[Its SMART finals](https://aistudio.google.com/docs/live-api/live-transcribe#server-response-fields)
replace cumulative session text, including clearing it to empty. Seam dispatches
nonempty finals as individual utterances. That needs a separate reviewed decision
and multi-turn, empty-replacement, exactly-once, cancellation and rotation checks.
No new Live mode, transcript filter or model default is introduced here.

Real audio, requested/accepted models, vocabulary effectiveness, usage and cleanup
need separately coordinated acceptance. Inbound STT is distinct from outbound TTS
and voice-to-voice Live Help.
