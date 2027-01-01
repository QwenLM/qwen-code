# Retarget from the session overview

[English](stack-retarget-popup.md) | [简体中文](stack-retarget-popup.zh-CN.md)

## Gap and scope

The [session bar](stack-retarget.md) requires opening the dependent session. R3 adds an explicit action to grouped and flat `OverviewStackBadge` popovers on desktop and mobile. It neither edits GitHub directly nor tracks completion or changes the session bar.

## Decision

`App` supplies the existing `/send` runner only for a writable, connected workspace session with send capability. The overview shares pending and accepted decisions across badges, and keeps an open popover across catalog refresh. The row is not the caller. Require a same-workspace member other than the caller, a unique delivery-PR owner in that workspace, and a direct `pendingRetarget` match against the catalog whose upstream branch resolves unambiguously unless the downstream PR itself declares the selected merged PR as its dependency. These guards live in `pendingRetarget` so the sidebar, shortcut and overview surfaces share them. Hide retarget when branch-name reuse or duplicate delivery bindings leave ownership uncertain. Show the target PR and branch change before sending the shared retarget instruction and stack follow-up prompt. When a decision changes, the confirmation expires and focus returns to the updated trigger for that target. If that action disappears, focus returns to the open popover. Closing the popover returns focus to its badge.

The desktop title cell keeps its identity across refreshes. As long as the same badge and decision remain, the confirmation and its keyboard focus survive catalog updates, including new stack members and receipts for other targets. Receipts and in-flight identity use the retarget decision rather than volatile PR activity SHAs, so an activity-only refresh preserves the sent receipt and blocks duplicate sends. Before sending a queued request, check the current caller, workspace, send capability, target decision and queued payload head SHAs; if the catalog changed, recompute the decision for that target. Discard requests whose target is no longer eligible or whose decision changed without showing a failed send. A real send rejection shows its error detail and allows retry. Malformed catalog rows are ignored by the shared guards. Closing the overview cancels requests still waiting to be sent.

## Acceptance and limits

Component tests cover refused, duplicate, stale, self and foreign sends, shared guards, fan-out queueing, activity-only refresh retention, queued revalidation, malformed catalog rows and workspace eligibility. Chromium checks cancellation, one targeted request without navigation, focus restoration after send, and narrow/dark layout. Real failures show their rejection detail and allow retry; pre-send discards leave no failure alert. Ownership and branch-uniqueness checks evaluate the loaded active overview catalog page; archived or unloaded pages are not included in that determination. Acceptance is not completion; deduplication is local to the mounted overview, not durable across reloads. No open questions.
