# Unattended Sub-Session Permission Timeout

[English](2026-12-06-unattached-sub-session-permission-timeout.md) | [简体中文](2026-12-06-unattached-sub-session-permission-timeout.zh-CN.md)

## Background

When a parent session delegates work through `create_sub_session`, the child session normally starts with no interactive client attached. In interactive UIs such as Web Shell, a waiting sub-session is surfaced in the composer chip and the launcher's observation budget deliberately pauses while the child waits on a person, so auto-denying after a short default timeout would break human approvals. In headless SDK or automation hosts where no person is in the loop, however, waiting indefinitely (`permissionResponseTimeoutMs = 0`) leaves the child turn wedged forever.

## Design

- **Opt-in bridge-scoped unattended expiry (default `0`)**: `BridgeOptions.unattachedPermissionTimeoutMs` defaults to `0` (disabled — wait for a person, matching `permissionResponseTimeoutMs` and preserving Web Shell's waiting chip). Headless / SDK / automation hosts opt in via `ServeOptions.unattachedPermissionTimeoutMs` or `--unattached-permission-timeout-ms <ms>`, which is validated and forwarded into both the primary and secondary workspace bridges.
- **Eligible sessions**: Only model-driven parented sub-sessions (`parentSessionId !== undefined` and `personInitiated !== true`). Human-initiated `/send` spawns (both regular and standalone) pass `personInitiated: true` so they are never auto-denied before the operator opens the session.
- **Interactive client tracking without altering `attachCount`**: `SessionEntry` tracks `interactiveClientIds` across hot attaches, cold restores (`resumeSession`), and coalesced attaches without changing `attachCount` semantics. Cold-restoring a non-live sub-session marks the restoring caller as interactive so opening a child never auto-denies while the person is viewing it.
- **Policy-aware attach disarm / detach re-arm**: `PermissionMediator.canSettleWithClients` checks whether the currently attached interactive clients can actually settle a pending request under its active policy (`first-responder`, `local-only`, `designated`, or `consensus` `votersAtIssue` quorum). Timers disarm only when an eligible voter is attached and arm/re-arm whenever no eligible interactive voter remains (including when a permission was issued while attached and the voter detaches before answering).
- **Policy-independent expiry**: `PermissionMediator.expireUnattended` resolves the pending entry directly via `resolveEntry` (preferring the `reject_once` option when offered, otherwise `{ kind: 'cancelled', reason: 'timeout' }`), bypassing policy voter authorization so `designated` and `consensus` policies never emit spurious `permission_forbidden` events.
- **Deny the permission, never cancel the turn**: Expiring the permission lets the child turn observe the denial and continue or finish cleanly, without cancelling healthy long-running turns.
