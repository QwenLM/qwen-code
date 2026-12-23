# Web Shell Parent–Child Session Deletion Optimization

> Languages: English | [简体中文](./web-shell-parent-session-delete.zh-CN.md)

## Motivation

The Web Shell left sidebar organizes `create_sub_session` child sessions under their parent session in a collapsible tree, and cross-workspace move (`sessionMoveIds`) already keeps parent–child subtrees together. Session deletion had not yet caught up:

1. Deleting a parent session ignored its descendants on both the client and daemon, promoting collapsed sub-sessions into top-level rows, omitting child managed-worktree hints, and allowing deletion of an idle parent while children were still running without warning.
2. When a user intentionally deleted only the parent session, orphan child views kept rendering a clickable "Back to parent session" link in the chat header and details tooltip that failed with `404 session_not_found`.
3. In sidebar multi-select mode, `SelectableSessionRow` dropped tree indentation and the expand/collapse toggle, so collapsed sub-sessions could neither be inspected nor selected individually.

## Goals & Non-Goals

### Goals

- Keep parent-only deletion as the safe default: the "Also delete N sub-sessions" option is **unchecked by default** every time a single-delete or bulk-delete confirmation dialog opens.
- Show zero additional UI when the target session(s) have no descendants.
- Discover same-workspace descendants across active, archived, off-page, and live sessions on the daemon when `includeChildren: true` is opted into.
- Enforce safety guardrails on auto-expanded descendants: always require idle (`requireIdle: true`), skip active Live Voice or archive-transitioning children into `errors` instead of aborting the parent delete, and never cross workspace or remote daemon boundaries silently.
- Dynamically reflect child managed-worktree hints, active-child warnings / skipped-child notices, and current-open-child notices in the confirmation dialog.
- Immediately clear stale "Back to parent session" navigation links on orphan children once the parent is deleted or returns `404 session_not_found`.
- Preserve tree indentation and expand/collapse toggles in sidebar multi-select mode without nesting interactive `<button>` elements.

### Non-Goals

- Changing session archive/unarchive semantics or global `UsageDashboardTab` / `TokenUsagePanel` (tracked separately).
- Cascading deletion across different workspaces or linked remote daemons.

## Design

### 1. Daemon Protocol & Subtree Expansion (`session_delete_include_children`)

- **Capability**: Advertise `session_delete_include_children` in `SERVE_CAPABILITY_REGISTRY`, `capability-parity.ts`, and `chat-capabilities.ts`.
- **Wire contract**: `POST /sessions/delete`, `POST /workspaces/:workspace/sessions/delete`, and `_qwen/sessions/delete` accept optional boolean `includeChildren` (default `false`; non-boolean values return `400 invalid_request` / JSON-RPC invalid params).
- **Subtree discovery**: `session-archive.ts` extracts a shared `collectDescendantSessionIds` helper reused by both `sessionMoveIds` (`includeArchived: false`, fail-closed on unreadable active files) and `deleteDaemonSessions` (`includeArchived: true`, scanning both `active` and `archived` directories plus `bridge.listWorkspaceSessions(service.getProjectRoot())`). Only regular files in `chats` / `archive` directories resolved inside the owning project are scanned. Missing directories are empty. Other directory errors or escapes block moves and disable automatic expansion with a warning for deletes: removing an id can affect both directories. Delete scans use up to eight readers with independent buffers and a single archive metadata snapshot. An unreadable catalog head falls back to `readCreationMetadataIfReadable` for `parentSessionId`; unattributable transcripts are logged and skipped. After admission, per-session failures do not roll back completed deletions.
- **Auto-expanded descendant guardrails**:
  - Explicit `sessionIds` preserve existing `requireIdle`, archive-transition, and Live Voice whole-batch checks.
  - Descendants added via `includeChildren: true` always close with `requireIdle: true`, skip active Live Voice sessions into per-session `errors`, and acquire per-session archive coordinator locks when the outer caller only locked explicit seeds (`coordinatorLockHeld: true`).
  - Owned worktree cleanup runs under the same per-session worktree ownership lock as explicit deletes.

### 2. Orphan Parent Link Cleanup

