# Interactive prompts (frozen choice cards)

Canonical **agent** how-to. The Discord preamble and MCP blurbs stay one-liners;
**this file is the spec**. Do not wait for the harness to teach you.

Consuming projects pin this raw URL in their context library:

`https://raw.githubusercontent.com/jbulpitt/seam-acp/main/docs/agent-guides/interactive-prompts.md`

Pin to a tag or commit SHA if a class must not drift with `main`. Overlay only
**this course** (persist paths, tokens). Do not fork the protocol.

---

## The basic use (do this first)

A choice card is a **structured question in the same live thread**: Approve /
Reject, pick a plan, pick a topic. Someone clicks; **this thread** gets one
prompt; the card **shows what they picked and the buttons go away**.

When referring to an earlier card or message, use its returned jump link instead of saying 'above'.

That is the default. Use it constantly for student feedback and for
build-workflow check-ins. Cross-thread routing and isolated runs are later in
this file; HTTP submissions have a separate guide. Skip them until needed.

Publish with MCP `create_choice` or a `seam-choice` fence (stripped from
chat; the card is a follow-up in **this** thread):

Only handoff turns suppress choice cards and return their questions to the
caller. Forward and report-back turns can publish cards through either path.

```json
{
  "title": "Does this explanation make sense?",
  "options": [
    { "label": "Yes — continue", "kind": "prompt", "payload": "Student said continue. Next topic." },
    { "label": "No — explain again", "kind": "prompt", "payload": "Student wants another explanation. Slow down." }
  ]
}
```

That is enough. `defaultTarget` is **live** (this thread). `maxClicks` is **1**
(single-user). After one click: selected label is on the card, components are
**removed**, not left disabled.

Custom (typed) option:

```json
{
  "title": "What should we try next?",
  "options": [
    { "label": "Quiz me", "kind": "prompt", "payload": "Give a short quiz on the last topic." },
    { "label": "Type a question…", "kind": "custom" }
  ]
}
```

`kind: "custom"` opens a modal. The typed text **is** the payload (≤4000).

---

## Single-user vs multi-user

**Default is single-user.** One person, one pick. `targetUserId` (restrict
*who* may click) does **not** change this — it is still one pick, then the
card closes visually.

- Normal card (almost always): omit `maxClicks` (1).
- Only one named person may click: set `targetUserId`, still omit `maxClicks`.
- Class / several teammates each pick: `maxClicks` > 1 (cap 100).

**Use multi-user only when several people should each submit a distinct
click** — for example a class quiz or stand-up vote.
Then buttons **stay** until the cap; footer is `clicked/max`. One click per
Discord user even then.

If you are not sure, leave `maxClicks` off.

---

## Multi-select (several options, one Confirm)

Set `select: { min?, max? }` to publish a **dropdown + Confirm** instead of
one-click buttons. The user ticks several options, clicks Confirm, and **one
combined prompt** is emitted. The card then shows `Selected: A, B, C` and the
components go away.

```json
{
  "title": "Which topics should we cover?",
  "select": { "min": 1, "max": 3 },
  "options": [
    { "label": "Loops", "kind": "prompt", "payload": "Cover loops next." },
    { "label": "Recursion", "kind": "prompt", "payload": "Cover recursion next." },
    { "label": "Testing", "kind": "prompt", "payload": "Cover testing next." }
  ]
}
```

- Omitted `min` is **1**. Omitted `max` is `options.length`. Both clamp to
  `[1, min(options.length, 25)]`. `min` must be ≤ `max`.
- **All options must be `kind:"prompt"`.** `select` + `custom` is rejected.
- **`select` + `maxClicks>1` is unsupported (v1)** and is rejected. Multi-select
  is still one person, one Confirm (default `maxClicks` 1).
- Destination is the card `defaultTarget`. Per-option `target` does not apply
  to a combined pick.
- Pending ticks are in-memory (reset on restart). The card itself survives
  restart as a multi-select.

Emitted body:

```
<seam-choice>
Card <id> options "Loops, Recursion" clicked by <name> (id <snowflake>).
Authoring thread: <channelRef>. Destination: live|isolated|thread <id>.
</seam-choice>

Selected: Loops, Recursion
Cover loops next.
Cover recursion next.
```

---

## JSON (full)

```json
{
  "title": "Ship this?",
  "body": "Optional text on the card. Not emitted.",
  "maxClicks": 1,
  "targetUserId": null,
  "defaultTarget": { "type": "live" },
  "options": [
    {
      "label": "Approve",
      "kind": "prompt",
      "payload": "Approved. Merge and redeploy."
    }
  ]
}
```

- `title` required, ≤256 (Discord embed title limit). `options` 1–25
  (≤24 if any option is `custom`, for the Discord choice layout).
