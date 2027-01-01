# Read-only history after worktree reclamation (S2)

[English](retained-history.md) | [简体中文](retained-history.zh-CN.md)

## Problem and scope

A reclaimed checkout cannot supply a live session. SessionPreview is a temporary inert cache, not a navigable archive. S1 owns selection and restore; S3 owns sending. S2 supplies RetainedHistory in packages/web-shell/client/components, not a second open path.

## Design

Key the reader by workspace and session. Use only workspaceByCwd and getSessionTranscriptPage, starting backward. Reject mismatched, partial, failed or non-progressing pages. Preserve accepted history on failure. Replay all loaded normalized events together in chronological order and preserve existing block ids and parent references, so split turns, tool call/result pairs, lifecycle updates and existing message identity stay correct. Bound the in-memory window with transcript block, event-count and event/block byte caps and stop offering older pages at capacity. Treat invalid cursors, oversized non-retryable pages, validation failures and partial frames as terminal instead of retrying the same cursor forever, while keeping transient snapshot-unavailable and retryable failures retryable. Skip malformed individual events so one bad record cannot crash the reader. Reuse the read-only message list with no live actions and inherit the host customization context, workspace and source session. Keep pages local: unmount on restore rather than injecting events into live replay. Late SDK responses cannot modify the replacement.

## Acceptance and integration

Test paging, retry, same-ID workspace changes, session switches and unmount during load. Check isolated daemon reads without restoring a checkout or attaching a session. In App.tsx, use S1’s validated retainedWorktree target to replace both the cached preview and live list inside transcriptContent, even when restore is unavailable. Defer the initial GET by one microtask so StrictMode effect replay does not issue a second request. Keep the reader mounted while restoring. When S1 releases the target, return to normal replay without copying any rows. Verify one initial request and one copy after restore in the assembled shell.
