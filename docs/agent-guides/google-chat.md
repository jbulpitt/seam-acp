# Google Chat

Seam's Google Chat integration is an optional MVP alongside Discord. It uses
service-account app authentication and a Cloud Pub/Sub pull subscription, so
the controller does not need a public inbound HTTP endpoint. Discord remains
configured on the same controller.

## Conversations and sessions

New sessions live in named Spaces. Use `/new` wherever the app listens, or send
a plain DM / @mention in an externally managed Space: Seam creates a private
session Space, adds the requester as manager, and binds one ACP session to its
root. Automatic launches use that message as the first prompt and title.
`/new` creates an empty session and replies with its Space link.

Every native thread inside that Space shares the same session. By default a new
message waits for the running turn, as in Discord. In Interrupt mode, described
below, it replaces that turn, whose card settles as Interrupted. A top-level prompt gets top-level output; a native-thread prompt gets its status,
text and files in that thread. Each admitted prompt retains its own target
through queuing, controller restart and bridge reattachment. Previously admitted
work that has not been superseded recovers in admission order. Native-thread
prompts include a short root-context header: local delivery metadata for Seam
roots, otherwise one history read. A failed context read logs Google's actual
cause and admits the original prompt without a header.

Existing DM-thread and Space-thread sessions continue until manually moved;
new messages never create another thread-bound session.

Chat uses the same agent runtimes as Discord. Its MVP permission policy is
`always`: tool requests are approved without permission cards. Configure
allowed users before enabling the integration.

The shared `configure_thread(..., { fastMode })` control also applies to Chat
session Spaces. Codex toggles its live `fast-mode` option without replacing the
ACP session; Claude keeps its fresh-session policy. Availability follows the
current live model's advertised option, and Chat status cards show Fast only
from the observed runtime state. This does not add a Chat slash command or
change org launch defaults.

### Shared spaces

Manually added Spaces remain mention-only outside legacy session threads.
Only an exact session row bound to the Space root admits every human message.
The user allowlist still applies. Bot replies and messages from users outside
that allowlist are not admitted. Direct mentions and Workspace deliveries share one durable message
identity, so receiving both does not start two turns. Human and other-app
mentions remain in the prompt; annotated Seam mentions are stripped.

Subscriptions are created on membership or discovered at startup, renewed
before Google's returned expiry, and deleted on removal. Failed renewals log
Google's cause and retry with backoff; after expiry, they recreate the
subscription. Space metadata and renewal deadlines are stored in Seam's
database; startup reconciles them with Google before rearming timers.
Name-only message events are hydrated through the Chat API, or skipped with
the actual fetch cause logged.

Native threads/topics are delivery destinations, not new session bindings.
Unthreaded Spaces send top-level output. `/new` works there too: it creates a
different session Space and leaves the current one alone. Google's permanent
thread-reply limit sends the answer top-level in the same Space, and subsequent
output for that turn stays top-level; the root binding and ACP session do not
change. Legacy thread-bound sessions retain their previous continuation behavior.

The registered `/new`, `/cancel`, `/agent`, `/model`, `/repo` and `/effort` commands work in spaces
without an @mention. The existing user allowlist still applies to prompts,
commands and card clicks. Shared-space permissions remain `always`; this
slice does not add permission cards or change the platform default.

## Recover a conversation

- `/rebuild` stops the active reply and starts a fresh conversation using the
  Space's history. A card shows progress. If rebuilding fails, the old
  conversation stays available and the command gives the reason.
- `/reset` asks for one confirmation, then stops the active reply and starts
  fresh. Chat messages stay in the Space. Use `/rebuild` to bring that history
  back into the conversation.
- `/cancel` stops the current reply and clears the waiting message batch.
  Seam forces the reply to stop if it ignores the usual cancellation grace period.

Reset and rebuild work in named Spaces. Both keep settings and schedules.
Waiting messages run after the operation.

In Google Chat API → Configuration → Commands, add these **Slash command**
entries with **Open a dialog** unchecked:

- `/rebuild`, ID **11**, description `Rebuild from this Space's history`.
- `/reset`, ID **12**, description `Start a fresh conversation in this Space`.

