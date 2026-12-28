# Move a Session Between Workspaces

[English](2026-11-30-move-session-between-workspaces.md) | [简体中文](2026-11-30-move-session-between-workspaces.zh-CN.md)

Status: proposed

## Problem

A daemon can serve several workspaces, and every session belongs to exactly
one of them. A user who started a conversation in the wrong workspace, or
whose work moved to another repository, has no way to carry the conversation
over. The only options are to copy context by hand into a new session or to
keep working from the wrong directory.

## Current state

- Each workspace has its own runtime (bridge and agent child process). A
  session's transcript and sidecars live under that workspace's project
  directory, `~/.qwen/projects/<sanitized-cwd>/chats/`.
- Whether a persisted session belongs to a workspace is decided by the `cwd`
  of the transcript's **first record** (`sessionBelongsToCurrentProject`),
  with two fallbacks: a worktree path under the workspace, and an optional
  runtime status file whose `workDir` hashes to the workspace. A transcript
  file copied into another project directory is therefore not listed or
  loadable there.
- `POST /session/:id/cd` changes a live session's working directory inside
  its own runtime. For a non-primary workspace it is limited to that
  workspace's root, and it never changes ownership or storage.
- `POST /session/:id/worktree-handoff` moves a session between checkouts of
  the same workspace, inside one runtime.
- Archive (`POST /sessions/archive`) is the closest precedent for moving a
  session's files: it closes the live session only when idle
  (`requireAgentClose`, `requireIdle`), takes the daemon writer lease, and
  moves the transcript and every sidecar under the archive write lock.
- The TUI `/cd <dir>` command relocates the current session and moves its
  transcript and sidecars to the new directory's project directory
  (`Config.relocateWorkingDirectory`). It does not rewrite the first record;
  the moved session stays resumable there because the interactive UI enables
  the runtime status file, whose `workDir` follows the move. Daemon (ACP)
  sessions never enable that file, so moving only the files would leave the
  session invisible in the new workspace.

## Goals

- A user can move an idle session from workspace A to workspace B. After the
  move the session is listed and resumable only in B, its tools run in B's
  root, and its history, title, goal, PR binding and other sidecars come
  along.
- Web Shell offers "Move to workspace…" in the session action menu and
  supports dragging a sidebar session onto a workspace header.
- The daemon exposes the operation as one route that any client can call.
- The TUI keeps using `/cd`, which already moves the session; no new TUI
  command.

## Non-goals

- Moving a session that is busy: an in-flight turn, a pending permission
  request, running background tasks, side tasks, or attached sub-sessions.
- Moving worktree-bound sessions, managed-engine sessions, virtual subagent
  sessions, archived sessions, channel sessions, sessions with scheduled tasks,
  or sessions of internal or SSH workspaces. Channel bindings and scheduled
  tasks still point to the source workspace.
- Moving a session with saved webpage versions between different runtime
  storage roots. Those snapshots are stored and served under their runtime root.
- Moving a session with uploaded attachments. Each workspace has its own
  attachment store.
- Moving sessions across filesystems. The transcript and sidecar directories
  must support same-filesystem renames between the two workspaces.
- Rewriting history. File paths that earlier turns mention keep pointing at
  A. Checkpoint, rewind and file-history state that refers to A's files is
  not carried over in a usable form.
- Copy (keep the original in A). That is a cross-workspace fork and a
  separate feature.

## Design

### Daemon route

`POST /session/:id/move` with body `{ "cwd"?: string, "targetCwd": string }`.

- `cwd` names the session's workspace, exactly as for
  `POST /session/:id/load`, live or not; omitted, it means the primary
  workspace. A session that is not in that workspace returns `404`.
- `targetCwd` must resolve to a registered, active, trusted, non-internal,
  non-SSH workspace that is not the source. Anything else fails closed with
  the existing error codes (`workspace_mismatch`, `untrusted_workspace`,
  `workspace_runtime_unavailable`) and never falls back to the primary
  workspace.
- An active Live Voice session is refused with `409 live_session_active`,
  as delete and archive refuse it.
- A successful response names the selected `sessionId` and target
  `workspaceCwd`. When multiple sessions move, `movedSessionIds` lists
  every moved ID, including the selected one. The client can reopen the
  previously selected child in B with `POST /session/:id/load`.

Ownership class: the route spans two persisted-workspace scopes. It mutates
the source owner's storage and the target workspace's storage, holds both
runtimes' generation guards, and asserts both are still open before each
filesystem step.

### Steps

1. Resolve source runtime S and match the target path to an exact, trusted
   registry entry for runtime T. Reject virtual subagent, internal, and SSH
   cases with `400 unsupported_action`. The move does not start internal
   runtimes. Reject moves within the same workspace with `400 invalid_target`.
