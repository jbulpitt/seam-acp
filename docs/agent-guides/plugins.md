# Built-in plugins

The controller loads `plugins/builtins.ts` in order, independently of Seam MCP.
Only known built-ins are loaded. The controller also installs thread naming,
card visuals, quota, schedule UI, config UI, presets, the session browser and optional service status through controller-only bootstraps.

A descriptor declares its id, API version, built-in/internal eligibility,
optional config validation and activate/dispose hooks, and contributions.
Load, validation or activation errors disable only that plugin and log the
original error. Duplicate ids or contribution routes are rejected without
publishing any of the rejected plugin's contributions.

Plugins receive their scoped logger and validated config, not the orchestrator,
router or stores. A fence invocation adds only the closed fence, filename
counter, original unfinished/watchdog notice, and an ordered output sink:
`sendText`, optional `sendFile`, and `fallback` to source. Contribution
instructions feed the harness preamble from the same registry as rendering.

Math registers `latex`, `math`, `tex` and `katex`. It owns the lazy MathJax/resvg
renderer and existing render bounds. Missing file output or rendering failure
uses source fallback. Handler exceptions log their cause and fall back without
ending the turn. Kernel framing, queues, delivery and recovery remain unchanged.

Plugin fence work is tracked; shutdown disposes plugins only after the existing
turn/output drains succeed, before closing platform resources. Disposal drains
in-flight fences and stops new contributions, and isolates disposal errors.

## Command and component contributions

Slash leaves declare their full command/group/leaf path, read-only or mutating
access, authorization, acknowledgement mode, options, autocomplete and help. One list feeds the
registration JSON, dispatch, autocomplete and help. Registration checks sibling
uniqueness, required-option order, the 25-slot limit and Discord's 8,000-character
budget. The kernel applies participant, channel-lock and admin gates before
invoking a plugin. Dispatch acknowledges before invoking the handler, using its
declared `ephemeral`, `public`, or modal-first `modal` mode. Invocations expose
option readers and one `reply` helper for the actual result or error, not the
Discord interaction, client or acknowledgement methods.

MCP contributions keep descriptor, availability, handler and instruction text
together. The authenticated caller determines availability for listing,
instructions and calls; a plugin never chooses another caller. Server admission,
scope, authorization and JSON-RPC errors remain in the kernel. The MCP server
mounts only with `SEAM_MCP_ENABLED`; events and slash commands do not depend on it.

