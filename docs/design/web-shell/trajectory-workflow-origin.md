# Workflow origins across trajectory turns

[English](trajectory-workflow-origin.md) | [简体中文](trajectory-workflow-origin.zh-CN.md)

## Decision

A later turn can contain work counted by an earlier Workflow. The lack of a local request group does not mean the call is missing. For an otherwise unresolved direct child, show the Workflow and its window-relative turn, with the call ID on hover. Do not add a fold ancestor: collapsing the launch request must not hide later activity.

## Boundaries

Require one tool row with that call ID in the loaded window, identified as a top-level `workflow` in a strictly earlier turn. Resolve the tool name as the message view does, including `Workflow` and a `tool_call` wrapper naming `workflow`. A request's `parentToolCallId` must match the full suffix of `workflow-agent-<16 lowercase hex>-<call ID>` and any parsed prompt identity must agree. A tool must name the parent call explicitly and any `parentBlockId` must match. Reject contradictory agent metadata. Recompute on each layout; do not fetch history, change accounting or retry late frames.

The existing rollup can match a shorter suffix when the actual call has left the window. For example, it may count a request for `batch-east` against `east`. That match alone cannot establish a display origin.

## Acceptance

Replay two same-title Workflows. Verify the earlier call's request and tool get a reference, the local child still groups normally, and order, totals, folds and range context stay unchanged. Evict and restore the first turn. Missing, ambiguous, incompatible and future calls must not gain a reference.
