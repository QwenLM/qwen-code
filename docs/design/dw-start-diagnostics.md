# Saved workflow start diagnostics (S3)

[English](dw-start-diagnostics.md) | [简体中文](dw-start-diagnostics.zh-CN.md)

## Problem and scope

`WorkflowRunsPage.tsx` reduces exceptions and `started: false` to one retry prompt. A lost reply does not prove the workflow failed to start. Keep the call, arguments, Run button, protocol and running details unchanged.

## Design

Store a diagnostic category instead of an exception. In `WorkflowStartAlert.tsx`, select localized cause and next step from known contract signals only. Never echo response text, paths or inputs. For a timeout or uncertain outcome, direct users to refresh and check Running and History before another start. Use the existing alert styling and controls; never resubmit automatically.

`workflow_invalid_params` (400) points to validation, `session_busy` (409) and `system_overloaded` (503) to waiting, 401/403 to access checks and a missing or disconnected session to reconnection. `started: false` does not distinguish trust, discovery or lock contention, so suggest checks rather than claiming a cause. Only for `run-saved`, the shared action emits a fixed notice without server text or debug details and rethrows the original error for page classification.

Clear on session change or a new attempt. Invalidate pending callbacks on session change, even when returning to the original session, so stale results cannot change the alert or pending state.

## Acceptance and verification

Page and alert tests cover rejection, negative results, unsafe text, recovery and delayed replies. Compare global and local Web Shell in isolated Chromium sessions, including narrow layouts. Unknown errors must remain safe even when a host omits structured data. No open questions.
