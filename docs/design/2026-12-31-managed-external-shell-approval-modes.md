# Full Approval Mode Parity (`auto` and `yolo`) for External Workspace Shell

[English](2026-12-31-managed-external-shell-approval-modes.md) | [简体中文](2026-12-31-managed-external-shell-approval-modes.zh-CN.md)

## Problem Statement

Sessions running on `hosted-workspace-external-shell/1` (used by both Personal Worker `pw_*` workspaces and enterprise external-workspace deployments) were hardcoded to asking approval modes (`default` and `auto-edit`) across the control plane and Hosted Harness, while local `hosted-workspace-shell/1` and `hosted-workspace-external-files/1` already support `yolo` (Full Access) and `auto` (classifier approval).

As a result, every foreground Shell command on an external workspace required manual confirmation, creating a sharp capability gap compared with Daemon and local Managed Shell sessions.

## Goals

- Achieve approval-mode parity between `hosted-workspace-external-shell/1` and local `hosted-workspace-shell/1` for both personal (`managed-local` / Personal Worker) and enterprise external-workspace deployments:
  - **Session creation** (`session-options/query` and `createWorkspaceSession`): built-in `qwen-code` admits `default`, `auto-edit`, and `yolo` when the Harness advertises `external-shell-approval-selection/1`.
  - **Existing sessions** (`session-approval/query`, `session-approval/change`, ACP `configOptions`, and live mid-turn switching): both built-in `qwen-code` and top-level published `AgentDefinition` sessions admit `default`, `auto` (with `auto-approval/1`), `auto-edit`, and `yolo`.
- Preserve safe rolling-upgrade behavior when a newer control plane talks to an older Hosted Harness that does not yet accept `yolo`/`auto` on `hosted-workspace-external-shell/1`.

## Non-Goals

