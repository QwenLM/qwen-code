# Retarget request feedback (R4)

[English](stack-retarget-progress.md) | [简体中文](stack-retarget-progress.zh-CN.md)

## Problem and scope

The dependent session bar loses admission identity and may reset when a rebase changes the head. The bar tracks progress and verifies the base. Its host supplies the connection's client ID for event matching and the same capability and workspace inputs used by the shell's other PR refresh actions. No overview, hook/daemon changes or automatic Git actions.

## Evidence and decisions

Keep the requested repository, PR and branches independent of the panel and head SHA. Track direct admission by `promptId`; pending and mid-turn queue rows use their server prompt or mid-turn message ID. Duplicate matching rows stay unbound until one candidate remains. Observe pending-prompt start/removal, mid-turn injection events and the queue's confirmed-removal callback: only a matching standalone start shows execution, an injected message stays unconfirmed without a fabricated standalone terminal, and a confirmed removal restores manual retry while the same action remains valid. A session-wide wait is labelled as such, not attributed to the request. Ignore unrelated settlements and stale asynchronous results. A confirming refresh preserves an active request and never erases a failed or cancelled settlement; a failed turn stays retryable. Sent decisions travel through the parent receipt set so a remount keeps the receipt without offering dispatch again; explicit Close, Retry and confirmed removals clear it. A failed or cancelled request allows explicit retry only while the same action remains valid. Admission without an ID and ordinary completion leave the base unconfirmed. Terminal states always offer dismissal; focus moves to the primary action when its predecessor is replaced. Never retry automatically.

Once bound, the message ID must match for both standalone starts and mid-turn injections. Before binding, a text match is usable only when the queue is unambiguous and the event carries no conflicting client ID.

Reuse the scoped PR refresh action with the same connection/workspace capability fallback as the other shell refresh call sites. Confirm only a matching repository, PR number and exact destination base. The bar never treats disappearance or turn completion as proof and does not verify the diff or CI. A new check invalidates the previous result immediately, even if the turn finishes during the refresh. Missing capability, stale data or refresh errors leave the base unconfirmed. After an unsuccessful check, restore keyboard focus to Check base unless the user has moved it elsewhere. Receipts are local UI state and are not persisted as jobs.

## Validation

Check isolation, head changes, pending and mid-turn queues, duplicate suppression, stale responses, failure and retry in unit tests. Exercise keyboard, cancellation, one dispatch, settlement and remote verification in Chromium at 1280 and 375 px, plus an isolated real daemon with a stubbed external model and GitHub CLI. No open protocol decisions for R4.
