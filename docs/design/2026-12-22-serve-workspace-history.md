# Persisted workspace history in Serve

[English](2026-12-22-serve-workspace-history.md) | [简体中文](2026-12-22-serve-workspace-history.zh-CN.md)

## Problem and scope

For [#21729](https://github.com/QwenLM/qwen-code/issues/21729), a valid
primary starts Serve after a persisted secondary checkout disappears.
Serve retains the registration and skips runtime creation for that workspace.
Clients use the existing Daemon SDK with either the original workspace ID or
the exact registered canonical cwd. Execution still requires an authorized
runtime. Reattachment and migration are out of scope.

## H1 · Resolution and reads

In the CLI Serve registration store, add optional evidence of the session
runtime root at trusted registration. Bind the proof to the existing primary
scope and canonical secondary. Missing evidence on an older registration
disables this path. Repeating `persist: true` for an active trusted runtime
can supply missing evidence under the store lock while the original
directory is present. Preserve existing bindings and display names.
Never infer a storage root from a sanitized folder name.
Limit resolution to secondary registrations skipped at startup. Require current folder trust, an unchanged registration and daemon data root
(resolving `QWEN_RUNTIME_DIR`, or a workspace-independent global
`advanced.runtimeOutputDir`, before `QWEN_HOME` / `~/.qwen`; workspace-relative
global `runtimeOutputDir` disables this path), no
registry entry or pending management operation, and a genuinely absent
checkout. Reject redirects, aliases, competing copies and unverifiable
ownership. Both singular and plural routes look up selectors in the saved
registrations. Only the stored cwd supplies the filesystem path.
A verified history source uses the same transcript redaction policy as a
trusted runtime. Workflow commands remain visible, skill bodies stay hidden,
and trust is checked even on conditional reads. A rejected `liveOnly`
request returns `workspace_mismatch` without exposing workspace paths.

Keep the workspace routes and daemon client unchanged on the wire. List
and search share persisted catalog logic with live sessions omitted.
Use Core's read-only ownership check for sessions from a project's default
worktrees. Exclude ambiguous rows before pagination and search limits and
recheck returned rows. Skip Git probes and sidecar writes. Transcript and turn readers reuse
the snapshot, cursor, replay, serialization and redaction pipeline. Check
active ownership on every page, including continuations. History is never
an execution registration and does not acquire a bridge.

The workspace-qualified single-session Context, Goal and Artifact Library
GETs also accept active or archived history. Resolve the unique on-disk UUID
spelling across both directories under the shared archive coordinator.
Use the persisted readers with disk index writes disabled. Artifact reads
honor the persistence switch and return metadata only. Recorded approval
mode describes past state and never grants execution permission. Recheck
the registration, trust, live owner, transcript identity and archive
generation before returning a no-store response. This does not enable
archived transcript replay, batch libraries, streams or mutations.

Single-session attachment listing and download use the same checks and
the existing Serve attachment configuration. For each of the canonical
and stored session IDs, consult the current operator-configured root
first and the default runtime directory second. Changing the configuration
does not search previous roots or require a new registration field. A
missing file or unavailable volume can fall back. Once a file is selected,
failure to open it or a change during the read must not substitute another
copy. Match names exactly even on case-insensitive volumes.

Resolve system aliases above the configured base only. Reject redirected
directories from that base down, non-regular files, multiple hard links,
unverifiable identities and files over 8 MiB. Read through a bounded handle
and recheck the directory chain and file before returning bytes. Reads
never create attachment directories. This assumes a trusted local storage
base and cooperating processes. Path checks cannot exclude a transient
ancestor swap that is reversed between checks.

## H2 · Restricted archive changes

The two workspace archive routes keep their normal mutation middleware and
online idle checks. For an absent checkout, take the Serve coordinator per
session. Serialize admission across processes in the canonical runtime root,
keyed by the sanitized project storage directory so symlinked paths and
colliding folder names share one ownership scope. Serve publishes an owner
before building a workspace bridge and retains it until that runtime is
disposed, shutdown completes, or failed startup cleanup finishes, including
transitions. On resume, a recorder without
a lifetime lease publishes a passive claim anchored to `storage.getProjectRoot()`
until it closes. This covers model discovery before the next prompt reaches
disk. Foreground startup never waits for maintenance. Only the maintenance
writer checks competing claims and colliding or nested daemon discovery entries
in both the daemon discovery directory and `<runtimeBaseDir>/daemon`.
It ignores and cleans up an abandoned claim only for a confirmed absent or
zombie PID on the same host and, on Linux, the same boot and PID namespace. Unknown claims block
maintenance regardless of age. CLI and TUI commands stay unchanged. The CLI
publishes the same owner claim for recording sessions as described in H4.

Also require a writer lease on the actual source with Core's local dead
owner recovery and no takeover of a sealed lease. Use
the engine's short archive lock and generation check shared with legacy
recorders. Older headless writers can leave a pending prompt without a
lease. Stream the original JSONL once under the lease and require a completed
assistant text reply with no pending tool call. Uncertain sessions stay
read-only. Revalidate trust, registration, absence, owners, identity and
sidecars before rename. Refuse conflicting copies even with conflict
resolution requested. Managed sessions and worktree-owned sessions block writes.
An empty schedule or tasks owned exclusively by other sessions allow maintenance.
Block a task or run tied to the target, unresolved ownership, malformed data
and concurrent task updates. Move unambiguous legacy sidecars with uppercase
UUIDs to their canonical names. Reject duplicate names and destination conflicts. The TUI retains its runtime status on exit.
Leave it in place and require a matching local session and a confirmed
absent PID. Deny foreign or uncertain status. Unarchive uses the same title
rules as an online workspace. If an active session already has that title,
Core appends a title record with the next available numeric suffix to the
restored session. Otherwise the title stays unchanged. Finish asynchronous
title lookup before the final checks. Commit the title and move synchronously,
rechecking holders, directory absence, identity and locks after a title
append. The append cannot push the completion check outside a tail window.
Keep the original busy or conflict reason on failure before a move. Redact
unexpected errors. Report confirmed moves alongside maintenance errors and
invalidate both lists even on failure. A draining daemon returns HTTP 503
with `daemon_draining` and stops the batch. This assumes cooperating processes on one local
filesystem. Stop older clients without admission markers before writing.

## H3 · Harness history reads

Use the runtime root already bound to the missing workspace. Check both
the legacy chats directory and Core's Harness project directory, including
their archives. Never search another config home. Resolve the Harness bucket
independently because its spelling can differ for long paths and on Windows.
Core reads the transcript identity even when metadata precedes the first
message. Require the stored session ID and workspace ownership before
including the session in a result.

For two copies with identical ID spelling and state, require the same
verified owner and prefer Harness for replay. Matching worktree copies
remain readable. A foreign copy, ambiguous spelling or conflicting state
cannot authorize a read. Check the selected layout and file identities
again before returning replay or details. For resource reads, check each
copy's link count, size, change time and archive generation, including the
legacy copy that supplies the artifact snapshot. Read each generation beside
its active file even when the transcript is archived. A verified Harness-only session has no
legacy artifact snapshot and returns an empty library even when the workspace
is running and the session is unloaded. Track changes to both layouts in
the artifact cache.

## H4 · Harness archive and restore

Apply H2 to the actual Harness source. The TUI and headless CLI claim the
resolved startup workspace until the recording session takes over.
Multi-session hosts leave their launch directory free. Each persistent
session claims its own project root in the Harness config home before its
writer opens. Release that claim on disposal after the writer closes or
at process exit. Switching TUI projects replaces the session, while a worktree
visit keeps the original transcript home. The CLI writes the existing owner marker
without loading Serve or legacy Core. Keep the plain path claim if resolving
the physical path fails. Stop older writers without claims
first. Keep legacy sidecars in the corresponding chats directory.

For a verified same-state pair, keep one lease keyed by session ID on
the preferred Harness file. Check both files for managed execution.
When migration leaves the legacy copy ending in a prompt or tool result,
require its UUID and message kind on the completed active Harness branch.
For a legacy assistant tool call, match its message UUID and all call IDs.
If resume skipped that interrupted message, require the converter's message
ID and a later prompt on the completed branch.
An unmatched pending tail still blocks the move. Record the legacy file's identity,
size, modification and change times before checking completion. Reject
changes to either file or the set of sources before the move. Report a
disappearing legacy copy as a transcript change. Hand the
pair to Core once under its two archive locks. Core may append a title
to the preferred file during restore. Verify that both original files
reached their respective destinations before reporting success.

The two histories can differ after resume. Never merge their content
or resolve a split active/archived pair automatically. Core attempts
rollback on a failed rename. A crash or failed rollback can still split
the pair, which requires online maintenance. Verify with a resumed legacy
fixture, concurrent writes, rename failures and repeated archive/restore.

Stream the original entries under the lease. Resolve the active branch
before checking calls and replies. Group parallel results by assistant
within one turn, separating retries after a rewind. A checkpoint following
an attachment or ordinary system message can name that record or the latest
conversation message. A completed turn with a new checkpoint supersedes a
historical rewind. Reject a trailing rewind or an invalid leaf. A compact
summary and its prefix carry the previous turn's completion state. Follow
a retained tail even when written before its summary.
Require an assistant text reply ending in `end_turn`, `max_tokens` or
`refusal` with no unresolved tool calls. Allow same-directory forks and
completed worktree visits. Ignore explicit empty checkpoints before the
first message. Sidechain messages neither complete a main turn nor clear
its pending tool calls. A worktree relocation must match the following
worktree state and its original workspace. A validated `pendingExit`
returns the runtime to that workspace. Compare paths case-insensitively
on Windows, as in the workspace ownership check. Refuse malformed JSON
or content blocks, uncertain records, open
worktrees and unrelated relocation. Preserve Core's
duplicate-title handling. Verify with native and forked CLI conversations
including a tool call, a restart after the
checkout disappears, archive, denied replay and restore. Without a title
collision the restored bytes must match and the checkout must stay absent.

## Verification and decisions

Use an earlier CLI to record three sessions. Persist the secondary, archive
one session, remove the checkout and restart. Verify active and archived
lists, ordering, pins, search, pagination, turns, archived denial, unchanged
storage and denied execution. Cover revoked trust, root mismatch, symlinks,
collisions and transitions. Verify the old client and earlier CLI still work.
Exercise all five GETs by ID and cwd before and after a restart, including
uppercase IDs, custom root changes, fallback, link rejection and read races.
Verify that restoring a duplicate title leaves the active session intact.
Test competing Serve and standalone owners, process death, short-lock races,
checkout recreation during title lookup, a 65,435-byte reply, partial failure
and a restore/read/rearchive cycle across restarts.
Root evidence and the separate write policy need maintainer review.
