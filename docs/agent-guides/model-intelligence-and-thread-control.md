# Models & cross-thread session control

Canonical guide for agents choosing models or reconfiguring another Seam thread.
These seam-MCP tools are available in every channel with no per-project setup.
The metadata and thread controls are provider-agnostic; the clearly marked
`model_value_rankings` tool is Copilot-specific.

Consuming projects pin this raw URL:

`https://raw.githubusercontent.com/jbulpitt/seam-acp/main/docs/agent-guides/model-intelligence-and-thread-control.md`

There are three capability families:

1. **Model intelligence data** — cached, fast, read-only lookups of model
   benchmarks, pricing, and cost-efficiency ("value") rankings.
2. **Conversation lookup** — live text search and ordered context windows over
   your thread and sibling threads in the same channel.
3. **Session control and identity** — reconfigure/reset another thread (agent,
   model, effort, role), or migrate your own thread to a fresh agent/model with
   an explicit continuation manifest.

---

## 1. Model intelligence data (read-only, cache-backed)

All three tools read a cache that a background job refreshes ~every 12h (and on
boot). They **never** make a live API call or spawn a CLI, so they return in
milliseconds and are safe to call as often as you like. Source: Artificial
Analysis (benchmarks) + GitHub Copilot pricing, joined to Seam's current
host-scoped operational catalog for runnable models and model-specific effort
tiers. Not every model is benchmarked — open-weight / proprietary ones (e.g.
MAI-Code, some Ollama models) appear with `null` benchmark/value; handle nulls.

### `model_value_rankings({ tier?, benchmark? })`
Best **cost-efficiency** ranking of the Copilot model catalog: an Artificial
Analysis benchmark divided by that model's Copilot per-token cost for a fixed
standard task (8k input / 2k output tokens). Ranked **by value within capability
tiers** so you compare like with like.
- `tier` (optional): `flagship` | `balanced` | `flash` — filter to one tier.
- `benchmark` (optional): an AA evaluation key (e.g. `artificial_analysis_coding_index`).
  Defaults to the Intelligence Index rollup.
- Each row: `model`, `tier`, `value_score` (higher = better value), `benchmark {name,value}`,
  `pricing { input_per_million, output_per_million, …, credits_per_standard_task }`,
  `valid_effort_tiers` (per-model, e.g. `["low","medium","high","xhigh"]`),
  `price_category`.

Use it to answer "what's the best-value model in class X" or to steer a worker
onto a cheaper model that still clears a quality bar.

### `model_metadata_query({ filters?, sort?, limit? })`
Query cached metadata for models across **all currently configured** agents
(claude, codex, grok, agy, copilot, … — ollama-cloud only when enabled).
- `filters`: `provider`, `creator`, `agent` (which agent can run it),
  `minContextWindow`, `benchmark {name?, min}`,
  `maxPrice {input?, output?}` ($/Mtok), `releasedAfter` (YYYY-MM-DD),
  `nameContains`, `hasBenchmark`.
- `sort`: `{ field: benchmark|price|inputPrice|outputPrice|contextWindow|releaseDate|name, direction, benchmark? }`.
- `limit`: 1–100.
- Each model: `id`, `name`, `aliases`, `provider`, `creator`, `agents` +
  `agent_models` (the id each agent uses), `context_window`,
  `intelligence_index`, full `benchmarks` map (coding index, GPQA, HLE, SciCode,
  terminalbench, τ-bench, …), `pricing`, `released_at`.

Use it for "which models score ≥ 75 on coding under $10/Mtok output", "what can
`agent=grok` run", "newest 1M-context models", etc. Usable input modality is
host-scoped; consult the selected agent's catalog/runtime `visionMode` instead.

### `model_metadata_get(idOrSlug)`
Same rich record as above, for a single model by id or slug. Use when you already
know the model and just want its numbers.

---

## 2. Conversation lookup (read-only, live Discord fetch)

These tools read Discord on demand; they do not use a persisted message index.
`search_messages` and `read_messages` are scoped to the calling thread's
channel, matching `threads()` and the cross-thread control boundary. A named
thread outside that channel is refused. `peek` deliberately retains its older,
broader cross-channel recent-N reach.

### `search_messages(query, { threads?, author?, since?, limit? })`
Search human and bot conversation text and return stable `messageId` anchors.

- Omit `threads` to search your own thread, pass an array of sibling thread ids,
  or pass `"channel"` to search every bound thread in the channel.
- `author` accepts `human`, `bot`, or an exact Discord author id. `since`
  accepts an ISO timestamp or a relative window such as `30m`, `2h`, or `7d`.