- `label` required, non-empty, ≤500 characters (Seam's sanity bound).
- `kind: "prompt"` requires non-empty `payload`. `kind: "custom"` ignores payload.
- `target` omitted → `defaultTarget` → `{ "type": "live" }`.
- `select: { min?, max? }` ⇒ multi-select dropdown + Confirm (see above). Cannot
  combine with `custom` or `maxClicks>1` (v1).

Long labels are accepted, frozen and returned **in full** with the selected
payload. Discord buttons use word-boundary ellipses within their 80-character
limit; dropdown labels and overflow descriptions each fit 100 characters.
If any label exceeds 80 characters, every option's full text is numbered in
the card's message body. Large lists continue in preceding messages, each
within Discord's 2,000-character content limit; controls use matching numbers.
The full list stays visible after a click or cancellation. These are display
excerpts, not changes to the stored labels or payloads.
[Discord component limits](https://docs.discord.com/developers/components/reference).

Google Chat keeps full button/selection text and also shows the numbered full
list for long labels. Google publishes no per-button text character cap in its
[Button schema](https://developers.google.com/workspace/chat/api/reference/rest/v1/cards#Button);
its [32 KB cards limit](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages)
still applies, and provider errors retain their cause.

---

## Destinations (when you outgrow live-this-thread)

- **`live`** (default) — this card’s Discord thread. Queues behind a busy turn;
  does not abort it.
- **`isolated`** — throwaway ACP session. Output in the **card’s** thread.
  Inherits authoring agent/model/cwd. Not listed in `/seam sessions`.
- **`thread`** — another seam thread by snowflake (`threads()`). Always live
  there. Unknown/gone → click not consumed.

For live-thread delivery, the selected card shows **Waiting** while its prompt
is queued, **Started** on admission and **Completed** on success. The target's
turn status card changes **Waiting → Working → Done** on the same message.

Do not use `parked_prompts` for this.

---

## Who may click / who may author

- Click: `DISCORD_ALLOWED_USER_IDS` (includes restricted participants), unless
  `targetUserId` is set.
- Author / cancel: **not** restricted participants. User turns, report-backs,
  wakes and schedules may author. Worker turns requested by another agent
  (`handoff`, `forward`, `steer`) cannot publish cards: put questions in the
  result for the caller to decide or ask the user. `create_choice` returns the
  requesting origin and this explanation; a `seam-choice` fence becomes a plain-text
  question and option labels in the result instead of a card.
- Cancel: MCP `cancel_choice({ choiceId })` or `/seam workflows cancel-choice:<id>`.

---

## Emitted prompt

```
<seam-choice>
Card <id> option "<label>" clicked by <name> (id <snowflake>).
Authoring thread: <channelRef>. Destination: live|isolated|thread <id>.
</seam-choice>

<payload or typed custom text>
```

---

## Delegated agent review of existing cards

An owner can delegate routine project choices to a portfolio/reviewer **thread**.
In the deployment's existing `CHANNEL_PRESETS_FILE`, add raw channel-ID arrays
to that reviewer's thread entry (not to a channel entry):

```json
{
  "threads": {
    "REVIEWER_THREAD_ID": {
      "projectChannels": ["PROJECT_CHANNEL_ID"],
      "choiceSelectionChannels": ["PROJECT_CHANNEL_ID"]
    }
  }
}
```

Replace the placeholders with numeric Discord IDs. `projectChannels` grants
project discovery/history visibility; `choiceSelectionChannels` explicitly
delegates selection of ordinary cards in that project. Reading a project alone
never grants selection. Both are owner configuration, hot-reloaded by the
existing presets loader; agents cannot self-grant through `config_propose`.
Remove a selection channel to revoke it, including for cards already published.
No card replacement is needed. A reviewer thread's location/model can be
configured normally; the selection is attributed to its authenticated agent
and session, never to the owner or a caller-supplied human ID.

The project agent publishes its normal `create_choice` card. For example,
place a **synthetic** draft in `body` and use frozen prompt options such as
“Send as drafted” / “Revise”; each payload tells the originating agent which
existing workflow to continue. Delegation does not create a sending connector
or grant any new sending permission. The originating workflow still owns its
usual sender authorization. For tests, payloads should simply return a fixture
status such as `DRAFT_ACCEPTED`, with no external send.

The delegated reviewer uses:

```json
{ "tool": "list_choices", "arguments": { "channel": "PROJECT_CHANNEL_ID" } }
{ "tool": "get_choice", "arguments": { "choiceId": "RETURNED_CHOICE_ID" } }
{ "tool": "select_choice", "arguments": { "choiceId": "RETURNED_CHOICE_ID", "optionIndex": 0 } }
```

`get_choice` also works with an existing card ID supplied by another agent.
Read the full frozen option labels/payloads and source jump link first. Indices
are zero-based. Multi-select cards accept `optionIndices: [0, 1]` as their
existing combined Confirm; custom options accept `customText`. A custom response
cannot override a frozen prompt option's payload.

Selections share the human click's durable first claim, ordinary option dispatch
and card update. A human race or repeated tool call cannot take a single-use
card twice. The original card shows **Agent agent@host** and its selected option;
`get_choice` returns that attribution and the existing delivery ID/state so the
reviewer can observe completion without a new completion system. There is no
new general decisions ledger.

Cards in projects without selection delegation remain human-only. Cards with a
named `targetUserId` remain reserved for that human. Controller reauth and
parked-turn recovery cards retain their existing human recovery handlers;
project-choice delegation does not add session administration.

---

## HTTP ingest is a separate workflow

If a microsite or service must submit work over HTTP, continue with the
canonical guide:

`https://raw.githubusercontent.com/jbulpitt/seam-acp/main/docs/agent-guides/interactive-ingest.md`

It covers both a choice card with an ingest token and a reusable headless
endpoint. Do not load that protocol for an ordinary in-thread decision.
