# Coordinate projects from a portfolio thread

A portfolio thread can discover Seam threads and read bounded history across
owner-designated Discord project channels, including another guild served by
the same deployment. Its ordinary local roster and history defaults stay local.

## Owner setup

1. Ensure the bot is present and can view the project channels in each guild.
   Use the deployment's existing channel activation: `/seamadmin project new`
   in the project channel, or its existing `DISCORD_ALLOWED_CHANNEL_IDS` setting.
2. In the file already selected by `CHANNEL_PRESETS_FILE`, add `projectChannels`
   to the **portfolio thread's** entry. Use channel IDs, not guild IDs, thread
   IDs, names, or categories. These illustrative IDs are synthetic:

   ```json
   {
     "threads": {
       "700000000000000001": {
         "projectChannels": ["700000000000000003", "700000000000000007"]
       }
     }
   }
   ```

   Preserve the file's other entries. `projectChannels` is a raw array, not a
   `{ "value": ... }` field. The existing preset-file watcher applies valid edits
   without a restart, context reset or model change. Removing an ID or the field
   removes that additional discovery/history scope on the next tool call.
3. Ask the portfolio agent to call `threads()`. Its local roster also identifies
   the configured project channel IDs. Other threads do not inherit this entry.

This grants discovery and history visibility. It does not grant thread
configuration, session reset, human choice selection, or configuration-admin
powers. Existing dispatch and `peek` access are unchanged.

## Agent workflow

- `threads({scope: "700000000000000003"})` lists that project's bound Seam
  threads with their normal identities, busy flags and work-progress evidence.
  It works for both a lead orchestrator and independent topic threads. It does
  not list every Discord thread that has never been bound to Seam.
- `read_messages({thread: "<returned thread ID>", limit: 20})` reads an ordered
  bounded window. Use `around`, `before` or `after` to follow a source anchor.
  Messages retain their source jump links, including the destination guild.
- `search_messages({query: "milestone", threads: ["<returned thread ID>"]})`
  searches explicit project threads. Omitted `threads` still means this thread;
  `threads: "channel"` still means local siblings.
- For a free teammate, use `handoff({worker: "<thread ID>", prompt: "..."})`
  or `forward`. The existing admission queue runs in that thread's session and
  the normal correlated report-back returns to the portfolio. `reportBack:false`
  keeps the result at the worker. For a busy teammate, prefer `send`; its inbox
  remains pull-only. A queued handoff does not interrupt running work.

An accessible channel with no bound Seam threads reports an empty roster.
A disabled project or failed platform lookup reports an error, including the
platform's cause. It is not an empty project. Check the owner configuration,
existing activation and bot access in the other guild when that occurs.

Raw snowflake dispatch targets, preset specialists, `agent@host`, `peek` and
the existing report-back attribution keep their established behavior. Project
scope does not impose new restrictions on those existing routes.