Components declare a custom-id namespace, accepted types and persistent or
collector lifetime, plus a required acknowledgement mode. Use `update` to edit
the clicked card, `ephemeral` or `public` for a separate reply, and `modal` only
when showing a form is the first response. Mixed routes declare a synchronous
mode resolver using the custom id, interaction kind and selected values.
The router acknowledges before handlers and access checks. Collector transports
and modal waits use the same helper with explicit modes; handlers never defer.
Reply capabilities fill the acknowledged response. Private errors after an
`update` acknowledgement follow up privately without replacing the card.
The same list classifies and dispatches interactions.
Persistent handlers register at boot; collectors remain with their collector.
The naming editor uses an owner and deadline in its custom id, so its handler
survives a controller restart. ACP permission requests and config proposals use
persistent component routes backed by durable action-card records (#775); the
registry routes clicks, and the records own storage and expiry.

## Native private forms

Set `SEAM_NATIVE_ELICITATION_ENABLED=true` to load the standalone
`native-elicitation` plugin. It contributes the request and cancellation tools,
persistent form actions, and expiry processing. It uses Discord modals and
private Google Chat cards. See [Native private forms](native-elicitation.md).

## Spoken reply attachments

The built-in `tts-attach` plugin exposes `tts_attach({text})` or
`tts_attach({ssml})` for one prepared spoken excerpt with the calling turn’s final
Discord or Google Chat reply. It shares automatic TTS settings, synthesis and
encoding. The kernel owns the attempt binding and delivery. See
[spoken excerpts](tts-attachments.md) for examples, SSML grammar and receipts.

## Phone notifications

Set `SEAM_NTFY_TOPIC_PREFIX` to the controller's ntfy publisher prefix once
and make its configured `notify` client available on the controller's PATH.
`notify_phone` publishes to `<prefix>-alerts` by default. A `project` slug
publishes to `<prefix>-project-<project>`, which ntfy creates on the first
publish. Set `mirrorToPhone: true` to also send to the shared alerts topic.
Subscribe to the shared topic once for mirrored alerts, and to individual
project topics as desired. The tool reports ntfy acceptance or an error for
each destination.

## Thread naming

The trusted identity registry publishes per-thread ordered, immutable `thread-created` and
`identity-changed` facts. Internal session-write notifications mark dirty
identities; successful operation boundaries publish the final resolved snapshot
and await naming. Coalesced writes do not publish intermediate candidate names.
Identity handlers log their own failures without preventing other listeners.
A pending Discord rename does not hold another thread's identity effects.

The built-in naming plugin owns automatic naming, `/seamadmin naming rename`,
the rule editor and `rename_thread`. It receives title/liveness/rename operations,
resolved identity values and siblings in creation order. Its bootstrap-only
internal facades read exact prefix boundaries, write `namePrefix`, project
session identities and read/save `thread-namer.json`. Ordinary session upserts
preserve the stored prefix. No plugin receives a store or router.

## Configuration and runtime transitions

`core/config-apply-plan.ts` and `core/runtime-transition.ts` are internal kernel
modules. The editor, slash config, preset application and MCP configuration use
them. The built-in config UI uses controller-only ports to those modules;
these are internal facades, not a public plugin API.

`ConfigApplyPlan.prepare` returns the existing validated proposal diff, its
target, confirming actor and audit correlation, and runtime consequence. It
writes nothing until `apply` delegates to the audited mutation engine. Editor,
bulk config and preset application retain their existing write and rollback order.

`RuntimeTransition` owns live configuration and process retirement. Agent
changes replace the session; model replacement follows the catalog's application
mode, while effort changes preserve ACP context. Permission changes await the
existing Codex mode application. Committed identity effects still drive naming.
`thread-session-control.ts` retains the previous class and type import names.

## Session actions

`core/session-actions.ts` is the internal operation boundary for the session
browser. It binds reads, clone/delete/repair, summary, compaction, import and
migration to the browser's original host and cwd. It owns temporary runtime
cleanup and delegates rebuild and premium compaction to the existing kernel
operations. Compaction attachment retains the admission-time compare-and-swap
decision; another action's binding is never overwritten.

The browser receives capability and migration-target snapshots rather than
profiles, and long-job completion callbacks retain private result delivery
before temporary-session cleanup. This facade does not introduce a public
plugin API or change configuration/runtime-transition rules.

The session-browser built-in owns `/seam info sessions` and the persistent
`sessions:` component route. Its scoped storage retains the browser selection,
original host/cwd context and private reply capability across controller
restarts. The existing owner, ten-minute browser lifetime and two-minute import
modal lifetime remain unchanged. Navigation stays read-only; operation clicks
use the kernel's existing mutation gates. Jobs and leaf renders still drain
through kernel card-work tracking, with the same private result-vault fallback.

## Maintenance jobs and storage

Maintenance jobs declare a name, base interval and `after-admission` phase.
The contribution owns its timer/cadence; the host supplies an `AbortSignal`,
starts it after dispatch admission, and stops/drains it in the manager barrier.
A failed start unpublishes only that plugin. These jobs cannot request turns;
durable wakes, watches and schedules remain in the kernel.

Storage paths are bound to the plugin namespace. Host-assigned aliases may
retain legacy files; plugins cannot choose aliases or another namespace.
Service status keeps `service-status.sqlite` and `service-status-card.json`
unchanged, including history and the pinned message. It owns the source list,
adaptive poller, Refresh component and both MCP tools. Its only internal facade
is the card transport; the kernel receives a cache-only read for canary diagnostics.
`SERVICE_STATUS_ENABLED` and `DISCORD_SERVICE_STATUS_THREAD_ID` keep their
existing precedence. MCP still mounts only with `SEAM_MCP_ENABLED`.

Repository, HTTP, attempt and bridge contributions are not public surfaces.
Attachment, wake, watch, choice and result fences retain their kernel handlers.

## Schedule administration

The schedule UI built-in owns `/seamadmin schedule` add/list/remove/toggle/edit,
its autocomplete, paginated list, builder, modals and Run now buttons.
Builders use `sched:` collector routes, with the same owner, expiry and ordered
card lifecycle. List buttons use persistent `sl:` routing and
read their page from the message, so pre-restart lists keep working. The
internal UI transport exposes replies, collectors and modals, not the Discord
client or native interaction objects.

Its controller-only schedule repository/admin facade exposes existing rows,
CRUD, timer re-arming and run-now, plus effective builder defaults. It never
passes the router, session store or agent runtime to the plugin. Loading the
plugin does not migrate or reset schedule data. Occurrences, durable admission,
cron timers, isolated launch and delivery remain kernel-owned; disabling the
UI does not stop already admitted or scheduled work.

## Session browsing

The session-browser built-in defers its reply before listing backend sessions.
Copilot listing uses ACP `session/list` and current `events.jsonl` history,
merged by session id with the read-only legacy SQL index. Transcripts use
event history first, then legacy turns. Unreadable sources report their real
cause; only a successful empty list is shown as no sessions.

## Quota and turn activity

The quota built-in owns `/seam info usage`, `agent_quota`, the pinned quota
card and `seam-quota:` Refresh. Its maintenance job retains the existing
activity-based cadence, refresh bounds and stale-value policy.
`DISCORD_AGENT_QUOTA_THREAD_ID` and `QUOTA_STALE_RETENTION_MS` are unchanged;
the storage alias keeps `agent-quota-card.json` and its pinned message.

Antigravity readings include `pools`, using the native labels **Gemini Models**
and **Claude and GPT models**. Each pool has its own `rolling` (5-hour) and
`weekly` windows, with `usedPercent` and Unix-second `resetsAt`. The existing
top-level windows remain the worst reported value across pools, not one shared
allowance. Cards and usage replies show both pools. Missing pools/windows have
null usage/reset values and an `error` explaining the absent source reading;
they are not unused allowances. Other providers' shapes are unchanged.

The kernel emits immutable `turn-started` and `turn-completed` facts once,
ordered per agent, with the turn id, timestamp, host binding and account id.
Recovery adoption emits completion, not another start. Emission never waits
for a listener; failures cannot veto a turn or prevent sibling observations.

Quota's internal-tier facades expose configured/thread binding snapshots,
`readUsage(binding)` and card transport. Only the usage facade reads profiles
or live connections, including agy's verified runtime and Grok's live read.
Provider failures retain their sanitized real cause and affect only that row.
MCP-off deployments keep the job, card, Refresh and usage slash command.

## Status-card decorations and config keys

Decorators receive a frozen snapshot of status, agent and model facts, plus
the resolved visual preferences. They return only an icon, thumbnail or style.
The kernel retains state, action, completion and durable projection. A failed
decoration logs its cause and leaves the plain card available.

Config keys declare a schema, default and description. Defaults are validated
at boot; changes are validated in the existing audited `ConfigMutationService`.
Session > thread > channel > default precedence stays in the router.

The card-visuals built-in owns brand icon resolution, full/simple selection,
the GIF catalog, [reply GIF tools](reply-gifs.md), the `seam-gif` fence and
`/seam config card|gif`. Its internal facade reads effective
visual settings and writes the two keys through the mutation service; it never
receives sessions or the router. The GIF manifest refresh is an after-admission
job, and rendering reads only its cache. `SIMPLE_CARD_GIF_MANIFEST_URL` and
`BRAND_ICON_BASE_URL` retain their existing defaults and precedence.

## Config editor and audit

The config UI built-in owns `/seam config show|edit|set|audit`, their help and
autocomplete, the `seam-cfg-edit:` hub, pickers, modals and rider files. New-thread
and init commands ask it to open the same editor. Visual field descriptions
come from the existing config-key contributions.

Its internal ports project configuration and catalog snapshots, apply editor
and bulk changes through `ConfigApplyPlan`, and read the existing audit tail.
It never receives session records, the router, a store or an agent runtime.
Authentication, channel gates, thread creation and reconstruction remain in the
kernel. Save retains D10: a running turn finishes before its saved runtime
selection is applied at the next acquisition. Unsaved drafts live in its scoped `drafts.json` storage, so an old editor
card resumes after a controller restart. The same owner, one-hour idle lifetime,
replacement and Save/Cancel rules apply; loading does not refresh the timestamp.
Component routing registers at boot.

## Presets

The presets built-in owns `/seam preset` list/create/apply/delete/show/edit/thread,
autocomplete, the builder's selects and modals, and the paginated list. It uses
the same catalog and repository pickers as the config editor. Its persistent `preset:` and
`pr:` routes resume builder drafts and list pages from scoped `cards.json` storage
after a controller restart. The original owner, fixed ten-minute card deadline
and five-minute modal deadline remain unchanged; restore does not extend them.
Scoped reply capabilities stay in private runtime storage, as in the session browser.

The plugin owns the preset schema, migrations and CRUD. The host aliases its
storage to the existing `seam.db` table, retaining ids, scopes, timestamps and
all fields without copying data. Kernel readers delegate to that repository;
the shared connection still follows the session store's lifetime.
UI activation failure logs its original cause and removes only its contributions;
kernel consumers retain the initialized repository.

Internal ports apply presets through `ConfigApplyPlan` and create/bind threads
before submitting an opening prompt through the existing kernel admission path.
The plugin receives catalog snapshots and UI operations, never a session store,
router, native Discord interaction or agent runtime. Admission and thread naming
remain in the kernel.

## Bulk thread reconfiguration

The thread-reconfigure built-in contributes `/seamadmin threads preview|page|apply`,
`preview_thread_reconfiguration`, `thread_reconfiguration_page` and
`apply_thread_reconfiguration`, plus persistent preview/result buttons. Slash and
components remain available with MCP off. Configuration-admin, participant,
managed-channel, lock and agent-channel policy stay in the controller facade.
Existing single-thread tools retain their same-channel scope.

Choose `all`, `guild` or `channel` (the latter two require `scope-id`),
`target-model` or `target-effort` (or both), and optional bare `target-agent`. Agent, model, role, preset ID
(and its project scope), and literal case-insensitive name filters intersect.
Each thread keeps its host. Effort alone also keeps each thread's agent and
model. The existing single-thread selection rules validate effort against each
resulting agent/model; unsupported tiers fail that row with the requested tier
and cause, without substituting another tier. `auto` uses the model's default.
When effort is omitted, a model change keeps each thread's effort if the catalog
lists it for the new model; otherwise the row names the effort that will be used
instead. MCP results repeat the page text in `structuredContent.text`, because
some clients show only the structured part. Preview pages show every matched row's proposed
identity, before/requested effort, Fast changes, context consequence and skip reason.
Apply uses that exact preview ID and rechecks each target; it never adds new
matches. Busy/archived/detached targets are skipped, quiet active targets have no
age cutoff, and defaults, named bundles and schedules are unchanged. Read all
pages before Apply. Results distinguish saved changes, pending/next-acquisition
runtime application and failures, retaining the underlying cause.

An apply that takes longer than 10 seconds answers with the preview ID and keeps
running; read the pages again for results. Apply does not wait for thread
renames, which Discord can hold for minutes. A controller restart stops an apply
in progress; its pages then read started/unconfirmed, so preview again.

For example, `/seamadmin threads preview scope:channel scope-id:<project-id>
role:worker target-effort:high` previews high effort for that project's eligible
workers while keeping their agents and models. The MCP equivalent is
`preview_thread_reconfiguration({scope:"channel", scopeId:"<project-id>",
role:"worker", targetEffort:"high"})`. Add `target-model` / `targetModel` and
`target-agent` / `targetAgent` to change those in the same frozen preview.
Read every page, then apply its ID with `/seamadmin threads apply id:<id>` or
`apply_thread_reconfiguration({id:"<id>"})`. Effort-only changes keep ACP context
and use the existing live setter or process reload for that model.

Named preset selection means the last successful explicit application, not a
subscription or a configuration-equality guess. The preset repository owns an
additive `preset_applications` metadata table with immutable preset ID, project
scope, name snapshot and application time. The shared apply/create boundary
records it only after successful application; later config edits and preset
renames/deletion do not rewrite history. Older threads remain UNKNOWN.

Preview storage contains data, never configuration apply closures. Each row's
write is prepared against the current document so applying a later row preserves
previous changes. The existing saved-selection transition handles work arriving
after commit. Agent changes reset context; model changes follow adapter catalog
live/reload/fresh-session semantics. No automatic migration, rebuild, busy-thread
job or provider validation turn is scheduled. An interrupted Apply is reported as
started/unconfirmed; inspect its audits and prepare a new preview rather than
claiming a recovered success.
