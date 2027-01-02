# Workspace Session List Page Ceiling & Sidebar Cursor Pagination

**Language:** English | [中文](./workspace-session-list-pagination.zh-CN.md)

## Status

Implemented

## Problem

In high-volume Daemon workspaces (for example a repository with thousands of persisted sessions and frequent sub-session fan-out), expanding a workspace in the Web Shell sidebar cannot reveal all active sessions the user cares about:

1. **Daemon single-page ceiling (`MAX_SESSION_PAGE_SIZE = 100`)**: `GET /workspace/:id/sessions` and `GET /workspaces/:workspace/sessions` clamp `size` to `100` in `packages/cli/src/serve/server/session-list.ts`, even though Web Shell already requests `SESSION_LIST_PAGE_SIZE = 1000`.
2. **Sub-session crowding inside page 1**: Sub-sessions (`parentSessionId != null`) occupy slots in the same 100-item page. A burst of 50+ sub-sessions leaves fewer than 50 top-level root sessions in page 1, cutting off sessions from just 1–2 days earlier.
3. **No server-side cursor pagination in workspace sidebars**: Both secondary workspaces (`WorkspaceSection.tsx`) and the primary workspace (`WebShellSidebar.tsx`) fetch only page 1 via `useSessionCatalogQuery` / `useWebShellSessions`. Clicking "Show N more" only expands the client-side preview window (`SIDEBAR_SESSION_PREVIEW_LIMIT = 5`, `SIDEBAR_SESSION_EXPAND_STEP = 10`) within page 1 and disappears once page 1 is fully shown, even while `nextCursor` is non-empty.

## Goals

- Increase the first-page coverage of single-workspace session list endpoints (`GET /workspace/:id/sessions` and `GET /workspaces/:workspace/sessions`) so heavy workspaces and Session Overview immediately see significantly more sessions without breaking the `POST /sessions/catalog` multi-workspace batch contract (`MAX_MEMBER_BYTES = 512 KiB`, `1–100`).
- Enable true cursor-based server pagination ("Load more") in both secondary and primary workspace sidebar lists once the locally loaded preview window is fully expanded, covering both flat lists and grouped views.
- Prevent bursts of sub-sessions from making a "Load more" click appear to do nothing by bounding automatic cursor advance across pure-sub-session pages.
- Preserve mutations (rename, archive, delete, pin, group changes) and live-state freshness on sessions loaded from page 2+ without duplicating rows or breaking existing sidebar preview tests.

## Non-Goals

- Changing `POST /sessions/catalog` per-member `size` cap (`1–100`, bounded by `MAX_MEMBER_BYTES = 512 KiB`) or `GET /standalone/sessions` (`1–100`).
- Changing `SIDEBAR_SESSION_PREVIEW_LIMIT` (`5`) or `SIDEBAR_SESSION_EXPAND_STEP` (`10`), which are pinned by existing E2E and unit tests.
- Altering server-side cursor encoding or decoupling sub-session counts from `sessions.length <= size` wire invariants.

## Design

### 1. Raise Single-Workspace Page Ceiling (`100` → `500`)

- Export `MAX_SESSION_PAGE_SIZE = 500` in `packages/cli/src/serve/server/session-list.ts`.
- The workspace listing functions in `packages/cli/src/serve/server/session-list.ts` (including the live-only fallback) clamp the resolved page size to `1..500`; `parseSessionPageSizeQuery` only parses the HTTP query value and passes it through (for example `size=1000` returns `1000`) for those functions to clamp.
- `SESSION_LIST_PAGE_SIZE = 1000` in Web Shell continues to work against both older daemons (which clamp to `100`) and updated daemons (which clamp to `500`), benefiting both the sidebar and `SessionOverviewPanel` with zero protocol changes.
- `POST /sessions/catalog` keeps its explicit `1–100` schema limit so batch responses remain comfortably below `MAX_MEMBER_BYTES = 512 KiB`.

### 2. Shared Sidebar Cursor Pagination Hook (`useWorkspaceSessionPages`)

Add `packages/web-shell/client/components/sidebar/use-workspace-session-pages.ts` consumed by both `WorkspaceSection.tsx` (secondary workspaces) and `WebShellSidebar.tsx` (primary workspace):

