# Bounded sub-session follow-ups (B4)

[English](ws-followup-b4.md) | [简体中文](ws-followup-b4.zh-CN.md)

## Problem and scope

`SubSessionsOverview.tsx` starts every eligible send together and waits for the slowest before showing results. Limit changes to batch dispatch, the results panel, its messages and tests. Parent scope and entry (B1), row presentation (B2), dialog ownership, issue acknowledgement, session cancellation and managed-host capabilities stay unchanged.

## Proposed behavior

Snapshot eligible requests at confirmation. Up to 4 workers share a cursor; each settlement frees one slot. Publish ordered per-target states and live counts. Stop marks only queued work unsent; in-flight sends still settle. Focus moves to the results panel when stopping or when the stop control disappears during automatic refill. Connection status or capability refreshes do not abort a confirmed batch, and view filters (search, status or hidden workspaces) do not either; only caller, client or locked workspace scope changes invalidate it. Invalidate the queue on unmount or scope change so late replies cannot update another view.

Keep unambiguous pre-dispatch rejections selected for manual retry through the existing confirmation flow, including a failed linked-daemon capability check or a local daemon-unavailable guard. Clear successes, unsent and uncertain outcomes from the batch selection. HTTP 409 refusals can follow dispatch, so treat them, 5xx (except HTTP 501, returned before dispatch when no launcher exists), timeouts and transport failures as uncertain: show uncertainty and never replay automatically. Compare returned session IDs with the daemon's caller-UUID normalization. No persistent queue or server changes.

Once the queue is empty, users can dismiss the results panel while requests are still in flight. Replies still update selection and refresh the catalog without reopening the panel. The completion announcement gives the success count and details only for targets that need attention.

Retrying a filtered subset preserves other selected failures. Unchecking a row ends its retry selection. Unchecking the header clears all selections, with the number of hidden selections shown before clearing.

## Verification and open question

Hold more than 4 sends, settle out of order, stop, then confirm again: only explicit failures should be selected for retry. Check teardown, touch and desktop controls, existing stop behavior and managed-host isolation. Confirm the parent reset key with B1 before integration.
