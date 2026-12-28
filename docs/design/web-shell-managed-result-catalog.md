# Managed Session Result Catalog

[English](web-shell-managed-result-catalog.md) | [简体中文](web-shell-managed-result-catalog.zh-CN.md)

## Gap and Scope

The Managed Outputs tab lists stored artifacts through `listArtifacts` and only enters the item-scoped `getResult` viewer after an explicit item open. There is no session-level directory of loaded tool-result metadata, so discovering a result requires either the chat card or a content-list API call.

This change adds a read-only, metadata-only session result catalog contribution to `ManagedRightPanel`. It projects entries exclusively from `PublicToolResult` metadata already present on loaded session messages. It adds no protocol fields, server changes, dependencies, or content-read APIs during listing. Comparison, pinning, renaming, exact jumping, and SQL drafts remain out of scope.

## Contract and Decisions

- **Source of truth**: `projectManagedToolResultCatalog(messages, sessionId)` walks `tool_group` messages, including nested `subTools`, and keeps results whose `session_id` matches the active session. Duplicate `item_id` projections keep the highest `projection_revision`; stable input order is preserved.
- **Metadata-only rows**: each entry exposes `item_id`, `turn_id`, tool label, execution/capture/delivery badges, optional `reason_code`, and whether a `stdout` artifact is present. Approved preview text and artifact bytes are never rendered in the list.
- **Zero list-phase reads**: rendering the catalog calls no `getResult`, `listArtifacts`, `getArtifact`, `readRange`, or `downloadArtifact`; restored inactive tab bodies stay unmounted until first selected. The existing approval, preview byte-validation, permission, revocation, and capability-off semantics are unchanged.
- **Detail reuse**: clicking an entry opens the existing `tool_results:<itemId>` tab backed by `ManagedToolResultContent`, which keeps the current forbidden/unavailable display and reads bytes only on the detail path. Managed sessions route activation through the host open-result path when available; programmatic opens focus the newly active tab and scroll it into the tab strip.
- **Lifecycle**: the catalog contribution exists only while a tool-results reader and loaded messages are present. It receives the panel `active` flag and skips projection/row rendering while hidden; the empty copy is suppressed while the transcript is loading and shown once ready or failed. Session switches remount the panel and filter by session id; message refreshes re-derive entries and drop stale ones. Revoking the capability removes the contribution and its open tab.
- **Presentation**: the catalog reuses `ManagedToolResultBadges` and `shelfMessages` title/empty copy. Entries are native buttons with keyboard focus rings, coarse-pointer minimum height, and existing semantic tokens.

## Validation and Acceptance

Unit coverage in `managed-tool-result-catalog.test.ts` covers session filtering, recursion into nested tools, newest-revision deduplication, and empty inputs. `ManagedRightPanel.catalog.test.tsx` covers metadata rendering with zero content-reader calls, add-menu discoverability, click-to-itemId viewer wiring, denied/unavailable metadata-only lists with no byte reads, session-switch and refresh cleanup, capability revocation, inactive projection skipping, transcript-loading empty suppression, missing-stdout and untitled-tool branches, tab focus/scroll, host open-result routing, and deferred restored detail tabs. `ManagedSessionsPage.right-panel.test.tsx` covers opening the catalog from an adapted transcript and routing to the Outputs detail tab. Existing Managed right-panel, tool-result panel, approved data-preview, and i18n test suites remain green.
