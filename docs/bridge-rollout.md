# Remote bridge rollout runbook

This is the reviewed update mechanism for receipt-capable Seam bridges, whether
they run under PM2 or systemd. It ships an exact committed artifact without
remote Git, detaches the bridge with `SIGUSR2`, proves the replacement on its exact
controller connection, and keeps rollback explicit and version-bound. It never
restarts the controller.

A bare invocation is read-only. Mutations require `--apply`. `--target` operates
on one exact target; `--all --rollout --apply` runs the same path for every
configured target and reports skipped hosts. Rollback remains explicit and
target-bound. There is no PM2 restart/reload fallback, environment dump, provider
authentication, or provider catalog parsing.

## Target inventory

The rollout inventory is deployment-owned. By default the tool reads
`docs/local/bridge-targets.json`; set `SEAM_BRIDGE_TARGETS_FILE` to an
absolute path or a path relative to the checkout when the map lives elsewhere.
For compatibility, an existing `ops/bridge/targets.json` is used only when
the private default is absent. Start a new map from
[`ops/bridge/targets.example.json`](../ops/bridge/targets.example.json).
Tracked documentation names no deployment-specific target file.

The map names every bridge registered in `data/channel-presets.json`,
including deliberately excluded hosts. Before constructing an SSH command, the
controller compares the two key sets and reports any divergence without
stopping unrelated hosts. Set `CHANNEL_PRESETS_FILE` when the live registry
is elsewhere.

For each enabled bridge the map pins the bridge ID, SSH alias, supervisor name,
verification agent, UID, checkout, stable entrypoint, Node executable, optional
workspace argument, and rollout root. PM2 targets also pin the PM2 module;
systemd targets pin `launcher=systemd` and their launcher path. The optional
`sessiondApp` names the daemon's supervisor app/unit (default `seam-sessiond`);
`bridgeConfigPath` selects a second instance's own config file. None is
overridable on the command line. Excluded hosts remain in the fleet denominator
and every attempted phase refuses with the recorded reason.

Before mutation, the remote program proves the live process identity. Secret
argument values are compared in memory and never printed. Ambiguity, symlink
escape, wrong owner, unexpected flags, bridge-id disagreement, or any other
identity mismatch refuses before build, upload, staging, signaling, or
activation. Deployment-specific target names, paths, and exceptions belong in
`docs/local/`.

## State machine

### 1. PREFLIGHT (read-only)

```bash
npm run bridge:rollout -- --target <bridge-id>
```

This performs only the identity proof above and reports `remote_mutation=no`.
It fails closed unless it can read and report the deployed platform,
checkout or managed-release source SHA, managed artifact checksum when present,
entrypoint SHA-256, bridge package version, protocol version 1, configured Node
and adjacent npm versions, available bytes on the rollout filesystem,
`SIGUSR2` drain handler, and both `describeModelCatalog` and `fetchModelCatalog`
RPC capabilities from the exact resolved deployment tree. Capability values are
reported as `yes` or `no`, with their conjunction in `rollout_ready`; this keeps
an old bridge inspectable while ACTIVATE and ROLLBACK refuse unless readiness is
`yes`. STAGE remains available because it does not change the running process.
Legacy checkout identity is read directly from Git metadata without invoking
remote Git; a
managed release is fully revalidated before its receipt is reported. Run the
preflight separately for each host. Choose and document a canary in
`docs/local/`; obtain separate authorization before operating on another host.

PREFLIGHT reports the daemon's main PID, actual entrypoint, release SHA, and
live holder identities through its existing `listSlots` protocol. Older daemons
are identified from their supervisor and process argv. A daemon inspection
failure is reported as `sessiond_ready=no` with the real cause; it is not hidden
behind the bridge's release. Install the standard daemon app/unit and launcher
from `ops/bridge/` before activating a host that still uses a detached daemon.
Use the same bridge config file for both processes.

