# Saved workflow start diagnostics (S3)

[English](dw-start-diagnostics.md) | [简体中文](dw-start-diagnostics.zh-CN.md)

## Problem and scope

`WorkflowRunsPage.tsx` reduces exceptions and `started: false` to one retry prompt. A lost reply does not prove the workflow failed to start. Keep the call, arguments, Run button, protocol and running details unchanged.

## Design

Match the HTTP status with REST `body.code` or ACP HTTP and WebSocket `body.data.errorKind`. Never echo response text, paths or inputs. For a timeout or uncertain outcome, direct users to refresh and check Running and History before another start. Show one localized alert across all three tabs. If the user leaves the page before the response arrives, show the same guidance in a toast. Never resubmit automatically.

`workflow_invalid_params` (400) points to validation, `session_busy` (409) and `system_overloaded` (503) to waiting, 401/403 to access checks and a missing or disconnected session to reconnection. Trust, discovery and lock contention can all return `started: false`, so suggest checks for each. The shared start action sends the category and a safe fallback message without debug details, then rethrows the original error.

A missing saved-argument capability is refused locally and classified separately from an unconfirmed start. If an open preview loses that capability, the dialog keeps its draft and disables confirmation until it returns. Task-list reads superseded by refresh or a session change no longer raise stale failure notices. ACP `SessionNotFoundError` carries `errorKind: session_not_found` with HTTP 404 to match REST.

After confirmation, focus Saved while Run is disabled. On success, move focus to Running only if focus is still on Saved. Cancelling the preview restores focus to Run. On narrow screens, allow the action buttons to wrap so the focused tab stays visible.

Clear on session change or a new attempt. Invalidate pending callbacks on session change, even when returning to the original session, so stale results cannot change the alert or pending state.

## Acceptance and verification

Compare REST and ACP diagnostics, including mismatched codes and missing data. Test delayed success and failure with the keyboard, switch tabs while waiting and check that timeout guidance stays consistent. Compare global and local Web Shell in isolated Chromium sessions, including narrow layouts.