2. Walk the source's active catalog and live sessions by `parentSessionId`
   to find the selected session and all its descendants. Leave ancestors,
   siblings, archived rows and other workspaces alone. Take the archive
   coordinator's exclusive lock on all selected IDs so no load, archive,
   delete or handoff can interleave. Resolve the stored spelling
   of older session IDs. Check session type, scheduled tasks, channel origin,
   saved webpage versions across runtime roots, uploads in the source
   attachment store, cross-filesystem storage and conflicts in the target
   before closing a live session.
3. Close each live member with `{ requireAgentClose: true, requireIdle: true }`.
   A busy member blocks the entire move. Clients of previously closed members
   receive the normal session-closed event even if a later close fails.
4. Hold S's writer leases in stable ID order. Reject changes to the set of
   descendants, recheck scheduled tasks under their store's write lock and
   recheck attachments. Call `SessionService.moveSessionsToProject` once.
   - Under the archive write locks, recheck source eligibility and
     destination conflicts. If the target already has the transcript or a
     subagent directory for the session, return
     `409 session_move_conflict` before publishing. Reserve T's writer slot
     if T uses a separate writer lock directory.
   - Write T's transcript as a temporary file with owner-only permissions.
     Set the first readable record's `cwd` to T's root, copy the remaining bytes, and
     preserve the source's modification time. Verify that the same identity
     scanner used for archive and move can read the rewritten record. Sync the
     file, check the lease and source identity, and publish the file without
     replacing an existing target.
   - Publish and sync all target transcripts before removing any source.
     Keep temporary hard links to the originals until the last unlink.
     On failure, restore removed sources before discarding their target
     copies. A process crash can leave duplicates for manual recovery.
   - Then, best effort with warnings as archive does, move every active
     sidecar the archive path already knows (PR, goal, prompt ledger, title,
     branch, artifact summary, prompt-time) and the subagent transcript
     directory, drop the runtime status file, and drop S's organization
     entry (groups and pins are per workspace, so the session lands
     ungrouped in B).
     File-history backups remain keyed by session id under the global directory.
     Left in the source: background shell outputs,
     truncated tool outputs and checkpoints in the project temp directory,
     and workflow runs. The archive sidecar mover is generalized to take a
     source and destination service, so archive and move share it.
5. Invalidate both runtimes' session lists and emit the session-list change
   events for both workspaces.

The transcript is the identity file: it is written to T before it disappears
from S, so a crash can at worst leave the session visible in both places,
never in neither. A later move refuses that duplicate (`target_exists`).

As with archive, a failure after the transcript has moved (a sidecar or
organization cleanup that loses the writer lease) returns an error for a
move that already happened. The client refreshes both lists either way, so
the session shows where it actually is.

### Workspaces sharing a chat directory

Sibling names such as `星河` and `月海` can map to the same sanitized project
directory. Keep that directory readable without migration. For distinct
workspaces sharing it, only the exact active source filename and its subagent
directory are exempt from target conflicts. Archived copies and additional
case variants still block the move.

Take one archive lock per session. Verify the whole group's ownership,
leases and file identities before publishing. For each member, advance the
archive generation, atomically replace its transcript and clear its old
runtime status. Keep temporary hard links to originals that may need to be
restored. If a replacement or status cleanup fails, restore earlier changes
in reverse order, including the runtime status used by older sessions.
Only after the group succeeds, refresh working directory markers and clear
source organization entries. Other sidecars and subagent transcripts stay
in place. A process crash between replacements can leave a group split
across workspaces.

Workspace transcript reads check the current owner before reusing cached pages,
cursors or snapshots. After a move, only the target can read and resume the
session. Moving it back must preserve the other sessions in both workspaces.

### Recovering from an interrupted move

These steps apply only when there are two distinct transcript files. If the
workspaces share a chat directory, leave the single active transcript in place.

Stop the daemon and every CLI process that can write to either workspace.
Locate the active `<session-id>.jsonl` in each workspace's
`<runtime storage>/projects/<project-id>/chats/` directory. Verify that the
move was interrupted, that neither copy has been used since, and that both
transcripts match apart from the first readable record's `cwd`. Keep both
copies for investigation if any of those checks is inconclusive.

Move only the target transcript to a private backup outside the session
storage directories. The source transcript still owns the workspace sidecars
because the move transfers those only after unlinking the source transcript.
Session deletion can reclaim saved webpages and file history shared by both
copies. It can also remove attachments in that workspace.