- `SessionCatalogStore` tracks bounded deleted session keys (`markSessionCatalogDeleted` / `isSessionCatalogDeleted`), filters deleted candidates out of both `peekSessionSummary` and `peekWorkspaceSessions`, and bumps `catalogRevision` so passive subscribers (`useHeaderParentSession`, `useParentSessionDetails`) update immediately.
- `resolveParentSessionInfo` returns `undefined` when no live/cached non-deleted summary exists and `isSessionCatalogDeleted` is true, removing the dead parent button from both the chat header and the sidebar details tooltip.
- If a user clicks a stale parent link after a full page reload and loading fails with `404` + `code: 'session_not_found'` (specifically excluding transient `session_closing`), `useHeaderParentSession`, `useParentSessionDetails`, and `handleLoadSession` mark that parent deleted so the dead button disappears immediately.

### 3. Sidebar Delete Confirmation & Multi-Select Tree

- `session-delete-descendants.ts` computes known same-workspace descendants synchronously from loaded active/archived/secondary sessions and optionally probes off-page/archived descendants via active/archived `listWorkspaceSessionsPage` requests (`pageSize: 100`, strictly filtering `item.parentSessionId === parentId` and aborting on dialog close). Known deletable counts are lower bounds while discovery is pending. Call/depth limits, `nextCursor`/`truncated`/`liveMergeFailed`, or a failed request propagate a `truncated` flag even when zero descendants are discovered so counts render as a lower bound (`N+`) or an explicit incomplete-discovery option while the daemon still expands the full subtree.
- Each new dialog starts unchecked (`false`). If the last eligible child starts work and the option disappears, consent is cleared. Legacy bulk deletion expands only roots still eligible at confirmation.
- `DeleteSessionChildrenSection.tsx` renders inside both single-delete and bulk-delete dialogs only when descendants or worktree hints apply:
  - Unchecked checkbox (`sidebar.deleteConfirmIncludeChildren` / `sidebar.bulkDeleteConfirmIncludeChildren`) when deletable descendants exist, appending `+` to the count when client discovery is truncated; when discovery is truncated with zero known deletable descendants, an incomplete-discovery checkbox (`sidebar.deleteConfirmIncludeChildrenUnknown`) is still rendered so users can opt in to daemon-side subtree deletion.
  - Dynamic `<DeleteHint>` lines for managed worktrees (expanding to include deletable descendants when checked), active/protected children (warning about orphaned background work when unchecked vs noting skipped children when checked), and an open child session when checked.
- Deletion execution captures `connection.sessionId` before the request so deleting a parent with an open child session cleanly detaches via `onSessionsDeleted(removedIds, { attachedSessionId })`, invalidates generated UI ownership for all removed ids, marks all removed ids deleted in the catalog store, and falls back to explicit child batches only on legacy daemons advertising `session_delete_idle_guard`. Each batch is time-limited. A rejected child request is reported separately; confirmed `removed` and `notFound` ids still clear their tabs and cached links.
- `SelectableSessionRow.tsx` accepts `tree?: SessionTreeRenderOptions`, applies logical-property indentation for child rows (`data-session-tree-depth`), and renders `<SessionTreeToggleButton>` as a sibling button outside the `<button role="checkbox">` for parent rows.

## Acceptance Criteria

1. Opening single-delete or bulk-delete on a leaf session renders the exact existing dialog with no extra controls.
2. Opening single-delete or bulk-delete on a parent session with descendants shows the sub-session checkbox **unchecked by default**; confirming without checking deletes only the explicitly selected session(s).
3. Checking the sub-session option deletes the parent and idle same-workspace descendants (including archived and off-page descendants), leaves active/Live Voice descendants intact with a skip notice, and closes the active tab if a deleted child was currently open.
4. Deleting a parent without its children immediately removes the dead "Back to parent session" link from the chat header and details tooltip of its orphan children.
5. In multi-select mode, child sessions keep tree indentation and parent rows retain their expand/collapse toggle without nested buttons.
6. When client-side descendant discovery reaches a page, call, or depth cap, the dialog count renders as a lower bound (`N+`) instead of claiming an exact smaller total.
