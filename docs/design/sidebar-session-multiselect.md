# Sidebar session selection

[English](sidebar-session-multiselect.md) | [简体中文](sidebar-session-multiselect.zh-CN.md)

## Problem and scope

The sidebar only offers individual session actions. Add a selection mode with
circular checkboxes, a selected count, an exit button, per-workspace Select all /
Deselect all toggles, and a fixed bottom bar with Pin, Archive, and Delete.
Preserve existing grouping and theme.
This change covers active workspace sessions; standalone and archived sessions
keep their existing actions. On the daemon side, add an optional `requireIdle`
guard to session deletion (`session_delete_idle_guard`) matching archive's idle
guard so bulk delete never force-closes a session that started running after
selection.

## Design

Keep selection in WebShellSidebar, keyed by workspace and session ID so duplicate
rows share selection without mixing workspaces. In selection mode, eligible rows
toggle selection instead of opening sessions. Hide their individual actions.
The header exits selection; Escape clears selection unless a confirmation dialog
is open (in which case Escape closes the dialog first). Changing workspace or
collapsing the sidebar clears selection to avoid acting on a previous context.

Each expanded trusted workspace shows a **Select all / Deselect all** toggle in
its header during selection mode, replacing regular hover header actions. The
toggle operates strictly on currently visible non-pinned rows under that
workspace — collapsed workspaces, collapsed groups, rows hidden behind
"Show N more", and pinned sessions (both those lifted into the top Pinned
section and pinned members rendered inside named groups) are never silently
selected. Deselect all clears every selected non-pinned visible row in that
workspace — including a previously selected row that later became ineligible —
while preserving selections in other workspaces or pinned sessions.

Bottom-bar actions enable whenever **at least one** selected session is eligible
for that action (Scheme A). Ineligible items (such as the current session for
Archive, running sessions, or unconfirmed `unknown`/`unsupported` live-work
grades for Delete) are skipped and remain selected after execution so users can
see what was not acted on; selection exits automatically only when no remaining
items stay selected.

- **Pin**: pins unpinned eligible sessions through the existing organization
  API and optimistic update path; already-pinned items are already satisfied.
- **Archive**: runs without confirmation through the owning workspace client
  with `requireIdle: true`, gated on `session_archive_idle_guard`, preserving
  current/running-session restrictions.
- **Delete**: gated on `session_delete_idle_guard` and `sessionActionItems`
  delete permission. Requires a confirmation dialog built from a frozen snapshot
  of eligible idle sessions, explicitly disclosing deletion count, whether the
  current conversation will be closed, and how many running/ineligible sessions
  will be skipped. Execution re-checks idle eligibility, groups by workspace,
  chunks into batches of at most 100 (`SESSION_ARCHIVE_BATCH_SIZE`), calls
  `deleteSessionsData(batch, { requireIdle: true })`, invalidates generated UI
  ownership, and forwards `attachedSessionId` when deleting the current session.
  Failed items remain selected for retry.

## Files and validation

Update daemon session-delete routes, `deleteDaemonSessions`, capabilities,
capability parity, SDK `DaemonClient.deleteSessionsData`, `WorkspaceSection`,
`SessionGroupSection`, `WebShellSidebar`, CSS Modules, translations, and
collocated unit + E2E tests. Validate selection, cancellation, per-workspace
visible-only select/deselect all, scheme-A skipping, duplicate identities,
pinning, immediate archiving, confirmed idle-guarded bulk deletion, and existing
current-session deletion behavior. Run build, typecheck, lint, and focused tests.

## Acceptance and open questions

Selection never navigates; the count matches unique selected sessions; no action
is enabled with an empty selection. Existing permission and workspace boundaries
remain enforced. No open design questions.

Bulk pin runs sequentially through the existing single-session organization API,
including optimistic updates and rollback. Bulk archive requires the
`session_archive_idle_guard` capability; bulk delete requires the
`session_delete_idle_guard` capability (`POST /sessions/delete`,
`POST /workspaces/:workspace/sessions/delete`, and `_qwen/sessions/delete`
validate boolean `requireIdle` and refuse live active/unknown/unsupported/closing
sessions without deleting transcripts, attachments, or worktrees; active Live
Voice sessions still refuse the whole batch with `409 live_session_active`, ids
already in an archive transition at admission refuse the whole batch without
deleting any session (`409 session_archiving` + `Retry-After: 5` on REST, or a
JSON-RPC error carrying `data.errorKind: "session_archiving"` on
`_qwen/sessions/delete`), and an archive that starts mid-batch after admission is
reported per-id in the `200` response's `errors` array so clients retry only
failed ids). Each workspace retains
ownership via the primary client's legacy route for the primary workspace and
workspace-qualified routes for other trusted workspaces. Older daemons without
the corresponding idle-guard capability keep the bulk archive / bulk delete
buttons disabled.

![Sidebar selection with Pin and Archive](sidebar-session-multiselect.png)
