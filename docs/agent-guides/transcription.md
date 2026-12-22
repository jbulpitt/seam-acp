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

If only `SEAM_GEMINI_VERTEX_LIVE_STT_MODEL` is explicitly set, Developer streaming
keeps that legacy override. An explicit `SEAM_GEMINI_LIVE_STT_MODEL` takes
precedence for Developer streaming; it does not change Vertex selection.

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

## Account and data routing

The opt-in is deployment-wide, not a per-thread setting. Do not change a clinic
controller's speech provider to enable it for one thread. With `developer`, the
original voice-note bytes (base64), configured vocabulary and speaker name go to
`generativelanguage.googleapis.com`, authorized and billed through the project
owning `SEAM_GEMINI_API_KEY`. Streaming uses that same key; a unary fallback
resends the captured clip under the same provider. No AGY login is involved.
With `vertex`, audio stays on the existing configured Vertex project/global
endpoint using ADC and `x-goog-user-project`; this change adds no cross-provider
fallback. Source code cannot establish which account owns a deployed API key.

Google's [current deprecation list](https://aistudio.google.com/docs/deprecations)
still lists the old transcription defaults without an announced shutdown. It
also states that API requests to `gemini-3.7-flash` automatically route to
`gemini-3.8-flash`. The existing fallback string is unchanged; do not interpret
it as verification of the model Google actually served.

On provider failure, the user sees the returned cause in the failure line and
the prompt carries a failure note rather than an invented transcript. The
original message/audio remains on its chat platform; Discord also includes the
original signed CDN link, which can expire. This is not a new durable audio
archive or a guarantee of later download availability.