`/cancel` keeps ID **2** and its existing registration.

## Space teammates

In a Google Chat session, call `spaces()` to discover bound shared Space roots.
Each entry includes the canonical `spaces/<id>` target, display name, available
Space link, session identity, current agent/host/model, self marker and busy
state. Deleted Spaces are `gone`; an unsuccessful access check is `unavailable`
and includes Google's cause. Neither is presented as an idle teammate. Native
topics share their root's entry. DMs and legacy topic bindings are not separate
Space agents in this roster.

Use the canonical target when names repeat or a bare ID could name Discord:

```js
handoff({ worker: "spaces/QA_ID", prompt: "Check the synthetic release fixture." })
forward({ to: "https://chat.google.com/room/QA_ID", content: "Review this fixture.", reportBack: false })
handoff({ worker: "spaces/QA_ID", prompt: "Check it.", returnTo: "spaces/REVIEW_ID" })
```

The supported Space URLs include the native browser address
`https://chat.google.com/u/<account>/app/chat/<id>`,
`https://chat.google.com/room/<id>`,
`https://chat.google.com/u/<account>/room/<id>`, and the corresponding
`#chat/space/<id>` links. An already-bound bare Chat ID still works; Discord
keeps precedence for ambiguous bare IDs. Legacy topic-bound Chat IDs retain
their prior routing. Discord snowflakes and named presets keep their existing
meaning, for example `handoff({ worker: "123456789012345678", prompt: "…" })`
and `handoff({ worker: "reviewer", prompt: "…" })`.

A live handoff or forward waits behind the destination's existing turn, uses
its existing session, and publishes progress and output there. Unless disabled
with `reportBack: false`, one correlated result continues the originating
session (or the explicit `returnTo`) as a live turn. Worker errors and captured
partial output follow the same report-back rules. The persisted dispatch and
completion retain each route's platform; moving a session Space preserves its
stable session owner while output uses its current home.

Space discovery uses the installed Chat app's access and existing session
bindings. A Space root is its own context, without a synthetic Discord parent.
Its stored `parentRef`, when present on an older binding, remains the current
preset project scope; a root with no parent uses global or explicitly qualified
presets. This does not create a cross-Space project-permission map or change
Discord's owner-configured project channel scopes.

## Configuration

- `GOOGLE_CHAT_PROJECT_ID`: the Google Cloud project ID.
- `GOOGLE_CHAT_SUBSCRIPTION`: the full
  `projects/<project>/subscriptions/<subscription>` resource name.
- `GOOGLE_CHAT_TOPIC`: the matching `projects/<project>/topics/<topic>` resource
  for Workspace Events. Session-Space creation registers its subscription using
  this topic; configure it before creating sessions. No additional Pub/Sub
  metadata-read role is needed.
- `GOOGLE_CHAT_CREDENTIALS_FILE`: the service-account JSON key file path.
- `GOOGLE_CHAT_ALLOWED_USER_IDS`: comma-separated Chat user resource names,
  such as `users/<id>`; an empty list admits no users.
- `GOOGLE_CHAT_ALLOWED_SPACE_IDS`: optional comma-separated shared-space
  resources (`spaces/<id>`) or bare ids. Empty permits all shared spaces;
  DMs and Seam-created session Spaces are unaffected. This applies in addition
  to the user allowlist for externally managed Spaces.
- `GOOGLE_CHAT_DEFAULT_CWD`: optional working directory; defaults to
  `REPOS_ROOT`.
- `GOOGLE_CHAT_DEFAULT_LOCATION`: bridge id for new sessions; defaults to
  `local`. The cwd is on that host, not the controller. New sessions seed
  these defaults through the normal thread overlay; existing bindings stay
  unchanged. `/agent codex@host` uses the same host selector as Discord.

The adapter starts when the project, subscription and credentials file are
configured. Use one controller consumer per subscription. Apply controller
configuration through the normal [redeploy path](deploying.md).

### Session-Space launch foundation