- **Zero overhead when page 1 suffices**: Until the user triggers `loadMore()`, the hook returns `firstPageSessions` directly and `hasMore = Boolean(firstPageNextCursor)`.
- **Merged deduplicated stream**: Once extra pages are loaded, `sessions` merges `firstPageSessions` first (preserving fresh polls, live-state updates, and optimistic patches), then appends non-duplicate sessions from `extraPages`.
- **Bounded sub-session auto-advance**: On `loadMore()`, the hook requests the next page via `listWorkspaceSessionsPage` (using `qualified` or `legacy` route matching page 1) with `{ ...pageOptions, cursor }`. If a page consists exclusively of sub-sessions whose parents are already known (0 new top-level rows) and `nextCursor` advances (with a seen-cursor cycle guard), it automatically continues up to `MAX_AUTO_ADVANCE_PAGES = 5` pages in a single click so sub-session walls never stall the user.
- **Immediate reveal on load**: After `loadMore()` appends new rows, the caller advances the direct list's `visibleSessionCount` past the prior visible/root count by the number of newly added top-level rows, so every newly fetched session appears in the same click regardless of page size (including a 12-row tail page on older 100-session daemons). In grouped view, sections that gained new top-level rows expand to reveal them, while unaffected sections keep their existing preview expansion.
- **Error recovery & partial progress**: If a fetch fails (including mid-way through multi-page auto-advance), any pages already received stay appended and the failing cursor is retained so clicking "Load more" retries cleanly from that cursor.
- **Lifecycle & mutation consistency**:
  - Changing scope (`workspaceCwd`, `sortBy`, `sourceType`, `organizationEnabled`, `client`) or collapsing the workspace bumps the generation counter, cancels/ignores in-flight fetches, and clears `extraPages`; the render on the scope-change frame already hides previous-scope extras while the reset effect settles.
  - When `reloadToken` (`workspaceSessionsReloadToken`) advances after a rename, archive, delete, pin, or group edit while extra pages are loaded, the hook waits for page 1 to settle (`!firstPageLoading`) and re-walks the loaded extra page count from the updated `firstPageNextCursor`, keeping page 2+ rows consistent without snapping back to page 1.
  - While a mutation re-walk is in flight (or a reload is awaiting page 1), `loadMore` is deferred and the footer shows the loading state so concurrent clicks cannot corrupt the cursor chain. A failed re-walk drops stale extra pages and surfaces `loadMoreError`, so retry starts from the fresh page-1 cursor.

### 3. Sidebar UI & Localization

- **Flat mode**: While `previewLimited` is true, keep the existing `"Show N more"` local expansion button. Once all loaded root rows are visible and `hasMore` is true (and not searching), render `"Load more"` (`sidebar.loadMoreSessions`, disabled as `"Loading more…"` while loading).
- **Grouped mode**: Render the workspace-level `"Load more"` button at the bottom of the workspace list while `hasMore` is true (and not searching) so grouped views can also pull older pages; sections that gained newly loaded top-level rows expand to reveal them.
- **Error notice**: When `loadMoreError` is present, display an inline status notice (`sidebar.loadMoreFailed`) right above the retryable `"Load more"` button.
- **i18n isolation**: Place the 3 new message keys (`sidebar.loadMoreSessions`, `sidebar.loadingMoreSessions`, `sidebar.loadMoreFailed`) in `workspace-pagination-messages.ts` with a `.transcript-stub.ts` alias in `vite.lib.config.ts` across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`). The stub replaces the new copy with empty tables in the document export build, keeping the renderer under its byte ceiling.

## Acceptance Criteria

1. The workspace listing functions return up to `500` sessions per page (clamping `> 500` to `500`) for both default and `view=organized` requests, with accurate `nextCursor` continuation; `parseSessionPageSizeQuery` parses HTTP values without clamping them itself.
2. Expanding a secondary (`WorkspaceSection`) or primary (`WebShellSidebar`) workspace past all roots in page 1 displays `"Load more"` when `nextCursor` is present, loads page 2 on click, immediately reveals all newly fetched top-level sessions in that click in both direct and grouped lists (groups that gained rows expand to reveal them), and hides the button once `nextCursor` is exhausted.
3. Pages containing only sub-sessions of already-loaded parents automatically advance (bounded by 5 pages per click) with cycle protection against non-advancing cursors.
4. Network errors preserve partial progress, display the error notice, and retry cleanly on the next click.
5. Mutations (`reloadToken`) refresh loaded extra pages in place once page 1 settles, and a failed re-walk reports an error while dropping stale extras; scope changes and workspace collapse reset extra pages in the scope-change frame and ignore stale responses.
6. All 5 locale catalogs provide non-empty translations, and the transcript stub keeps the new copy out of the document export build (the measured renderer stays under its byte ceiling).
