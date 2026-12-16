# Spoken excerpts on Discord and Google Chat

Use the built-in MCP tool `tts_attach` to prepare one spoken passage for your
current turn’s final reply. Automatic TTS can be off. Choose the spoken
excerpt independently of the written explanation:

```js
tts_attach({ text: "Repeat after me. Buenos días." })
```

Write your final reply normally after the tool returns. Do not copy a file path
or emit an attachment fence. The tool returns a receipt with `prepared: true`,
`delivered: false`, the turn id, filename and byte count. Preparation means the
clip has been encoded and saved for this response; it does not claim that
the chat platform has received or played it.

For spoken substitutions and measured pauses, use the SSML argument instead:

```js
tts_attach({ ssml: '<speak>Repeat after me.<break time="500ms"/><sub alias="Doctor">Dr.</sub> Lee.</speak>' })
```

The supported [W3C SSML](https://www.w3.org/TR/speech-synthesis11/) subset is:

- One `<speak>` root containing text, `<sub>` and empty `<break>` elements.
  Optional root attributes are `version="1.0"` or `version="1.1"`, and
  `xmlns="http://www.w3.org/2001/10/synthesis"`.
- `<sub alias="spoken words">written words</sub>` substitutes its nonempty
  alias before synthesis. Its contents must be plain text.
- `<break time="500ms"/>` or `<break time="0.5s"/>` inserts that duration of
  silence into PCM audio. Durations are finite nonnegative decimal numbers in
  milliseconds or seconds. Consecutive text and substitutions are synthesized
  together; pauses divide the speech segments. One Ogg Opus clip is encoded.
- XML entities and CDATA text are supported. Unsupported elements or
  attributes, document types, malformed XML, missing aliases, invalid durations
  and empty speech return an error before a provider request.

The `text` argument is always literal text, including angle brackets. Neither
input mode applies automatic TTS's identifier substitutions or paraphrasing
instructions. The selected passage is not clipped. The existing 4,000 spoken
character limit applies after SSML substitutions. An encoded file exceeding
Discord's [25 MiB request-size ceiling](https://docs.discord.com/developers/resources/message#create-message)
returns an error; shorten the passage. Any smaller host-specific upload limit
is reported by the platform when the attachment is delivered.

The same provider, TTS model override, effective thread voice, pace and style
resolver, Gemini synthesis service and Ogg encoder serve automatic and explicit
speech. Authentication or provider errors are returned with their real cause;
continue with the written reply when audio cannot be prepared.

Each turn permits one clip. Repeating the identical request in that turn joins
the pending preparation or reuses its saved receipt, including after
reattachment. A different second request returns an error and retains the first
clip. A failed request retains its error rather than silently sending it to the
provider again. An interrupted preparation whose provider acceptance is unknown
is reported honestly and is not blindly synthesized again.

Successful explicit speech satisfies only that turn's automatic-audio check.
It does not enable TTS or change subsequent turns' settings. Cancellation
discards pending output. Prepared output is bound to the requesting attempt and
ACP session; it cannot move to the next response.

In Google Chat, the clip follows the written answer in the same space or topic.
Seam uploads the Ogg Opus clip directly under the joined media account even
when other files use Drive. Without a joined media account, the regular file
route applies. Audio-only replies send just the file. Chat controls playback.
A delivery retry checks for the existing post using its message ID.

In Discord, the clip is an ordinary playable `.ogg` attachment on the final written reply,
including the last streamed or split message. Audio-only completion is also
supported. Existing reply attachments are retained and delivery retries do not
append a second copy. Discord's [native voice-message
format](https://docs.discord.com/developers/resources/message#voice-messages)
allows only the audio attachment, so combined text and audio use an ordinary
message.