- Do not relax the deployment default approval mode (`qwen.managed-agent.harness.approval-mode` / `--managed-approval-mode`) beyond `default` and `auto-edit`.
- Do not change compiled `AgentDefinition` validation (`AgentDefinitionCompiler`) for Shell profiles or enable `planMode` on external profiles. A published Shell definition must keep an asking initial policy (#13271): `hosted-workspace-external-shell/1` definitions compiled with `yolo`/`auto` stay refused at Session creation, and only the Session owner may select those modes afterwards.
- Do not add `auto` to `session-options/query` initial creation options (which would break older Web Shell clients that validate `isManagedInitialApprovalMode`).

## Design

### 1. Harness Feature Negotiation (`external-shell-approval-selection/1`)

- Hosted Harness advertises `'external-shell-approval-selection/1'` in `packages/serve/src/hosted-harness-contract.ts` alongside `'approval-selection/1'`, `'auto-approval/1'`, and `'agent-definition-approval-selection/1'`.
- Java control plane defines `HarnessFeature.EXTERNAL_SHELL_APPROVAL_SELECTION("external-shell-approval-selection/1", APPROVAL_SELECTION)` and exposes `HarnessConnector.supportsExternalShellApprovalSelection()` across `QwenHostedHarnessConnector`, `HarnessPoolConnector`, and `SdkHarnessBoundary`.

### 2. Control-Plane Policy & Execution Guards

- `WorkspaceToolProfiles`:
  - `creationApprovalModes`: admits `["default", "auto-edit", "yolo"]` for `EXTERNAL_SHELL` when `approvalSelectionSupported` (backed by `external-shell-approval-selection/1`) is `true`, and degrades to `["default", "auto-edit"]` when `false`.
  - `selectableApprovalModes(profile, autoSupported, externalShellFullApprovalSupported)`: returns `["default", "auto", "auto-edit", "yolo"]` (or without `"auto"` if `!autoSupported`) for `EXTERNAL_SHELL` when `externalShellFullApprovalSupported` is `true`, and degrades to `["default", "auto-edit"]` when `false`.
  - `sessionApprovalModes(...)`: preserves a session's already-stored `yolo` or `auto` mode in readback even if the Harness later withdraws `external-shell-approval-selection/1`, maintaining the Web Shell invariant `availableApprovalModes.includes(approvalMode)`, while `session-approval/change` refuses changes back to withdrawn modes.
  - `admitsExternalApprovalMode`: admits `default`, `auto`, `auto-edit`, and `yolo` on `EXTERNAL_SHELL`.
  - `requiresExternalShellApprovalSelection(profile, mode)`: identifies `EXTERNAL_SHELL` holding `yolo` or `auto`.
- `SessionCreationCommand`, `ExternalWorkspaceSessionPolicies`, `AgentSessionPolicies`, `ManagedAgentStore`, and `ManagedAgentService` thread `harness.supportsExternalShellApprovalSelection()` through creation, `session-options/query` (including external-workspace-only deployments), `session-approval/query`, `session-approval/change`, and `foregroundShell` capability reporting.
- The Web Shell sends the optional `workspaceId` to `session-options/query` and reloads options after a Workspace switch. For the built-in Agent the server resolves the caller's eligible binding using the same profile precedence as creation. Local Shell can still offer Full Access when an older Harness only allows asking modes on external Shell. Unscoped clients receive the common choices.
- Both public and Web Shell capability reads and new Turn admission check the immutable initial policy and the current selection. Changing back to an asking mode restores submission only if the initial policy still works. A Session created with `yolo` needs the capability restored. A recorded submission still replays.
- `QwenHostedHarnessConnector` fails closed before `createOrLoad` and `submitTurn` whenever an `EXTERNAL_SHELL` session holds `yolo` or `auto` (initial, selected, or active-turn snapshot) and the connected Harness lacks `external-shell-approval-selection/1`.

### 3. Hosted Harness Execution

- Remove `isExternalShellNonAskingMode` in `packages/serve/src/hosted-harness-session/turn.ts` from both prompt admission and live approval polling (`readLiveApproval`).
- Keep `planMode` refusal on external profiles intact.
- Existing `hosted-tool-approval.ts` and `hosted-harness-model.ts` already execute `yolo` without prompting, run `permissionClassifier` in `auto` mode (auto-approving safe calls and refusing risky ones, with a classification failure falling back to durable human approval), and resolve eligible pending `run_shell_command` approvals on live switch to `yolo`.

### 4. Contract & Web Shell Updates

- Update OpenAPI descriptions in `managed-agent-public-api.openapi.json`, regenerate `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`, and update `packages/managed-agent-server/README.md`.
- Update `packages/web-shell/client/components/managed/compute-nodes/compute-nodes-messages.ts` so UI badges/tooltips no longer claim external foreground Shell always requires approval or never supports `yolo`.

## Constraints & Risks

- **Version skew**: mitigated by gating every `EXTERNAL_SHELL` non-asking creation, change, readback, and dispatch path on `external-shell-approval-selection/1`.
- **Plan mode & confinement**: external profiles still reject `planMode`, and `hosted-workspace-confined-shell/1` remains asking-only.

## Verification & Acceptance Criteria

1. Java unit/integration suites (`WorkspaceToolProfilesTest`, `SessionCreationCommandContractTest`, `ExternalWorkspaceShellNegotiationTest`, `ManagedApprovalChangeTest`, `ExternalDefinitionApprovalChangeTest`, `QwenHostedHarnessConnectorTest`, `ExternalShellApprovalConnectorTest`, `ManagedAgentApiContractTest`) pass, plus `mvn ... checkstyle:check` and module compile/tests.
2. TypeScript builds, typechecks, and unit tests pass across `packages/serve` (`hosted-harness-contract.test.ts`, `hosted-harness-session.external-definition-approval.test.ts`) and `packages/web-shell` (`RemoteComputeNodesCard.external-shell.test.tsx`, `ManagedSessionsPage.external-shell.test.tsx`).
3. Both built-in `qwen-code` and top-level published `AgentDefinition` sessions on `hosted-workspace-external-shell/1` advertise and execute `default`, `auto`, `auto-edit`, and `yolo` (idle and live mid-turn), while degrading safely to `default`/`auto-edit` when `external-shell-approval-selection/1` is absent.
