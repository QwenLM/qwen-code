# Unattended Sub-Session Permission Timeout

[English](2026-12-06-unattached-sub-session-permission-timeout.md) | [简体中文](2026-12-06-unattached-sub-session-permission-timeout.zh-CN.md)

## Background

When a parent session delegates work through `create_sub_session`, the child session normally starts with no interactive client attached. In interactive UIs such as Web Shell, a waiting sub-session is surfaced in the composer chip and the launcher's observation budget deliberately pauses while the child waits on a person, so auto-denying after a short default timeout would break human approvals. In headless SDK or automation hosts where no person is in the loop, however, waiting indefinitely (`permissionResponseTimeoutMs = 0`) leaves the child turn wedged forever.

## Design

- **Opt-in bridge-scoped unattended expiry (default `0`)**: `BridgeOptions.unattachedPermissionTimeoutMs` defaults to `0` (disabled — wait for a person, matching `permissionResponseTimeoutMs` and preserving Web Shell's waiting chip). Headless / SDK / automation hosts opt in via `ServeOptions.unattachedPermissionTimeoutMs` or `--unattached-permission-timeout-ms <ms>`, which is validated and forwarded into both the primary and secondary workspace bridges.
- **Scope**. The option applies in primary and secondary workspaces to approvals and questions in model-started sub-sessions. Regular and standalone `/send` sessions started by a person persist `personInitiated: true` in the parent-session record, so they retain their exemption after cold restore.
- **Client attachment**. The launcher's original reference (`modelSpawnClientId`) and daemon-internal registrations (`backgroundClient: true`) do not count as attachments. A regular client pauses the timer regardless of voting policy. The timer restarts after the last regular client detaches and checks for attachments again at expiry.
- **Cold restore**. The bridge records `modelSpawnClientId` only at spawn. A client restoring a session after a restart retains normal interactive waiting. The daemon uses `backgroundClient: true` for direct bridge restores on follow-ups and completion delivery, and for Live task messages to both project and standalone children. Standalone completion delivery uses the top-level resume API, which rejects child transcripts. The unattended sub-session timeout does not apply to that top-level parent.
- **Cancellation reason**. Unattended expiry cancels the request with `unattended_timeout` in ACP response metadata so the child can continue the turn. The independent `permissionResponseTimeoutMs` timer still runs from request issuance and retains the existing `timeout` reason and stop behavior.

## Validation and acceptance

- Verified via unit and integration suites across `@qwen-code/acp-bridge` (`src/bridge.unattached-permission.test.ts`, `src/permissionMediator.test.ts`) and `@qwen-code/qwen-code` (`src/commands/serve.test.ts`, `src/serve/run-qwen-serve.test.ts`, `src/serve/run-qwen-serve.unattached-permission.test.ts`, `src/serve/server-default-bridge-wiring.test.ts`, `src/serve/fast-path.test.ts`, `src/serve/create-sub-session.unattached-permission.test.ts`).
- Covers default `0`, opt-in expiry, the persisted human exemption, timer pause after restore, timer restart after detach, and the distinction between ordinary and unattended cancellation.
- Note: Verified against automated Vitest mock/stub integration tests; no live interactive Web Shell or real-model E2E run was executed for this change.
