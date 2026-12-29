# Managed Session Result Catalog

[English](web-shell-managed-result-catalog.md) | [简体中文](web-shell-managed-result-catalog.zh-CN.md)

## Gap and Scope

The Managed Outputs tab lists stored artifacts through `listArtifacts` and only enters the item-scoped `getResult` viewer after an explicit item open. There is no session-level directory of loaded tool-result metadata, so discovering a result requires either the chat card or a content-list API call.

This change adds a read-only, metadata-only session result catalog contribution to `ManagedRightPanel`. It projects entries exclusively from `PublicToolResult` metadata already present on loaded session messages. It adds no protocol fields, server changes, dependencies, or content-read APIs during listing. Comparison, pinning, renaming, exact jumping, and SQL drafts remain out of scope.

## Contract and Decisions

- **Source of truth**: `projectManagedToolResultCatalog(messages, sessionId)` walks `tool_group` messages, including nested `subTools`, and keeps results whose `session_id` matches the active session. Duplicate `item_id` projections keep the highest `projection_revision`; stable input order is preserved.
- **Metadata-only rows**: each entry exposes `item_id`, `turn_id`, tool label, execution/capture/delivery badges, optional `reason_code`, and whether a `stdout` artifact is present. Approved preview text and artifact bytes are never rendered in the list.
- **Zero list-phase reads** means rendering the catalog calls no `getResult`, `listArtifacts`, `getArtifact`, `readRange`, or `downloadArtifact`. Restored Outputs lists and details mount their readers on first selection and stay mounted across tab switches. Terminal still registers its release callback in the background so closing its tab releases the original PTY. Approval, preview byte validation, permissions, revocation, and capability gating are unchanged.
- **Detail reuse** keeps the existing `tool_results:<itemId>` viewer, its forbidden and unavailable states, and its content checks. Selecting a catalog entry focuses the detail tab and reveals its close button. Closing the panel restores focus to the external opener. Automatic restoration does not request tab focus.
- **Lifecycle**: the catalog contribution exists only while a tool-results reader and loaded messages are present. It receives the panel `active` flag and skips projection/row rendering while hidden; the empty copy is suppressed while the transcript is loading and shown once ready or failed. Session switches remount the panel and filter by session id; message refreshes re-derive entries and drop stale ones. Revoking the capability removes the contribution and its open tab.
- **Presentation**: the catalog reuses `ManagedToolResultBadges` and `shelfMessages` title/empty copy. Entries are native buttons with keyboard focus rings, coarse-pointer minimum height, and existing semantic tokens.

## Validation and Acceptance

Projection tests cover session filtering, nested tools, newest-revision deduplication, and empty inputs. Panel tests cover metadata labels, denied and unavailable results, loading, refresh, session switches, and capability revocation. Restoring the catalog must issue zero content requests. Selecting a restored output loads it once, and revisiting it reuses the mounted viewer. Page tests check focus on entry and return. The terminal test verifies that explicitly closing a restored background terminal sends one release for its original ID.
