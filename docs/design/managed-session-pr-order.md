# Managed session PR response ordering

[English](./managed-session-pr-order.md) | [简体中文](./managed-session-pr-order.zh-CN.md)

## Problem and boundary

A manual PR refresh or a general session summary GET (including event-driven automatic refreshes) can return an old snapshot after a PR bind, unbind or refresh completes. A dialog token alone cannot guard the data: closing the dialog or opening another session must not discard a successful write, and a stale detail summary must not diverge from the sidebar by rolling back `prs`. The Managed bind dialog also needs to distinguish equal PR numbers in different repositories. Show the workspace and session, and render checks, review, unresolved threads and observation metadata from each binding, never from a number-only lookup. Missing results are unknown, not approval. Key the form by storage, client, workspace and session to clear input on a target change but preserve it during updates. Verify this with keyboard input on wide and narrow screens. No PR creation, polling, new permissions or Daemon UI changes. It does not change the server, workspace PR browser, menu, credentials or network policy.

## Decisions

- Within one provider and client, track the latest PR request for each session. Changing the selected workspace does not cancel other sessions. Replacing the provider/client, changing interactivity or unmounting invalidates outstanding requests, including on return to the original identity.
- A write supersedes earlier reads and writes for that session. While it is pending, a manual refresh reports that the binding is changing instead of racing it. Otherwise the latest refresh wins. Do not retry or refresh automatically.
- Only a current response for the requested session can update its row, open detail, matching dialog and list revision. A separate dialog owner controls busy state, errors and dismissal. Closing the dialog is not cancellation of a submitted write.
- In the open session detail hook, pair each confirmed PR writeback with a monotonic generation scoped to the active provider, client and session. Any general summary GET started before that confirmation retains the latest `prs` (including empty/cleared lists) while still applying fresher non-PR fields; a later authoritative summary GET updates `prs` normally. Changing provider, client or session, or unmounting, clears the confirmation and invalidates stale writeback callbacks so old PR state never leaks or freezes.
- Keep existing bindings on refresh failure. Show a shell-scoped, localized notice naming the session. Distinguish explicit unsupported and missing-credential codes from other failures without exposing backend text. Do not infer permissions from workspace IDs or unchanged successful responses. A full PR URL can still be bound offline.

## Acceptance and limits

Delayed PR responses or earlier session summary GETs (manual or event-driven) cannot revive removed PRs, erase newer bindings, revert PR states, trigger stale list reloads or report stale errors, while fresher non-PR summary fields and later authoritative summaries still apply. Different sessions can update concurrently and a later manual refresh can still succeed. Check these cases with deferred provider responses and exercise the actual Managed Host menu, dialog and event stream in an isolated browser. This orders UI responses, not server commits; a successful snapshot alone cannot indicate whether every remote lookup succeeded.
