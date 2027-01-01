# Retarget from the session overview

[English](stack-retarget-popup.md) | [简体中文](stack-retarget-popup.zh-CN.md)

## Gap and scope

The [session bar](stack-retarget.md) requires opening the dependent session. R3 adds an explicit action to grouped and flat `OverviewStackBadge` popovers on desktop and mobile. It neither edits GitHub directly nor tracks completion or changes the session bar.

## Decision

`App` supplies the existing `/send` runner only for a writable, connected workspace session with send capability. The overview shares pending and accepted decisions across badges. The row is not the caller. Require a same-workspace member other than the caller, a unique delivery-PR owner in that workspace, and a direct `pendingRetarget` match against the catalog whose upstream branch resolves unambiguously unless the downstream PR itself declares the selected merged PR as its dependency. Hide retarget when branch-name reuse or duplicate delivery bindings leave ownership uncertain. Show the target PR and branch change before sending the existing stack follow-up prompt with remote verification constraints. A changed decision invalidates confirmation.

## Acceptance and limits

Component tests cover refused, duplicate, stale, self and foreign sends. Chromium checks cancellation, one targeted request without navigation, and narrow/dark layout. Failures allow retry. Acceptance is not completion; deduplication is local to the mounted overview, not durable across reloads. No open questions.
