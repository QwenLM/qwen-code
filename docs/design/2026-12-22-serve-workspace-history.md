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

## Verification and decisions

Use an earlier CLI to record three sessions. Persist the secondary, archive
one session, remove the checkout and restart. Verify active and archived
lists, ordering, pins, search, pagination, turns, archived denial, unchanged
storage and denied execution. Cover revoked trust, root mismatch, symlinks,
collisions and transitions. Verify the old client and earlier CLI still work.
Exercise all five GETs by ID and cwd before and after a restart, including
uppercase IDs, custom root changes, fallback, link rejection and read races.
Root evidence and the separate write policy need maintainer review.