The Space-creation primitive snapshots one deployment/customer default from
`GOOGLE_CHAT_DEFAULT_AGENT`, `GOOGLE_CHAT_DEFAULT_MODEL`,
`GOOGLE_CHAT_DEFAULT_EFFORT` and the existing cwd/location settings. Unset
agent/model/effort use `DEFAULT_AGENT`, `default` and `auto`. An explicit
`agent@location` overrides the location fallback. These are operator settings;
there is no per-person default or user-facing setter.

Its `/new` argument parser accepts name words plus optional `agent=`, `model=`,
`effort=` and `repo=` values. Options override the org snapshot for one Space,
using the existing core agent/catalog/repo validation. Every non-option token
belongs to the title; the default title is `seam`. Setup checkpoints the native
Space, requester manager promotion, managers-only `manageApps`, subscription
and root binding in the command's existing admission receipt. Retries reuse
that snapshot and Google's create requestId.

The adapter uses this foundation for `/new` and automatic launches. Redelivered
commands reuse the setup receipt rather than creating another Space. Launcher
sessions and per-person settings never replace the org snapshot. Naming polish,
archive and migration are separate slices.

### Session repo and effort

Register these slash commands in the Chat API configuration alongside ids 1–4:

- `/repo`, id **5**, description `Set this session's repo: /repo <path>`.
- `/effort`, id **6**, description `Set this session's effort: /effort <level>`.

`/repo <path>` uses the same thread `cwd` overlay as Discord's repo picker.
Relative paths resolve under the bound bridge's workspace root (`REPOS_ROOT`
on that host); absolute paths use that host's filesystem too. The host validates
the directory and returns its real cause when it cannot use it. Bare `/repo`
opens a private picker of the bound host's workspaces, with the current cwd marked.

A changed cwd starts a fresh session. If a turn is running, it finishes in the
old cwd before the next turn starts in the new repo. The confirmation states
whether the session reset now, a reset is pending, or no reset was needed.

`/effort <level>` uses the same configuration operation as `configure_thread`.
Bare `/effort` opens a private picker of the current agent/model's catalog
levels. `auto` selects the default; invalid levels return the catalog or live
provider's actual reason. Effort never resets conversation context, although
some agents reload their runtime to apply it.

Both commands reply privately: top-level replies are unthreaded, and in-thread
replies stay in that thread. In unthreaded Spaces they change the shared Space
session. Durable receipts prevent redelivery from applying a command twice.

### Private configuration pickers

Bare `/agent` and `/model` also open private cards. Agents come from the
session host's advertised profiles; models come from that agent's catalog on
the same host. Each picker marks the current choice and offers Prev/Next for
long lists. Cancel closes the controls without applying a change.
Each header shows the session's current host. To move hosts, type
`/agent agent@host`; picker choices apply on the current host.

Selecting a choice uses the same validation, response and session transition
as typing a value. The result and refreshed choices replace the whole private
card. Durable command receipts cover clicks and pending card updates across
redelivery. These cards use the existing command ids 3–6; no registration
change is needed.

### Private schedule editor

Register `/schedules` as a slash command with id **7**, description
`Manage this Space's schedules privately`, with dialogs disabled.

The list includes schedules in the current Space and its native reply threads.
Each row shows its name, cadence, next run, and On/Off state. Prev/Next pages
through four schedules at a time. Run now uses the same scheduler as Discord
and is available to everyone admitted by the existing Chat access rules.

`GOOGLE_CHAT_ADMIN_USER_IDS` contains comma-separated Chat user resource names
such as `users/123456789`. Only these users can Add, Edit, Pause, Resume, or
Delete a schedule, or click Apply or Reject on an agent's `config_propose` card
in Chat. An empty set means no mutation admins. Any other admitted user may
Apply or Reject a schedule card in a Space they're in, unless it sets a target
channel, working directory or model. Delete first replaces
that row's controls with Confirm/Cancel.

Add schedule and each row's Edit button replace the same private message with
an inline form. Name, prompt, cadence preset or custom cron, timezone, and
isolated/live mode follow the Discord builder's shared rules. Isolated mode
also offers model, working directory, output format, and target Space/thread.
A blank model or working directory inherits the bound conversation's defaults;
a blank target posts there. Targets accept `SPACE.THREAD` or
`spaces/SPACE/threads/THREAD` (omit the thread to target a Space). Save validates
on the server and returns to the same list page. Errors preserve the entered
values; Cancel returns without saving. Live schedules discard isolated-only
overrides. Forms use native card inputs, not dialogs.

