# Sidebar recent sessions

[English](sidebar-recent-sessions.md) | [简体中文](sidebar-recent-sessions.zh-CN.md)

## Purpose

Add a collapsible Recent sessions section after Project and before Archived in the Home sidebar. Project and no-workspace lists remain available.

## Behavior

Merge top-level, unarchived ordinary sessions from trusted, visible workspaces on the current daemon with no-workspace sessions when supported. Exclude channel, Live and child sessions. Show the five newest sessions initially and expand to at most twenty. Exclude pinned sessions, including immediately after pinning. The header has a hover/focus New task action that invokes the same cwd-less creation flow as the top navigation button, expands Recent sessions, and selects the new session here once it receives an ID. Cancellation or failure clears that pending selection. Sort by the selected session ordering: `recencyAt` when the daemon supports `session_recency_sort`, otherwise activity (`updatedAt`, bounded below by `createdAt`). Explicit question-time and update-time orderings remain available. Show source information in the standard session details hover card. Preserve the collapse preference.

In this example from the original design, Project is collapsed and Recent sessions remains expanded.

![Five recent sessions listed between Project and Archived, with a New task button beside the section heading](images/sidebar-recent-sessions.png)

Hover over a different session to check its workspace path without switching chats.

![The details card shows the workspace path for the hovered row while the active session stays highlighted](images/sidebar-recent-sessions-details.png)

## Implementation

Read workspace and standalone catalogs independently of project expansion. Use organized workspace pages with the `all` group when supported so pinned metadata is available. When a multi-workspace daemon advertises `session_catalog_batch`, send up to 64 trusted workspaces per `POST /sessions/catalog` and retry in groups of 20 for older daemons with that limit. Fall back to per-workspace `GET /workspace/:id/sessions` for unsupported batches or individual 413 responses. Require workspace-qualified REST support, respect workspace locks, and use the existing open callbacks on the focused daemon only.

Track distinct eligible session IDs per source as each page arrives. Continue until twenty qualify, the cursor runs out, or a cursor repeats. Keep all fetched rows for title lookup and cross-scope ID checks. At merge time, keep the last eligible row for each workspace and session ID pair, then sort once and take the first twenty.

Poll ten seconds after each completed read while expanded (or sixty seconds as an idle fallback when the list scope excludes standalone rows and healthy `workspace_session_live_state` channels cover all trusted workspaces, refreshing promptly whenever a workspace's `catalogVersion` advances or any live session's running/permission/question/error/activity state changes and dropping back to ten seconds if any workspace's live-state channel becomes unavailable; standalone rows have no live-state channel, so a list whose scope includes them keeps the ten-second cadence even when the standalone catalog is currently empty), refresh on session changes, standalone mutations, and daemon availability recovery, pause periodic polling while `document.hidden` is true or the daemon is unavailable and refresh immediately upon returning to visible/available, and stop scheduling when collapsed or unmounted. Ignore obsolete results after scope changes. Keep successful sources visible when a source fails and offer retry. Reuse the existing sidebar session row renderer, including its status indicators, title layout and details hover card. Show only Pin and Archive as inline actions, without source text. This dedicated Recent layout is independent of the standard-row inline layout, but both actions respect the host action-items policy. Workspace pins use the existing organization action and optimistic state; workspace archives use the existing scoped action. Standalone archives use their dedicated API and refresh both lists. Standalone Pin stays disabled with an explanatory title because the backend has no standalone pin API. Only the clicked list copy is highlighted: Recent sessions and the original project/no-workspace rows track the selected surface separately from the actual current session. If the selected Recent copy stops rendering (for example after pinning or collapsing), fall back to the original current-session row. Refreshes within the same catalog scope retain existing rows to avoid flashing during navigation; scope changes clear stale data. Pause directory reads and ignore pending responses during session restoration: standalone restore holds an exclusive lock and the directory can temporarily omit that session. Resume reads when connected. Standalone visual identity uses its own session-ID scope, independent of its hidden runtime directory. Clicking the current standalone row only transfers selection instead of restoring it again. Pass the known sidebar title into navigation so the header is seeded immediately, and refresh a new standalone title after its first turn. Current or running sessions cannot be archived. Existing project menus remain the place for rename, delete and grouping actions.

While the tab is visible, live-state changes during a read queue one follow-up refresh and let the current read publish. This lets slow reads finish even during frequent updates. Hiding the tab or tearing down the list cancels the current read, including batch, workspace and standalone requests. Ignore late responses even if the tab is visible again. Returning to the tab requests one full refresh, waiting for any pending read to settle and keeping existing rows until fresh results arrive.

## Validation and acceptance

Verify placement after Project, equal row dimensions, hover details, pin/archive routing and disabled guards, sorting, pagination past excluded children, scoped identity, mixed-source navigation, trusted workspace filtering, collapse persistence, preview expansion, partial failure, batched `/sessions/catalog` chunking/fallback, visibility pause/resume, and live-state `catalogVersion` refresh. In the existing localhost:5173 service, verify the section while Project remains collapsed and open both workspace and standalone chats. Activity refresh updates promptly on live-state `catalogVersion` and volatile session-state changes and reconciles on periodic fallback; archived or renamed chats reconcile on refresh.

Hide the tab during pagination and verify that a late response neither requests another page nor changes the rows. Show the tab and verify one refresh. With sparse pages and duplicate IDs, verify that only the incoming page is checked for continuation and that twenty distinct eligible sessions are found when available.
