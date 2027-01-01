# Dynamic Workflow run details (S4 + S7)

[English](dw-run-progress.md) | [简体中文](dw-run-progress.zh-CN.md)

## Problem and scope

Active and historical tasks and inline tool cards share `WorkflowExecutionView`. Its empty graph skips metrics. A completed script can hide failed work. Change only this read-only view, not Goal, saved runs, launch, arguments, execution, replay or approvals.

## Design

Use a localized `WorkflowRunProgress` summary even without a graph. Show recorded phase visits and current phase rather than treating optional plans as totals. Keep reported agent counters and token usage, showing a budget only when provided. Surface pending approvals and pause states; a queue alone does not explain a block.

For completed runs, show a visible warning and expandable failed items from the selected run's explicit failures, independent of graph limits. Count settled agents, not successes. Merge `dispatch-failed` events with failed dispatches by ID and list failed `workflowCalls` separately. Explain that results may be incomplete, not that they certainly are. Never infer failures from null values, missing records, other runs or logs. Partial history cannot establish coverage. The static `transcript` build omits the new phase copy and failure disclosure to keep the document renderer within its existing size budget. No new protocol or open decisions.

## Acceptance

Component tests and isolated Chromium checks cover active and restored runs, absent data, failure details, keyboard access and narrow layout. Existing actions and graph selection remain intact.