The list uses `privateMessageViewer`, so only its requesting user and the app
can see it. Every click replaces the whole card message with a PATCH; the
message's private viewer stays unchanged. Click effects and pending card
updates use the existing command receipt, so Pub/Sub redelivery does not
repeat Run now, create a schedule twice on a redelivered Save, or undo a Pause/Resume action.

The standalone Shared Drive uploader also defines
`GOOGLE_CHAT_DRIVE_FOLDER_ID` and `GOOGLE_CHAT_DRIVE_SHARING_POLICY`
(`members-only` or `domain-readable`). The latter additionally requires
`GOOGLE_CHAT_DRIVE_DOMAIN`. The adapter uses these settings for Drive output.

### Attachment delivery

Set `GOOGLE_CHAT_MEDIA_TOKEN_FILE` to an OAuth `authorized_user` JSON file
containing `type`, `client_id`, `client_secret` and `refresh_token`. Obtain offline
user consent for `https://www.googleapis.com/auth/chat.messages.create` and
`https://www.googleapis.com/auth/chat.messages.readonly`;
this is separate from the bot service-account key. Set `GOOGLE_CHAT_MEDIA_USER`
to that user's canonical `users/<id>` resource. Using the canonical id lets Space
creation recognize when the requester and upload user are the same person.

Images upload as native Chat attachments in named Spaces where the upload user
is a joined member. They follow the triggering prompt's thread or top-level
target and share the app's per-space write queue and reply-cap continuation.
New session Spaces add the upload user as a member. When the upload user is the
requester, Seam reuses their manager membership. A creation receipt retains
that setup across restart.

For Drive links, grant the media OAuth user the additional
`https://www.googleapis.com/auth/chat.memberships.readonly` scope. Seam reads
every page of the destination conversation's roster, including Google Group
memberships. When all joined people have email addresses, Seam grants each
one reader access to the new Drive file before posting its link. This also
covers external participants. Seam compares the recipients with Google's
membership counts. For a private bot DM it can match the one human's Google ID
to their email in a mutual space. Drive grants reflect membership at upload time.

Seam sends generated speech (including `tts_attach`) as a native Ogg Opus
attachment when the configured media user belongs to the Space, even with Drive
enabled. The post appears under the media account. Playback controls depend on
the Chat client. Without a joined media account, speech follows the regular file
route.

With Drive configured, Seam keeps the original of each file routed through
Drive and shares it before posting. In a Space with a joined media user, a
photo appears inline with its caption, when provided, and a filename link to
the original in the same message. DMs and Spaces without a joined media user
receive the Drive link. If Google rejects the native photo, Seam logs the
error and sends the Drive link.