PREFLIGHT also reports the inventory-bound `verification_agent` and the PM2
`process_started_at` time (or `unknown` if PM2 does not expose one). Before
ACTIVATE, the orchestrator must query `agent_quota` for that exact agent and
refuse to start when the relevant quota window is exhausted. The standalone
rollout process cannot query this safely: quota is authenticated, in-memory
controller state exposed through the orchestrator's MCP session, not a host
file or unauthenticated local endpoint. Surfacing the exact identity makes the
external precondition explicit without weakening the rollout's restricted
environment or duplicating provider collectors. If quota cannot be checked,
defer activation rather than discovering that verification is unavailable
after the pointer changes.

PREFLIGHT also proves that the configured Node ABI, platform, architecture and
the lock-pinned `better-sqlite3@11.10.0` have a reviewed upstream prebuild. It
reports `native_install_strategy=locked-prebuild` and refuses an unsupported
tuple before PREPARE, upload or `npm ci`; staging is never allowed to discover a
missing compiler/Python toolchain after mutation has begun. The bridge package
does not use SQLite for every agent, but the shared adapters runtime genuinely
uses it for AGY and Copilot session/catalog state. Keeping one fleet artifact is
safer than producing target-specific dependency graphs, so the dependency is
not pruned for Grok-only hosts.

### 1a. ENROLL (legacy → managed baseline)

```bash
npm run bridge:rollout -- --target <bridge-id> --enroll --apply
```

Every remote bridge is an unmanaged legacy checkout, and ACTIVATE refuses from
that state because it cannot prove a version-bound rollback. Enrollment is the
entrance to the safe path: it records a baseline, and nothing else.

It proves the same deployment identity every other phase does, then captures —
from live state — the checkout revision (read from Git metadata, never by
invoking remote Git), a digest of the **whole declared runtime scope**, the
entrypoint's own bytes and mode, the PM2 identity (app, cwd, exec path,
interpreter, argv), and the runtime (Node path and version, platform, UID).
Anything unreadable fails closed: a baseline that cannot be restored to is worse
than none, because it looks like one. The capture is then re-taken and compared,
and enrollment refuses `enrollment_live_state_drift` if the host moved while it
was being read.

On a genuinely fresh host the rollout root's immediate parent may not exist yet
(for the current macOS layout, `~/.seam`). PREFLIGHT reports
`release_parent=bootstrap-required` without creating it. The first mutating
phase may create exactly that one component at mode 0700 only after proving its
existing parent is a canonical, real directory owned by the configured UID;
symlinks, the wrong owner, a missing anchor or multiple missing components still
refuse. This makes the reviewed path itself the bootstrap instead of requiring
an operator to improvise `mkdir`.

The runtime scope is `packages/adapters/dist`, `packages/bridge/dist`,
`node_modules`, and the package manifests, recorded in the baseline itself. It
is deliberately a whole-tree digest rather than a walk of the entrypoint's
import graph: closure tracking is more precise, but its failure mode is silent —
a dynamic `import()`, a bare specifier resolved through conditional exports, a
`require` inside a dependency or a native addon the walker does not model is
simply absent, and an absent file is exactly the defect this guards against.
Hashing everything in scope can only over-capture, which fails loudly. The
stable entrypoint is excluded from that digest because during managed operation
it is a symlink into a release; its bytes are held and verified separately as
the preserved baseline copy.

Symlinks are followed and their targets hashed, not recorded as link text. A
reference recorded only by name is a hole: the bytes it resolves to are what the
process loads, so a dependency linked out of `node_modules` could drift while
the link text stayed identical. Refusing escaping links instead is not an
option — a real checkout's `node_modules` contains workspace links
(`@seam/adapters`, `@seam/bridge`, `@seam/core` resolve into `packages/`) and
`.bin` shims that link across packages, so that rule would refuse every real
host. Following is bounded rather than trusted: targets are canonicalized
first, a target already hashed is referenced instead of re-hashed (which also
terminates cycles), targets outside the checkout are recorded in the baseline as
`runtimeExternalRoots` so the inclusion is explicit, and the file/byte limits
apply to the whole traversal. A link pointing at the stable entrypoint (the
`.bin` launcher shims do) is recorded as such rather than followed, so the
digest does not change merely because the host is currently activated. Special
files are refused outright; a hardlink is an ordinary file and its content is
hashed.