- Status/choice/UI cards and pure status lines are excluded from search.
  Consecutive streamed bot fragments collapse into one logical hit.
- `truncated: true` means the requested hit limit or bounded live-fetch page
  budget was reached; narrow the threads, `since`, or query before assuming the
  result is exhaustive.

### `read_messages(thread, { around?, before?, after?, limit? })`
Read one chronological message window (up to 100 rows). Omit anchors for the
latest messages, or use exactly one message-id anchor. `around` is the normal
follow-up to a `search_messages` hit. This context path is intentionally
unfiltered: human messages, bot messages, attachments, and cards are included;
`isCard` marks UI/status rows.

### `peek(thread, count?)`
The compact latest-N presentation remains public for quick catch-up. It shares
the live fetch, ordering, and rate-limit reader with `read_messages`, but accepts
any raw Discord thread id—including an outside-channel thread with no Seam
session. It is not subject to the same-channel scope of the cursor-addressed
`read_messages` and `search_messages` tools.

---

## 3. Session control

There are two scopes. `configure_thread` and `reset_thread_session` target
**another thread** in your channel, using the same trust boundary as `steer` and
`handoff`. `migrate_self` targets only the calling thread. They compose with the
data tools: inspect the candidates first, then apply the selected runtime.

Owner-approved maintenance threads can also use these two tools to
[reset or rebuild a named Google Chat Space](google-chat-history.md#reset-or-rebuild-from-a-maintenance-thread).
Use `stopCurrentReply: true` when that Space has a hung reply.

### `configure_thread(thread, { agent?, cwd?, model?, effort?, role?, disableThreadPrefix?, fastMode?, rebuild? })`
Change a target thread's agent, execution host, repo/cwd, model, reasoning effort, naming role, naming
opt-out, and/or Fast mode. Optional `rebuild: true` runs deterministic
Discord reconstruction after any configuration change and is valid by itself.
- **`agent` accepts `agent@host`.** For example, `claude@remote-host` selects Claude
  and binds the thread to that bridge. A bare `claude` keeps its existing host.
  Changing the host starts a fresh session even when the agent stays the same;
  a disconnected host returns the normal bridge error without retiring the old context.
- **`cwd` uses the shared repo picker operation.** Pass an absolute path or a
  repo name relative to the destination bridge's workspace root. Host validation
  errors (such as ENOENT) are returned before saving, on the new host when supplied
  together. Like an explicit `/seam config set repo:...`, it replaces the session
  cwd pin as well as writing the thread overlay. Calls without `cwd` leave the
  existing session > thread > channel cwd precedence unchanged. A changed effective cwd
  resets an idle session; a running turn finishes unchanged and the result
  reports `resetPending` until the next acquisition. Host and cwd can be set
  together, e.g. `{ agent: "claude@remote-host", cwd: "my-project" }`.
- **The result is exact, including no-ops.** Agent, model, and effort are always
  returned as the effective post-set identity; each field says whether it
  changed and names its previous value when it did. The target thread receives
  the same information in a visual confirmation card.
- **The thread identity follows the setting.** A managed thread's name carries a
  short symbol prefix derived from its identity, so changing agent, model, or
  role updates that prefix automatically — you never rename a thread by hand to
  keep it accurate. `threads()` also stamps every entry with effective
  agent/model/effort, so a coordinator can verify the target without waking it.
  See "Reading a thread name" below.
- **Reset is reported, not assumed.** Switching **agent** always starts a fresh
  session (context lost). Switching only the **model** depends on the agent, as
  declared in its catalog rows:
  - Copilot applies it live; the conversation is kept.
  - Claude and Antigravity restart the runtime and load the same session; the
    conversation is kept. A change made during a reply applies to the next turn.
    Claude with Fast mode on starts a fresh session instead.
  - Codex, Ollama Cloud and Grok start a fresh session; context is lost. For
    Codex and Ollama Cloud, a loaded session has not been shown to take a new
    model.

  Switching **effort** never resets the ACP
  session. Config-option agents update live; metadata/spawn-argument agents
  reload the runtime process with their ACP session and conversation context preserved.
  The result distinguishes `sessionReset` from `runtimeReloaded`.
- **Effort is validated per model.** Valid tiers differ by model
  (`minimal < low < medium < high < xhigh < max`); pass `auto` to let the backend
  pin its current catalog default. An unsupported value is refused and runtime
  disagreement is reported as catalog drift, never silently sent. (Get a
  Copilot model's tiers from `valid_effort_tiers` in
  `model_value_rankings`; Discord configuration pickers read the same
  host-scoped operational catalog.)
- **Preset shadowing is prevented.** The set is persisted as a per-thread
  overlay, so a channel preset cannot leave the runtime or `threads()` display
  on the old agent/model/effort. A compact authoritative identity stamp is also
  injected into the target's subsequent turns.
- **`role` is a free-form label, not an enum.** It says what a thread is *for*
  (`worker`, `qa`, `orchestrator`, `analyst`, `planner`, …) and is a first-class
  configuration dimension alongside agent/model/effort. It never changes the
  runtime: it identifies the thread, drives the role symbol in its name, and
  groups the thread for enumeration. Pass an empty string or `auto` to clear it.
  Set it when you create or repurpose a teammate so coordinators can tell your
  workers, reviewers, and planners apart without opening them.
- **`disableThreadPrefix` opts a thread out of managed naming.** When true, Seam
  stops maintaining that thread's name prefix and leaves its title alone.
  Uncommon — use it only for a thread whose title a human curates deliberately.
- **`fastMode` is a per-session opt-in serving mode**, not a model or effort
  level. Codex's `fast-mode` option applies live: on/off preserves the warm
  runtime, ACP session and context, but Fast increases subscription quota or
  purchased-credit usage. Claude's `fast` option still requires a fresh session
  and spends paid credits outside subscription limits; its deployment kill
  switch is unchanged. Support comes only from the current live session's
  advertised option, never a model name or cached catalog. The Discord editor
  disables Fast and explains why when that option is absent, or no live session
  has advertised it yet. `configure_thread` uses the same policy for Discord
  and Google Chat, and the status card shows the observed Fast state. An
  unconfirmed/provider-rejected Codex change reports the actual cause and
  restores the previous setting live without discarding context.
- **`rebuild: true` is deterministic Rebuild, not premium compact.** Seam first
  applies and confirms any requested configuration, then reads the target's
  Discord history, retains up to 60% of the exact destination context window,
  seeds a new session, and attaches it with compare-and-swap protection. A
  durable progress/result card is posted in the target thread. If Rebuild fails,
  its card freezes with the failure and any preceding configuration remains
  applied. With no other fields, `rebuild: true` rebuilds the existing identity.
  It must target another thread; rebuilding the calling session inline would
  terminate its own live tool call. Use `/seamadmin rebuild` for the current
  thread, or `migrate_self({ ..., rebuild: true })` while changing its identity.

### Reading a thread name

Thread names are meaningful, not decorative. A managed thread's title is a
compact symbol prefix followed by its base name:

`[agent][model][role][n] base name`

- **agent** — which backend runs it (👾 Claude, 🧬 Codex, 🌌 Agy, 🤖 Copilot, …).
- **model** — the model family or variant currently selected.
- **role** — what the thread is for, from its `role` setting (🛠️ worker,
  🧪 qa, 🪄 orchestrator, 🔬 analyst, …).
- **n** — an enumeration keycap separating threads that share a role in the same
  channel (1️⃣, 2️⃣, … 🔟 and beyond).

Any slot may be absent; a thread with no role has no role symbol and no number.
Seam maintains the prefix itself whenever a thread's identity changes, so you
can read a `threads()` listing and know each teammate's backend and purpose at a
glance. Treat the *grammar* as stable and the specific glyphs as host
configuration that can change. `threads()` remains the authoritative source for
effective agent/model/effort, and a thread's `id` is the only thing you should
ever address — never parse or match on its name.

### `reset_thread_session(thread)`
Start a fresh session on a thread, keeping its current agent + model. Clears
conversation context. Use to recover a wedged/confused thread without changing
its model.

### `migrate_self({ agent?, model?, effort?, manifest, rebuild? })`
Migrate **your calling thread itself** to a different agent and/or model. It
takes no thread id: the seam session token is the sole target authority.
- At least one of `agent` or `model` must actually change. `effort` may accompany
  the migration but cannot be the only change. `rebuild` is not a substitute
  for an identity change.
- Supply a required free-form `manifest` containing current state, decisions,
  references, and next work.
- Default (`rebuild` omitted/false): the manifest is the **first prompt on the
  new session**.
- `rebuild: true`: after this turn ends, apply the staged identity, run
  deterministic Rebuild (`reconstructSessionFromDiscord`) on **this** thread
  so the destination session is seeded from Discord history (up to 60% of the
  destination window), then fire the manifest as the **next live turn**. The
  reconstruction seed is not the manifest. Rebuild failure does not fire the
  manifest and restores the prior durable agent/model/ACP session.
- The tool stages while your current turn is active. The invoking turn ends
  normally; the channel FIFO then performs the reset.
- The mechanism is purpose-agnostic. It does not consult quota, rankings,
  pricing, governance, or admin policy; use the intelligence tools yourself if
  those facts matter to your decision.
- Target validation happens before staging. Replacement startup failure rolls
  durable state back to the prior agent/model/ACP session.

---

## Vertex-backed Claude agents

Configure these in the execution host's `~/.config/seam/bridge.env`, not the
controller's `.env`. The bridge uses the same `claude-agent-acp` executable as
subscription Claude (`CLAUDE_CLI_PATH` or PATH):

```dotenv
CLAUDE_VERTEX_AGENT_ID=claude-vertex
CLAUDE_VERTEX_DISPLAY_NAME="Claude (Vertex AI)"
CLAUDE_VERTEX_PROJECT_ID=your-gcp-project
CLAUDE_VERTEX_REGION=global
CLAUDE_VERTEX_CREDENTIALS_FILE=/absolute/path/to/service-account.json
CLAUDE_VERTEX_CONFIG_DIR=/absolute/path/to/separate-claude-config
CLAUDE_VERTEX_MODELS=claude-opus-5-5:Opus 5.5,claude-sonnet-5-5:Sonnet 5.5,claude-haiku-5-5:Haiku 5.5
CLAUDE_VERTEX_DEFAULT_MODEL=claude-sonnet-5-5
```

Project, credentials file and a config directory separate from subscription
Claude are required. Partial configuration reports `configuration_incomplete`
with the missing keys; unrelated agents remain available. The other keys are
optional and default to the values above. The project must enable the API and
each desired model, and the service account needs `roles/aiplatform.user`.
See [Claude Code's Vertex setup](https://code.claude.com/docs/en/google-vertex-ai).

The bridge advertises this agent, its `vertex` brand and its own model manifest
to the controller. The child receives `CLAUDE_CODE_USE_VERTEX=1`,
`ANTHROPIC_VERTEX_PROJECT_ID`, `CLOUD_ML_REGION`,
`GOOGLE_APPLICATION_CREDENTIALS` and its separate `CLAUDE_CONFIG_DIR`;
`ANTHROPIC_API_KEY` is removed only from this child's environment. The selected
model is pinned via `ANTHROPIC_MODEL`; effort uses the existing Claude `_meta`
path. History and served-model reads use the separate config directory.

`agent_quota` reports unknown Vertex quota with null usage/reset values: GCP
project limits and billing are not subscription Claude quota. Fast mode is not
offered. The manifest does not borrow direct-Anthropic context-window evidence;
verify each model on the real host from assistant JSONL `message.model` and
top-level `effort`, following the [model runbook](../model-management-runbook.md).

## Google Cloud AGY agents

The execution bridge can advertise any number of extra AGY agents alongside
subscription `agy`. Set `AGY_ADC_PROFILES` to a JSON array in that bridge's
environment. Each entry needs its own id, Google project, ADC credentials file
and HOME; the same installed AGY executable and existing pin settings are used:

```dotenv
AGY_ADC_PROFILES='[{"id":"cloud-project-a","displayName":"Google Cloud A","projectId":"example-project-a","credentialsFile":"/absolute/path/a-adc.json","home":"/absolute/path/agy-cloud-a"},{"id":"cloud-project-b","projectId":"example-project-b","credentialsFile":"/absolute/path/b-adc.json","home":"/absolute/path/agy-cloud-b"}]'
```

`id`, `projectId`, `credentialsFile` and `home` are required. Paths must be
absolute; each HOME must differ from subscription AGY and its peers. ADC files
may be `authorized_user` or `service_account`, and multiple profiles may share
one credentials file. `displayName` defaults to the id,
`location` to `global`, and `defaultModel` to `gemini-4-neon-high`. An incomplete
entry reports `configuration_incomplete` and its missing field names without
removing correctly configured agents. Credentials are read by the execution
host; they are not sent to the controller.

Only these agents' native processes receive `AGY_ADC_AUTH=true`,
`GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_QUOTA_PROJECT` and
`GOOGLE_CLOUD_LOCATION`. Each has separate login/settings, conversations, brain,
session records and per-session MCP homes. No subscription state is imported.
An unreadable/invalid ADC file or failed Cloud sign-in fails that operation;
Seam never retries it using consumer login. Google's ADC `quota_project_id`
takes precedence over the environment, so a file naming a different quota
project is refused rather than silently charging that project. See the official
[Business authentication contract](https://antigravity.google/docs/business/authentication/).

These agents offer the installed catalog's `gemini-*` models, with the Google
Cloud `vertex` brand. Non-Gemini entries are omitted; Google decides whether a
selected Gemini model is available to the project. MCP and session operations
use the configured id. `agent_quota`
returns unknown usage and reset values; consumer subscription limits do not
describe Cloud billing or project quotas. Premium Discord compaction also uses
the selected Cloud agent on its host, keeping its history on that account.

Google also documents `gemini-pro-orchestrator` for ADC. It selects planner and
executor roles from the project's enabled catalog; those roles can include
partner models. See [Business models](https://antigravity.google/docs/business/models/).

This does not enable Google APIs or change deployment defaults. Verify native
ADC authentication, a tool call and same-conversation follow-up separately on
the intended host. Catalog discovery alone does not prove a successful turn.

## Related, FYI

- The Artificial Analysis benchmark data is also exposed as its own MCP server
  (`artificial-analysis`) for direct model lookups, but for cost-aware decisions
  prefer `model_value_rankings` (it joins in Copilot pricing).

## Artificial Analysis refresh and local MCP compatibility

Seam uses the supported [Free language-model endpoint](https://artificialanalysis.ai/data-api/docs/reference)
with the existing `AA_API_KEY`, following every page before recording a successful
source snapshot. A failed page retains the previous complete snapshot. All pages
share the existing 30-second request deadline and in-flight refresh. The
[legacy API was retired](https://artificialanalysis.ai/data-api/migrate-v2-data);
changing credentials does not repair its HTTP 410 response.

Free data has creator IDs/names but no creator slug. `creator.slug` is nullable;
known input/output and cache prices are retained, and unavailable blended prices
and benchmarks remain unknown. No blended price or creator slug is derived.
The matching, effort-selection and Copilot-pricing policies are unchanged.

For an existing `artificial-analysis-mcp@1.0.1` stdio backend, the optional
[API compatibility module](../../ops/artificial-analysis-mcp/api.mjs) preserves
its `ArtificialAnalysisAPI.fetchModels()` interface. It leaves the package's
`dist/index.js`, `list_models` / `get_model` schemas, filter/sort/search handlers,
and the surrounding HTTP broker unchanged. A URL-only edit is insufficient:
the published client also requires the retired `status` envelope and old
performance field locations. The compatibility module uses the same paginated
reader as Seam; median speed keeps its original meaning and Performance v3
means are exposed separately. Missing legacy fields are `null`.

After building the reviewed release through normal deployment tooling, an
operator can prepare these two files for each existing backend installation:

```bash
# AA_DIST is the confirmed existing npm package dist directory, not the broker.
# RELEASE is the reviewed Seam build, with matching source/compiled hashes.
cp "$AA_DIST/api.js" "$BACKUP/api.js"
# Also preserve a pre-existing seam-aa-source.js, if present, for rollback.
cp "$RELEASE/packages/core/dist/core/model-metadata/artificial-analysis.js" "$AA_DIST/seam-aa-source.js"
cp "$RELEASE/ops/artificial-analysis-mcp/api.mjs" "$AA_DIST/api.js"
```

The compiled reader has no runtime imports, so the copied module needs no Seam
installation or new dependencies beside it. Use Seam's supported Node version
(Node 22+) and the existing broker's normal restart procedure; no endpoint,
credential or launch-policy edit is required. This is an explicit version-scoped
compatibility overlay, not an npm upgrade or fork. Reinstallation of the npm
package overwrites the overlay, so record both installed file hashes and revisit
it when upstream publishes a migration. Rollback restores the saved API module
and prior helper state, followed by that same broker restart.

Verification must call both data tools, including a model from a later page;
health and tool discovery alone do not prove retrieval. Separately verify a new
successful AA source snapshot with the supported URL/parser version and inspect
normal generation-publication diagnostics. Existing matching regression policy
may retain a generation; do not weaken it to force publication. These operator
steps are separate from source-only/client-fixture checks.

AA's [official hosted MCP](https://artificialanalysis.ai/data-api/docs/mcp) uses a
remote URL and API-key/OAuth authentication. Its documentation does not establish
the same two-tool contract. Switching to it requires a separate integration
migration; it is not a transparent replacement for the configured local broker.

## Gotchas
- **Value ranking is Copilot-cost-specific** (GitHub per-token pricing). The raw
  `model_metadata_*` benchmarks are provider-agnostic.
- **Coverage is partial** — always tolerate `null` benchmark/value/pricing on
  models AA doesn't track.
- **Freshness** — data is a cache snapshot (≤12h old); `fetched_at` is on every
  response if you need to reason about staleness.

_Provenance: seam-acp issues #130 (value ranking), #132 (cross-thread control),
#134 (metadata cache), #141 (self migration), #143 (message search/read),
#145 (thread role + identity naming), #214 (optional Rebuild on migrate_self
and `/seam config set`); drain-safety fix #137._