For a Google Group, a hidden roster, or a missing email, configure a folder
shared with that Chat space. Seam checks the space grant on each uploaded
original before posting. Without a usable roster or configured space folder,
the delivery reports the missing setup. See [space folder setup](google-drive-uploads.md#space-folder-setup).

Without configured Drive storage, files go directly to Chat. Native uploads use the
joined media user when available. App-auth uploads require a private Chat app
and an internal conversation that disallows external users. Google limits native
uploads to 200 MB and excludes certain file types. Without a Drive
original, a configured native upload or create failure reports Google's real
cause. The user-auth upload and message-create operations are in Google's
[attachment upload guide](https://developers.google.com/workspace/chat/upload-media-attachments).

User-authored media messages appear as the OAuth user. Before create, Seam durably
reserves a client message ID, then records Google's canonical message name.
A Drive-backed photo and its link-only fallback use the same client ID. Seam
ignores those recorded IDs on both inbound event paths. The user's other
messages remain prompts. History and reconstruction mark the recorded posts as
Seam output without changing their real sender identity.
The readonly app history scope still handles uncertain-delivery lookup.

Native images remain in Chat's Space storage and use its membership access;
there is no public image URL, proxy route, or new public origin configuration.
The chosen upload user can access every new session Space they are added to.

### Inbound attachments

App-mentioned uploads and app DMs keep `chat.bot` downloads. Unmentioned
`UPLOADED_CONTENT` in a Space uses the configured media user's token only when
the membership lookup reports `JOINED`. That check uses the attachment's
original Space, not the session's reply destination. The native download context
stays in the existing admission JSON so queued/recovered prompts use the same
route. Missing membership leaves the app-auth path; permission failures retain
Google's cause rather than authorizing a user download.

The user token needs the readonly scope for these downloads; the admin-approved
`chat.app.messages.readonly` history scope is not a media-download scope. An
existing create-only user token needs renewed user consent, not a new app
Marketplace installation. Google's [download guide](https://developers.google.com/workspace/chat/download-media-attachments)
describes the app and user scopes.

`DRIVE_FILE` attachments keep their Drive file reference and download through the
configured Drive identity, not through Chat media or the media user's token.
Download failures are included in the sender's rejected-attachment notice with
Google's real cause; the original error/response is retained.

## Google-side setup

1. Create a Google Cloud project and enable the Google Chat and Pub/Sub APIs.
   Create a Pub/Sub topic and pull subscription. Grant
   `chat-api-push@system.gserviceaccount.com` permission to publish to the topic,
   and give the app's service account permission to consume the subscription.
2. In Google Chat API → Configuration, configure an interactive Chat app
   (not a Workspace add-on), its name/avatar and visibility, and select the
   Cloud Pub/Sub connection with that topic. Enable the app and add it to the
   intended user's Chat.
3. Supply the service-account key and the environment settings above. Chat
   message writes use `https://www.googleapis.com/auth/chat.bot` app auth;
   Pub/Sub consumption uses its own authentication scope.
4. For Drive output, enable the Drive API, add the service account to a Shared
   Drive with upload access, and choose a destination and sharing policy.
   A returned link does not grant access beyond that policy.
5. History requires a separate administrator-approved scope:
   `https://www.googleapis.com/auth/chat.app.messages.readonly`. Attach a
   Marketplace-compatible OAuth client to the service account, configure and
   publish a private Marketplace listing (individual + admin install, Chat app
   integration), then have a Workspace administrator install it for the
   organization and approve the scope. The controller builds the history
   reader from the same credentials file.
6. For unmentioned Space messages, enable the Google Workspace Events API and
   approve the same `chat.app.messages.readonly` scope. Set `GOOGLE_CHAT_TOPIC`
   to the topic configured on the pull subscription; its existing publisher grant
   also covers Workspace message events. Create/renew and message hydration
   use the approved scope; subscription list/delete and operation polling
   use `chat.bot`. No separate topic or controller consumer is required.

Google's [Pub/Sub quickstart](https://developers.google.com/workspace/chat/quickstart/pub-sub)
and [app-auth approval guide](https://developers.google.com/workspace/chat/authenticate-authorize-chat-app)
cover the Cloud and Workspace steps. Keep deployment-specific identifiers,
asset paths and operator commands in `docs/local/`.

## Preset specialists

An agent in a session Space can use the shared Seam MCP tools to find and run
saved specialists. `config_describe()` lists the visible preset names and their
settings. For example:

```javascript
handoff({ worker: "research-review", prompt: "Review this synthetic plan and list two risks." })
```

The tool returns a dispatch ID without waiting for the worker. Each independent
handoff starts its own isolated ACP session, using the preset's agent, model,
effort, working directory and instructions. It leaves the caller's conversation
and ACP session in place. The worker's card appears in the originating Space,
including when the caller's current prompt came from a native topic. The result
settles on that card by default, without another prompt to the caller.
`reportBack: false` also keeps the visible worker card and its result.

Chat and Discord share the same saved presets. Bare names use the existing
stored project reference, then the global preset; a Space root without that
reference sees globals. Existing `<projectRef>/<preset>` names select that
stored project scope. `worker: "agentId@host"` selects a direct isolated agent on
that execution host. An explicit host must be connected, and the chosen working
directory must work on that host; failures retain their actual cause.

Preset editing and applying a preset to a persistent session remain separate
operations. This handoff does not change the caller's configuration. Canonical
Space targets and explicit Space `returnTo` routes are described separately
from this origin-card flow.

## Current limits

The live adapter supports formatted text turns, cardsV2 status and interaction
cards, threaded replies, inbound attachment downloads and `/new`, `/cancel`,
`/agent`, `/model`, `/repo`, `/effort`, and private `/schedules` lists. Outbound files use native Chat attachments or Drive links shared with the destination participants.

Named-space history reads, reconstruction, search and restart-safe output
delivery deduplication use the administrator-approved readonly scope. DM
history and uncertain-delivery lookup remain unsupported with Google's real
cause; see [named-space history](google-chat-history.md). The adapter does not
claim the message is absent and resend it. Durable inbound admission is a
separate mechanism.

Voice/live help, permission cards and cross-platform handoff are outside this
MVP.

## Data flow

Chat messages and attachments enter the configured Seam controller and are
forwarded to the selected agent runtime and provider. Seam stores message
admission, session and turn state locally for recovery; agent runtimes also
retain their own session data. Replies return to the triggering prompt's native
thread or to the session Space root for top-level prompts.
Deployments choose their providers, hosts and retention practices. When Drive
output is enabled, uploaded files remain in the configured Shared Drive under
its selected sharing policy. Native images instead remain in Chat under the
Space's membership and retention policies. This guide describes the integration, not a
deployment's terms of service or privacy policy.

## Messages while busy, queue and interrupt

Queue mode is the default: ordinary messages wait while the session is busy or
has a waiting batch. A turn waiting for a person (sign-in, or Resume/Cancel) is
not busy: a new message replaces it, and a waiting batch still runs. `/queue-mode off` switches the session to Interrupt mode and
`/queue-mode on` switches it back. Bare `/queue-mode`
shows the effective mode with Enable Queue and Disable Queue buttons. Changing
mode preserves ACP context, active work and already queued contributions. Without
a session override, the deployment's `SEAM_MIDTURN_REPLY_MODE` applies: `queue`
(default), `abort` for Interrupt, or `inbox`. If the agent is waiting on a question,
a queued message closes that question so the turn can end.

`/queue <prompt>` always appends to the pending user-message batch, in either
mode. Ordinary messages in Queue mode join that batch. Contributions keep admission
order with `\n\n---\n\n` separators; files with the same filename stay distinct.
When idle and the host is ready, the batch is claimed and runs once. An append
that arrives after that claim starts a separate batch.

The batch answers where its first message was sent. A message from another topic
that joins it gets a short notice saying so.

`/interrupt <prompt>` clears the pending user-message batch, cancels active work
through the normal preemptive path and submits the replacement in the same ACP
session. Offline replacements are durable. Schedules, wakes, handoffs and inbox
items retain their separate lifecycles. The usual command access rules apply.

The waiting card's **Interrupt** button runs its full existing batch as the
replacement, with its files and first reply destination. **Cancel** discards
only that waiting batch and files; current work and independent schedules,
inbox items and dispatches continue unchanged. These native card actions use
the same user access as the commands. They survive restart, reject old batch
revisions after append, and retire when the batch is claimed or discarded.
Clicking an old card or receiving the same click twice cannot affect newer work.

All topics in a root-bound session Space share its batch and busy mode. The first
contribution's destination owns batch replies, even if later contributions arrive
in another topic. Legacy topic-bound sessions remain independent.

Register these **Slash command** entries in the Chat API Configuration's Commands
section, with **Open a dialog unchecked**. Existing ids 1–7 stay unchanged:

- `/queue-mode`, id **8**, description `Messages while busy: /queue-mode on|off`.
- `/queue`, id **9**, description `Append to the waiting batch: /queue <prompt>`.
- `/interrupt`, id **10**, description `Replace active work: /interrupt <prompt>`.

Registration is per Chat app. Code installation alone does not register commands.
For a staging acceptance, register them on the dedicated staging app; production
activation is a separate decision. Discord registers `/seam interrupt` with its
normal command tree and keeps the existing 8,000-character registration budget.