The traversal ceiling charges **every entry** — regular file, directory,
symlink, duplicate/cycle reference, and absent scope root — because each costs
an `lstat`, a sort position and a digest line. Charging regular files alone left
a symlink- or reference-heavy tree free to walk past the advertised limit. The
byte bound is separate and bounds content, so work that carries no bytes (an
empty file, a directory, a reference) is bounded by the entry ceiling instead of
escaping both.

Both ceilings are tested **before** the work they bound. An entry is charged and
checked before its content is opened, so an over-limit file is refused without
ever being read — charging inside the expression that read the file meant a
multi-gigabyte file could exhaust memory before the controlled refusal ran.
File hashing is incremental, so resident memory is one chunk regardless of file
size and a file that grew past its charged size is caught during the read.
Directory enumeration is bounded the same way: a listing must be materialized to
be sorted (the digest is stable only because the order is fixed), so enumeration
stops as soon as that directory alone cannot fit the remaining budget, leaving at
most `remaining + 1` names resident. So the entry ceiling bounds enumeration and
serialization, not merely the accepted digest. Measured on this checkout with links followed: 16,421 entries
(14,396 files, 1,969 directories, 28 symlinks, 28 references) and 247.06 MiB,
against the 120,000-entry / 1-GiB bounds. A declared scope root that does not
exist — a host whose bridge has not been built yet — is recorded as absent
rather than skipped, so its later appearance is drift.

Enrollment preserves the one artifact a later activation would replace — the
stable entrypoint file — inside the baseline directory, verified against its
recorded hash. That is what makes the baseline a restore target rather than a
description of one.

`--restore-baseline --enrollment-id <64-hex>` **verifies before it changes
anything**: the recorded revision and every recorded non-entrypoint runtime file
must still match. Only then does it put the preserved bytes back at the exact
path and mode, re-prove the result, and withdraw the enrollment pointer; the
immutable record and preserved copy remain for audit. If the surrounding tree
drifted, restore refuses and leaves both the current entrypoint and the
enrollment pointer exactly as it found them. Restoring only the entrypoint onto
a drifted checkout would report success while leaving the host to start a
combination that never existed, so it is not treated as a restore at all.

Enrollment **does not alter or signal the runnable deployment**: no entrypoint
switch, no install, no signal other than `kill(pid, 0)` for liveness. It is not
a filesystem no-op — it creates and chmods rollout metadata under the release
root and takes and releases the target lock — but the running process and the
bytes it would run after any restart are untouched, so enrollment can never
silently upgrade a host. Activation stays a separate, later, explicitly invoked
phase.

Re-running is idempotent in durable state: an unchanged host re-reports its
existing baseline and every recorded artifact stays byte-identical. The rerun
does still take and release the target lock and re-apply 0700 to the metadata
directories. A host whose runtime tree changed since enrollment refuses with
`enrollment_baseline_drift` rather than overwriting the evidence, and a pointer
with no record behind it refuses with `enrollment_record_missing`.

PREFLIGHT reports `enrolled` (`yes`, `no`, or `drifted`), the enrollment ID, the
baseline digest, and `baseline_rollback_proof`. `drifted` is re-derived from
live state, never trusted from the file.

