# Bounded sub-session follow-ups (B4)

[English](ws-followup-b4.md) | [简体中文](ws-followup-b4.zh-CN.md)

## Problem and scope

`SubSessionsOverview.tsx` starts every eligible send together and waits for the slowest before showing results. Limit changes to batch dispatch, the results panel, its messages and tests. Parent scope and entry (B1), row presentation (B2), dialog ownership, issue acknowledgement, session cancellation and managed-host capabilities stay unchanged.

## Proposed behavior

Snapshot eligible requests at confirmation. Up to 4 workers share a cursor; each settlement frees one slot. Publish ordered per-target states and live counts. Stop marks only queued work unsent; in-flight sends still settle. Confirming a follow-up or stop moves focus to the results panel once it appears, and stopping or automatic queue drain restores focus if the stop control disappears. Connection status or capability refreshes do not abort a confirmed batch, and view filters (search, status or hidden workspaces) do not either; only caller, client, parent scope or locked workspace scope changes invalidate it. Parent-scope selections are kept while its task snapshot is temporarily unavailable during a capability refresh. Invalidate the queue on unmount or scope change so late replies cannot update another view. In-flight stop results and refreshes are also ignored after scope change or unmount; the cancellation request itself is unchanged.

Keep unambiguous pre-dispatch rejections selected for manual retry through the existing confirmation flow, including a failed linked-daemon capability check or a local daemon-unavailable guard. Clear successes, unsent and uncertain outcomes from the batch selection. HTTP 409 refusals can follow dispatch, so treat them, 5xx (except HTTP 501, returned before dispatch when no launcher exists), timeouts and transport failures as uncertain: show uncertainty and never replay automatically. HTTP or transport failures during a linked-daemon capability preflight cannot be distinguished from post-dispatch failures and remain uncertain too. Compare returned session IDs with the daemon's caller-UUID normalization. No persistent queue or server changes.

Once the queue is empty, users can dismiss the results panel while requests are still in flight. Replies still update selection and refresh the catalog without reopening the panel. The completion announcement gives the success count, at most five failure/unknown targets with details plus the remaining count, and the number of stopped unsent targets; it still announces once after dismissal through a persistent status region.

Retrying a filtered subset preserves other selected failures. Unchecking a row ends its retry selection. Unchecking the header clears all selections, with the number of hidden selections shown before clearing; partial views also show selected counts through the checkbox description while its name states the select-all or clear-all action. A filter change during a batch clears manual selections that existed when it changed but keeps selections made afterwards. Retry selections are pruned when their row disappears from the available rows.

## Verification and open question

Hold more than 4 sends, settle out of order, stop, then confirm again: only explicit failures should be selected for retry. Check teardown, touch and desktop controls, existing stop behavior and managed-host isolation. Parent-scope changes invalidate batches together with caller, client and locked workspace changes.
