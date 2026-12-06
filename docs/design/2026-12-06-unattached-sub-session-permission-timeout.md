# Unattended Sub-Session Permission Timeout

[English](2026-12-06-unattached-sub-session-permission-timeout.md) | [简体中文](2026-12-06-unattached-sub-session-permission-timeout.zh-CN.md)

## Background

When a parent session delegates work through `create_sub_session`, the child session normally starts with no interactive client attached (`attachCount === 0`). Because daemon-wide `permissionResponseTimeoutMs` defaults to `0` (wait indefinitely), any tool confirmation requested by that unattached child blocks the ACP `requestPermission` RPC until the launcher's outer wait expires, leaving the child turn wedged even though no user is viewing the sub-session.

## Design

- **Bridge-scoped unattended expiry**: `BridgeOptions.unattachedPermissionTimeoutMs` (default `5000` ms, `0` disables) is plumbed through `ServeOptions` and `runQwenServe` into every workspace bridge.
- **Eligible sessions**: Only model-driven parented sub-sessions (`parentSessionId !== undefined` and `personInitiated !== true`) while `attachCount === 0`.
  - Human-initiated `/send` spawns pass `personInitiated: true` so they are never auto-denied before the operator opens the session.
  - Automated model follow-ups pass `interactiveAttach: false` on `resumeSession`, so resuming a child to deliver a follow-up prompt does not artificially bump `attachCount` and suppress the timer.
- **Attach/detach re-arm**: Pending unattended permissions are tracked per session until settled. When an interactive client attaches (`attachCount > 0`), active timers are disarmed; if the last interactive client detaches (`attachCount` returns to `0`) while a permission is still pending, timers are re-armed for a fresh `unattachedPermissionTimeoutMs` window.
- **Policy-independent expiry**: `PermissionMediator.expireUnattended` resolves the pending entry directly via `resolveEntry` (preferring the `reject_once` option when offered, otherwise `{ kind: 'cancelled', reason: 'timeout' }`), bypassing policy voter authorization so `designated` and `consensus` policies never emit spurious `permission_forbidden` events.
- **Deny the permission, never cancel the turn**: Expiring the permission lets the child turn observe the denial and continue or finish cleanly, without cancelling healthy long-running turns.