A target that is explicitly unmanaged (`sshAlias: null` with an
`unmanagedReason`, #282) is refused before any command is constructed, for
enrollment exactly as for every other phase: recording a baseline for a host
with no verified management path would produce a rollback target nobody could
restore to.

### 1a-bis. REBASELINE (managed host, drifted or updated)

```bash
npm run bridge:rollout -- --target <bridge-id> --rebaseline --apply
```

`--enroll` refuses once the live entrypoint is a release stub
(`enroll_requires_legacy_checkout`). That guard stays: a first baseline is still
a legacy checkout. After the host is managed, ordinary maintenance — a
`nodePath` correction, an `npm ci` that changes `node_modules` — makes
PREFLIGHT report `enrolled=drifted` while the bridge stays healthy. There is no
supported hand-edit of the baseline files; a baseline that cannot be restored
to is worse than none, because it looks like one.

`--rebaseline` is the auditable remedy. It requires an existing enrollment
record (even if drifted) and a live managed release. It captures the current
stub's **resolved release** (source SHA, checksum, stage id, realpath) plus the
checkout runtime tree as it is now, writes a new enrollment record that keeps
the previous id for audit, and writes `baselines/<id>.receipt.json` with
`kind: "rebaseline"`. It does not signal or change the running process.

An unchanged host re-reports `rebaseline=unchanged`. A legacy checkout is
refused (`rebaseline_requires_managed_release`). Unreadable state still fails
closed. A later `--rollback` of a subsequent activation restores the
rebaselined release through the ordinary managed-to-managed path.

Enrollment records `rollbackProof` on the baseline: which proof a rollback onto
it could actually produce. `receipt` means the ordinary
nonce/PID/instance/two-RPC proof is available. `reduced-baseline` means the
deployed bytes predate the receipt mechanism, so no restore of them — however
exact — can ever emit one. It is a description of the baseline, not a gate.

A legacy host with nothing enrolled, or whose recorded baseline no longer
matches it, is still refused: `legacy_previous_release_not_receipt_capable` and
`enrolled_baseline_state_drift`, in both the remote program and the local
capability gate that runs first.

The baseline record is `formatVersion: 2`, `kind: "enrolled-baseline"`. A
version-1 record is refused rather than reinterpreted, across preflight,
enrollment, restore and activation; re-running `--enroll` does not migrate one,
it refuses it, so a host holding a v1 record must have it removed deliberately. It
records a Node runtime, a JavaScript checkout entrypoint, this exact runtime
scope, and a `processManager` snapshot whose `manager` is `pm2` or `systemd`.
A host that does not fit that shape — native artifacts, a third supervisor —
needs a genuinely separate version-3 capture and restore path, not extra
fields bolted onto version 2.

### 1b. The FIRST managed activation, from an enrolled baseline

A host whose live entrypoint is a legacy checkout has no managed release to roll
back to, so its activation cannot offer the usual rollback target. Such a
transition may instead use the verified enrolled baseline as its rollback
target.

**The guarantee is a precondition, not a count, and not a list of routes.** The
gate checks exactly two things, and they are the whole condition:

1. the live entrypoint is the checkout's own regular file rather than a symlink
   into `releases/` (`before.legacy`); and
2. the host has a recorded baseline that **still verifies** right now — recorded
   revision, every non-entrypoint runtime-scope file, the whole runtime-tree
   digest, and the entrypoint's bytes and mode.

So the path is reachable whenever the host is in that state, and never while a
managed release is active. It is **not** "once per host", and it is not limited
to any particular way of arriving there. Any operation that leaves the host on a
verified legacy baseline reopens it: never having activated at all; rolling back
a baseline-backed activation; or `--restore-baseline` followed by re-enrollment,
which is precisely what restore is *for*. Do not read the list as exhaustive —
check the precondition, which `preflight` reports directly as
`artifact_mode=legacy-checkout` with `enrolled=yes`.

A host in that state genuinely *is* legacy again and faces the original problem,
so refusing it there would strand it with no way forward at the moment it most
needs one. What re-entry costs varies by route and should not be assumed: a
rollback of a baseline-backed activation carries that rollback's full proof
obligations, while restore-then-re-enroll carries restore's and enrollment's
instead. Rolling back a *managed-to-managed* activation returns the host to the
previous **release**, not to the baseline, so ordinary rollout activity does not
reopen the path.

Each use is separately auditable: every activation writes an immutable record
under `activations/`, and exactly those whose `previous.kind` is
`enrolled-baseline` took the reduced path.

**What it proves.** The forward direction is not weakened at all. The new release
must itself be receipt-capable, and the replacement must present the ordinary
receipt on its own controller connection: nonce, PID, instance, bridge id, and
both catalog RPCs, within the window. A first activation onto a release that
could not emit that receipt is refused (`first_activation_release_not_receipt_capable`),
because it would leave the host with no provable state in either direction.

**What it does not prove, and says so.** If that activation has to be rolled
back, the bridge restored from the baseline cannot emit a receipt — its bytes
predate the mechanism. The rollback therefore produces the strongest proof that
baseline can emit: the recorded checkout revision and every runtime-scope file
still hash to the baseline; the entrypoint bytes **and mode** are restored
exactly and both re-verified after the switch — applying a mode during restore
is not the same as proving it afterwards, and a mode that changed between the
rename and the proof is refused as `baseline_entrypoint_mode_mismatch`; the old PID exited; a distinct owned replacement PID
appeared; PM2 still maps it to the exact app, interpreter, cwd and bridge id; and
the restored bytes carry protocol 1 and the SIGUSR2 drain handler. The record
states `proof: "reduced-baseline"`, `catalogRpcsVerified: false` and
`controllerObserved: false` explicitly, so a later reader can tell which
verification a given transition received rather than inferring it from a missing
field. **This is a weaker guarantee than every other transition in this runbook,
accepted deliberately, and only while the precondition above holds.**

**It retires itself while the host stays managed.** After the activation the
stable entrypoint resolves into `releases/`, so the host is no longer legacy and
this path is unreachable for as long as that remains true — which is every
ordinary activation thereafter. It becomes reachable again whenever the host
returns to a verified legacy baseline, by any route, exactly as the precondition
above describes. There is no flag, environment variable or persisted "first
activation allowed" state, and nothing has to be remembered and unset; the live
entrypoint plus a verifying baseline is the whole condition.

**The capability gate is decomposed, not relaxed.** The local gate still requires
the old process to be drainable with `SIGUSR2` and to speak protocol 1, because
the transition itself depends on both; it refuses with
`enrolled_baseline_not_drainable` or `enrolled_baseline_protocol_unsupported`
otherwise. The two catalog RPCs are no longer demanded of the OLD process,
because they are served by the NEW release and proven on the new connection.
Managed-to-managed activations are unchanged and keep the full requirement.

Before using this, the baseline must have been proven restorable end to end on
that host: `--restore-baseline` exercises the same verification the rollback
would, without signalling anything.

Enrollment changes nothing about turn ownership. The bridge detaches on
`SIGUSR2`; sessiond's holders retain running work through both bridge and daemon
replacement. A live turn is not cancelled or restarted by a rollout.

### 2. PREPARE + UPLOAD + STAGE

```bash
npm run bridge:rollout -- --target <bridge-id> --stage --apply
```

The local side refuses a dirty worktree, resolves `git rev-parse HEAD`, builds
only adapters and bridge, creates a deterministic USTAR/gzip artifact, and
records every member's path, size, and SHA-256 in its manifest. The upload uses
an operation-random temporary name. No remote Git command runs.

After re-proving identity, PREPARE creates only the allowlisted rollout
directories with mode 0700 and checks their canonical paths and owners. STAGE
holds the target's exclusive lock while it consumes the upload. Before writing
any archive member it checks the compressed/expanded/member/count limits and
every tar header. Absolute, traversing, empty, ambiguous, control-bearing,
duplicate, prefix-conflicting, unexpected, linked, device, FIFO, and other
special members are refused.

Extraction writes regular files one by one with exclusive create into a fresh
private `.stage-*` directory. The manifest, all file hashes, package names, and
lockfile workspace identities are checked again. `npm ci` receives a minimal
secret-free environment and the committed lockfile. Its restricted `PATH`
prevents user shell configuration, Homebrew/MacPorts tools and unrelated global
binaries from silently changing the install. `--bin-links=false` prevents the
arbitrary `bin` entries declared by dependencies (and workspace links) from
becoming executable symlinks during staging. Relaxing either would make the
release depend on unrecorded host state and expand the code npm lifecycle
scripts can execute.

The one native lifecycle needed by the validated lockfile is handled narrowly:
a private per-stage directory exposes only `prebuild-install`, pinned to the
configured Node and the freshly installed lock-declared module, plus a
`node-gyp` refusal shim. The directory is removed before the release digest is
created. This retains `--bin-links=false`'s boundary without making the entire
dependency bin set executable, and it prevents a failed prebuild from falling
through to an undeclared compiler/Python environment. Shipping binaries in the
Seam artifact was rejected because it would make this repository responsible
for building and attesting every native fleet tuple; a per-target compiler
toolchain was rejected because the supported fleet tuples already have upstream
prebuilds and compilers would add mutable host prerequisites. Links produced by
npm are materialized only when their canonical targets remain inside the stage;
links and special files are forbidden in the final release. A full-tree digest
and random stage ID are placed in `release-receipt.json`, after which the directory
is atomically published as `releases/<sha>-<archive-checksum>`.

An existing release is never trusted by pathname or one state file. Reuse walks
the entire tree, rechecks types, owners, exact top-level/package layout, source
manifest hashes, stage receipt, and whole-tree digest. Interrupted/failed stage
directories remain versioned under `failed-staging/` for audit.

STAGE prints an exact activation command containing SHA, artifact checksum, and
stage ID. Do not substitute a branch, tag, or different stage ID.

### 3. ACTIVATE + VERIFY

Use the exact command printed by STAGE. Shape:

```bash
npm run bridge:rollout -- --target <bridge-id> --activate \
  --sha 0123456789abcdef0123456789abcdef01234567 \
  --checksum 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  --stage-id 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  --apply
```

ACTIVATE first proves the active deployment, lock roots, current managed release,
and requested release, then takes the target lock and proves them again. It
writes an immutable activation intent and a fresh random activation envelope
bound to target, app, source SHA, checksum, stage ID, old PID, start time, and
deadline. It atomically switches the stable entrypoint, sends `SIGTERM` only to
the daemon's proven main PID, and lets its existing supervisor respawn it on the
new release. It verifies the new daemon and reattached live holders, then sends
`SIGUSR2` to the old bridge if it has not already exited on daemon disconnect.
Neither signal targets a holder or agent child. This is safe even when a legacy
PM2 app would tree-kill on `pm2 restart`; that command is never used.

A bridge already on the requested release is not enough: a stale daemon is
updated through the same activation. If both are already current, activation
reports `activation=current` without signalling either process. Intent and
outcome records include before/after daemon and holder identities.

Within the bounded timeout, success requires positive observation that the old
PID exited; a distinct, owned PID appeared in the exact PID file; the supervisor
still maps that PID to the exact app/interpreter/cwd/stable entrypoint/argv; the
stable entrypoint resolves to the requested release; and that process presents
the exact activation nonce and PID in its hello. The deployed tree must still
advertise protocol 1, `SIGUSR2` drain, and rollout readiness.

Catalog reachability is a stronger claim than deployed. The running controller
already refreshes one binding on hello (`verifyStagedReleaseCatalogRpcs`); that
is not the periodic fleet sweep, and activation does not wait for the sweep.
After the replacement is up, activation watches the receipt for 20 seconds —
long enough for the on-hello call. Do not lengthen that watch to the refresh
interval.

- A binding receipt with both catalog RPCs and a matching controller ack is
  `activation=verified` and `catalog_rpcs_verified=yes`. The record is
  `.verified.json` with `verification.forward` `receipt`.
- Hello with no settled catalog receipt is still `activation=verified`,
  `catalog_rpcs_verified=no`, and `verification_reason=catalog_rpc_not_observed`.
  The record is `.verified.json` with `verification.forward` `hello`. That is
  not a failure.
- A receipt that binds and then contradicts this activation (a start time
  before the window, or a controller ack for this activation id that
  disagrees), or a replacement that never reconnects, is
  `activation=verification_failed` with a named reason and `.failed.json`.
  A receipt left by an earlier activation of the same release is not that
  contradiction; activation waits for the replacement to overwrite it. The
  remote command exits 0 so the named lines are the report and rollback stays
  available. A pointer, PID, or supervisor identity that changes during the
  re-check is still a hard failure.

Catalog RPC timestamps and the controller-ack stamp are concurrent event
streams. Order is enforced within each stream on the settled receipt. The
window allows 2s of NTP skew across streams. A mid-write snapshot, including
fetch stamped before describe, is not treated as tampering. The bridge rejects
an acknowledgement whose artifact identity does not exactly equal its
activation envelope.

The activation ID and its exact rollback command are recorded before signaling
so they remain recoverable if activation itself fails. Once the replacement PID
and entrypoint are proven, an immutable `.observed.json` is also written; it
permits an explicit rollback of a replacement without guessing a PID.

Operator output for a failed verification leads with the deployed SHA/checksum,
live target, process evidence, verification agent, and post-activation
capability flags. It then names the reason and offers the explicit rollback
command last. A hello-only success is not reported as a failure, and a failed
verification is not reported as a success.

A live old PID or a changed replacement identity remains an activation failure.
The runner also bounds wall time and stdout/stderr bytes, kills and awaits an
over-limit subprocess, cleans listeners/timers, and returns symbolic/redacted
diagnostics.

The ready receipt also carries secret-free adapter refusals from the replacement
bridge. A verified activation with one or more refusals remains active and prints
`adapter_inventory=degraded`, one `adapter_refusal=<agent>:<reason>` line per
omitted adapter, the names of any missing configuration fields, and
`upgrade_status=verified_with_adapter_refusal`. This deliberately does not block
the code upgrade: only the adapter whose configuration or runtime cannot be
verified is refused, while the host and its other adapters keep serving (#329).
An operator who intentionally removes native agy must set `AGY_ENABLED=false`;
that explicit state produces `adapter_refusals=none`. An absent enable flag while
an `agy` executable is still installed is not treated as intent, because that
has previously removed agy from a deployment during an upgrade.

After a managed activation, PREFLIGHT may report `enrolled=drifted` because the
live entrypoint deliberately moved away from the enrolled legacy baseline. That
is expected and is not an instruction to overwrite the baseline: enrollment is
only for a live legacy checkout. The activation record retains the verified
baseline as that transition's rollback target.

### 4. ROLLBACK (explicit, never fleet-wide)

Use only the exact activation ID printed by the failed canary activation:

```bash
npm run bridge:rollout -- --target <bridge-id> --rollback \
  --activation-id 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  --apply
```

ROLLBACK takes the same target lock and selects that activation's immutable
verified, observed, or pre-switch intent record, in that order. It refuses
unless the stable entrypoint still resolves to the exact failed SHA/checksum
release and the current PM2 identity is consistent with that record. For an
intent-only interruption, the original PID may still be live; if a different
PID appeared before observation, its exact activation envelope and receipt PID
must bind it to the same failed activation. The current failed release, its
activation envelope, and the exact previous release receipt/tree are fully
revalidated before any switch. ROLLBACK then writes an immutable rollback
intent, atomically restores the exact previous entrypoint, and cuts sessiond
back to that release by the same main-PID-only path. It detaches the bridge with
`SIGUSR2` if still needed. It applies the same old-exit/new-PID/
supervisor/entrypoint proof, and the same 20s hello observation, to the
previous SHA, checksum, stage ID, and a new rollback nonce. Catalog RPCs in
that window are recorded when they arrive; they are not a second wait on the
fleet sweep. A verified forward record does not require its receipt file to
stay byte-identical. Later catalog RPCs for other agents append to it.
Rollback refuses that record only when the activation id, pid, source SHA, or
artifact checksum no longer match. Success produces an immutable versioned
rollback outcome; mutable target-only state is never used.

### Release cleanup after verification

A verified activation keeps the bridge release, the sessiond release, the
recorded rollback target, and three other recent releases (by directory
modification time). It also keeps releases named by live processes. Linux
checks process arguments, executable, working directory, root, open files and
file mappings through procfs. macOS uses the process list and open-file
inventory. The scan uses available information for other users' processes.
For the release directory owner it requires readable command lines, even
when the OS restricts file inspection. Managed slot holders and adapter
children name their release in their command lines. A missing command line
for an owned process skips pruning and reports the cause.

To inspect the current verified activation and list its keep and removal
candidates without changing the host:

```bash
npm run bridge:rollout -- --target <bridge-id> --prune-plan
```

The verified activation's existing lock covers the inspection and moves
eligible directories into a temporary directory under `releases/`. Deletion
then runs at low priority in the background. The rollout reports the cleanup
log under `releases/` so any deletion error stays visible. Cleanup failures
leave the verified rollout in place.

## Reconnect updates and sleeping Macs

The controller subscribes to its existing bridge-ready event and invokes the
same staged rollout for an outdated managed bridge or daemon. Hosts run serially;
a reconnect during that host's update does not launch a second update. Failed,
disconnected and unmanaged hosts are named, and an unsuccessful host is tried
again on its next connection. There is no periodic update loop. Git ancestry
determines "outdated": a newer bridge is not rolled back during a bridges-first,
controller-last deployment.

For Darwin, mutating rollout phases read `pmset -g batt` and proceed only on AC
or at least 15% battery. A separate SSH worker holds
`caffeinate -i -s -w <worker-pid>` across upload, install, cutover and verification.
Closing that worker releases the inhibitor on success or failure. A low-power
host is reported as skipped, not updated. Rollback still requires its exact
activation ID.

## Locks and recovery boundaries

One atomic lock directory per target spans each STAGE/reuse, ACTIVATE, or
ROLLBACK transaction. A live owner or a lock younger than 15 minutes refuses
with `target_lock_busy`. A dead lock older than 15 minutes is atomically moved to
`stale-locks/` with its operation ID and timestamp before retry; malformed or
racing lock state refuses. Never delete a lock by hand while its owner is live.

- Failure before the entrypoint switch: the active process is untouched. Inspect
  the symbolic refusal and immutable stage/intent records; retry only after the
  cause is understood.
- Failure after the switch or `SIGUSR2`: there is no automatic rollback. Use the
  exact activation ID. Rollback itself refuses if live state drifted.
- An activation with `.observed.json` but no verified outcome may be rolled back
  explicitly by its printed activation ID; rollback first requires that exact
  observed PID and release still be active. If interruption occurred after the
  stable pointer switch but before `.observed.json`, the immutable intent is the
  recovery boundary: rollback requires the pointer at the exact intended failed
  release, the exact activation envelope, the fully valid failed and previous
  release trees, and either the unchanged recorded old PID or a receipt-bound
  replacement PID. If the pointer never switched, drifted elsewhere, or any
  identity is ambiguous, rollback refuses. No record permits guessing.
- Legacy code cannot emit a nonce/PID/instance/two-RPC rollback receipt. ACTIVATE
  therefore fails closed until the host has been explicitly enrolled (§1a) with a
  baseline that still verifies. An activation from that baseline (§1b) has a
  reduced ROLLBACK proof, and both the activation and the rollback record say so
  explicitly. That applies to any activation taken while the host is on a
  verified legacy baseline — see §1b for the precondition — and not to a fixed
  number of transitions. Every activation taken while a managed release is
  active requires the full receipt in both directions.
- Never replace a refusal with `pm2 restart`, `pm2 reload`, a provider login, or
  an environment/PM2 dump. Emergency/manual recovery is outside this automated
  transaction and requires a separate operator plan.

No command in this runbook deploys to both hosts. Independent QA is required for
every exact PR head before any production use.