After a daemon crash, let the transcript archive locks expire (60 seconds
after their last refresh). The move refuses to reclaim a session writer lock
left by a crashed daemon. With all writers still stopped, check
`<runtime storage>/tmp/session-writer-locks/<session-id>.lock` in both storage
roots, using the session ID spelling from the transcript filename. Move a
lock to the private backup only after verifying that the session ID, host,
and process identity match the terminated daemon that performed the move.
Leave any ambiguous lock in place and keep the copies for investigation.

Restart the daemon and retry the original move. Verify that the target can
load the session and read any saved webpages before discarding the backup.

### Why rewrite the first record

The alternative is to write a runtime status file with `workDir` set to B,
the fallback the TUI relies on. That file also carries a process id, and
liveness checks would read the daemon's id as a running owner of the
session. Rewriting the first record's `cwd` uses the primary ownership rule,
so every reader (session list, load, PR sweep, usage history) agrees without
a new sidecar.

### Web Shell

- The session action menu (sidebar row menu and touch action sheet) gets
  "Move to workspace…", shown only when more than one eligible workspace is
  registered. It opens a picker of the other trusted, active workspaces.
- To skip the picker, drag an eligible sidebar session onto another workspace's
  header. Only valid destinations highlight. Dropping there submits the same
  move as selecting the destination in the picker. Dropping on a session row
  or cancelling leaves the session in place. A refusal opens the picker with
  the error so the user can retry.
- Move and reference permissions are independent. Dropping on the composer
  still inserts a reference, and dragging a workspace header still reorders
  workspaces. Both actions retain their existing availability rules.
- On success the session disappears from A's list and appears in B's. If it
  was the open session, Web Shell switches to B and loads it there through
  the existing open-session path.
- Errors appear inline in the picker; a busy session gets a localized
  "wait until it finishes" message, other refusals show the daemon's reason.
  The action is disabled while the row shows running work.
- All strings go through i18n.

### SDK

`DaemonClient.moveSession(sessionId, { targetCwd, workspaceCwd? })`, where
`workspaceCwd` is sent as `cwd`, returning `{ sessionId, workspaceCwd, movedSessionIds? }`.
The method uses daemon REST even when the
session transport is ACP.

## Delivery

1. Core `moveSessionTo`, daemon route, SDK method, protocol reference and
   this design.
2. Web Shell menu item and picker.

## Risks

- A partially failed move: the ordering above and cleanup of T's files keep
  the session recoverable in S. A crash between the final rename and unlink
  leaves a duplicate, which is visible rather than lost.
- Large transcripts: the first-record rewrite copies the whole file once. The
  move is user-initiated and the copy is streamed, not buffered.
- Prompt context: the session's earlier turns refer to A. Loading in B
  rebuilds the system instruction for B's root. In the E2E run (a session
  whose first turn ran `pwd` in A, moved to B, loaded and prompted again) the
  shell tool ran in B and the model named B as its working directory, so no
  extra notice is added. If a model is seen treating A's context as current,
  the first prompt in B can get the working-directory change notice that `/cd`
  adds (`addWorkingDirectoryChangedContext`).

## Validation

- Unit (core): move success with the first record rewritten, the rest of the
  transcript byte-identical, modification time kept, title sidecar and
  subagent transcripts moved; refusal for archived, worktree-bound,
  duplicate-in-target and unknown sessions with storage unchanged. A negative
  control without the rewrite leaves the target list empty. Quarantining an
  interrupted move's target transcript and retrying preserves saved webpages.
  A delayed TUI resume cannot recreate a transcript removed after a
  successful move or a rollback.
- Route (daemon, two workspaces): a secondary session moves into the primary
  and only the source bridge is asked to close it; a busy live session
  returns `session_busy` with storage untouched; the source itself, an
  unregistered directory and an untrusted target are rejected without
  touching either workspace.
- Web Shell: the menu action calls the route with source and target, both
  lists refresh, an open session is reopened in the target, errors show in
  the picker, and the action is hidden without `session_move_v1`.
- E2E (real daemon, two workspaces): busy refusal, idle move, load in B and
  `pwd` through the shell tool printing B's root, move back, archived
  refusal.

## Acceptance criteria

- After a move the session is listed and loadable in B only, and a tool call
  runs in B's root.
- Title, goal, PR binding and prompt history survive the move.
- Every refusal case leaves both workspaces' storage unchanged.
- Drag a collapsed parent with two children. Both children stay nested in B.
  An open child follows the move. A busy descendant blocks the entire move.
- Web Shell can move a session from the action menu or by dropping it onto
  B's header and follows it into B when it was open. Verify that dropping
  on A or an ineligible workspace sends no move request.

## Open questions

- Should the same-repository case (A and B are checkouts of one repository)
  keep the PR binding? The proposal keeps it, since the binding names the
  repository, not the directory.
