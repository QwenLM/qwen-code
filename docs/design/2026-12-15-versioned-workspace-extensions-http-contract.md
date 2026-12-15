# Versioned Workspace Extension HTTP Contract Completion

[English](2026-12-15-versioned-workspace-extensions-http-contract.md) | [简体中文](2026-12-15-versioned-workspace-extensions-http-contract.zh-CN.md)

- **Status**: Implemented
- **Date**: 2026-12-15
- **Related Issue**: [#20559](https://github.com/QwenLM/qwen-code/issues/20559)

## Problem Statement and Current State

In `v0.30.0`, `qwen-code` shipped versioned workspace extension storage (`<QWEN_HOME>/extension-versions/<name>/<slot>/`), `POST /extensions/install` with `activation: { scope: "workspace", workspaceId, versioned: true, declarationOwned?: boolean }`, and workspace-scoped turn-reader checks in `turn-readers.ts`.

Five HTTP contract gaps remained for external control planes operating `qwen serve` across rolling upgrades and long-lived multi-workspace hosts:

1. **No capability advertisement**: Older daemons (such as `v0.29.8`) ignore unknown fields on `POST /extensions/install` and silently fall back to mutating the global single-slot store when given `activation.versioned: true`. Because `GET /capabilities` did not advertise versioned workspace extension support, hosts could not safely feature-detect it over HTTP.
2. **Missing version metadata on workspace extension listing**: `GET /workspaces/:workspace/extensions` omitted `versionKey`, `versionSlot`, and any caller-supplied archive digest (`sourceDigest`), forcing external hosts to keep duplicate sidecar receipts to check whether a workspace already runs a given archive.
3. **Global turn-reader check on batch workspace activation**: While singular workspace activation routes scoped turn-reader checks to the target workspace, `PUT /workspaces/:workspace/extensions/activation` (`ExtensionStore.mutateMany`) still checked all turn-readers globally, allowing unrelated active sibling workspaces to block a batch update.
4. **Silent fallback to legacy global extensions vs. unprunable disabled bindings**: Removing a versioned workspace binding (`DELETE /workspaces/:workspace/extensions/:extensionId/activation`) silently exposed a same-named legacy non-versioned extension in `<QWEN_HOME>/extensions/`. Conversely, disabling the versioned binding (`state: "disabled"`) left a `workspaceOverrides` entry that prevented `prune` from reclaiming the unused slot.
5. **No HTTP prune endpoint**: Reclaiming unreferenced versioned slots required shelling out to `qwen extensions prune`.

## Goals and Non-Goals

### Goals

- Advertise `versioned_workspace_extensions` in `GET /capabilities` (`features[]`) so control planes can safely feature-detect the complete HTTP contract across rolling upgrades.
- Return `versionKey`, `versionSlot`, and optional opaque `sourceDigest` on `GET /workspaces/:workspace/extensions`, and accept/persist optional opaque `sourceDigest` on `POST /extensions/install` (including idempotent slot reuse across multiple workspaces).
- Scope `PUT /workspaces/:workspace/extensions/activation` (`ExtensionStore.setWorkspaceActivations` / `clearWorkspaceActivations`) turn-reader checks to the target workspace.
- Support cleanly unbinding or pruning disabled-only versioned workspace bindings without silently reviving same-named legacy plain global extensions, while preserving existing default CLI/store semantics.
- Expose `POST /extensions/prune` in `qwen serve` supporting `dryRun`, `missingWorkspaces`, and `pruneDisabled`, protecting `.qwen/extensions.json` declarations across all registered trusted local workspaces.

### Non-Goals

- Changing the default behavior of `clearWorkspaceActivation` or `qwen extensions prune` when callers do not opt into `suppressGlobalFallback` or `pruneDisabled`.
- Adding background periodic idle GC inside `qwen serve` (explicit `POST /extensions/prune` gives control planes deterministic control).
- Adding new `DaemonClient` runtime methods beyond the shared TypeScript protocol types.

## Proposed Architecture and Design Decisions

### 1. Capability Flag (`versioned_workspace_extensions`)

Register `versioned_workspace_extensions: { since: 'v1' }` as an unconditional baseline feature in `SERVE_CAPABILITY_REGISTRY` (`packages/sdk-typescript/src/daemon/capabilities.ts`), mirrored in capability parity and Web Shell capability tables. Clients spanning mixed daemon versions preflight `versioned_workspace_extensions` before sending `activation.versioned: true`, `sourceDigest`, `suppressGlobalFallback`, or `POST /extensions/prune`.

### 2. List Metadata and Per-Workspace `sourceDigest`

- `POST /extensions/install` accepts an optional opaque `sourceDigest` (non-empty string, up to 256 UTF-8 bytes, no ASCII control characters) and echoes it in the terminal operation result.
- For workspace-scoped installs (including idempotent versioned slot reuse), `ExtensionStore` persists `sourceDigest` in `ExtensionPolicy.workspaceSourceDigests[canonicalWorkspace]`, keeping distinct caller digests isolated per workspace even when two workspaces share the same deduplicated content slot. For versioned installs, `sourceDigest` is omitted from the shared slot's `.qwen-extension-install.json`. For user-scoped installs, `sourceDigest` is stored in `ExtensionInstallMetadata.sourceDigest`.
- `workspaceSourceDigests[canonicalWorkspace]` is cleared when a workspace re-installs or idempotently reuses the slot without supplying `sourceDigest`, switches slots, clears its workspace activation, or has its reference removed by `prune`.
- `GET /workspaces/:workspace/extensions` includes `versionKey` (when present in install metadata), `versionSlot` (when versioned), and `sourceDigest` (from `policy.workspaceSourceDigests[canonicalWorkspace]`, or `installMetadata.sourceDigest` for non-versioned entries).

### 3. Workspace-Scoped Batch Activation

- `ExtensionStore.mutateMany` accepts an optional `workspace?: string` parameter forwarded to `withWritableLock` and `writeSnapshotUnlocked`.
- `setWorkspaceActivations`, `clearWorkspaceActivations`, and `clearDeclarationWorkspaceOverrides` pass the canonical target workspace path so active turn-readers in sibling workspaces do not block them, while active turn-readers in the target workspace (or legacy unscoped UUIDv4 readers) still fail with `extension_store_in_use`.
- If `mutateMany` imports a newer legacy `extension-enablement.json` projection across extensions, `writeSnapshotUnlocked` falls back to an unscoped turn-reader check so cross-workspace legacy imports remain safe.
- `ExtensionStore.setDefaultActivations` remains unscoped because it changes global `defaultActivation`.
- `PUT /workspaces/:workspace/extensions/activation` and singular workspace activation routes pass `targetRuntime: runtime` to `sendOperation` so workspace generation ownership is rechecked under the store lock.

### 4. Suppressing Legacy Global Plain Fallback on Unbind and Disabled-Only Prune

- `DELETE /workspaces/:workspace/extensions/:extensionId/activation` accepts optional boolean `suppressGlobalFallback` (query param or JSON body), and `PUT /workspaces/:workspace/extensions/activation` accepts optional `suppressGlobalFallback: true` when `state: "inherit"`.
- When `suppressGlobalFallback: true` clears a versioned workspace binding (including `.qwen/extensions.json` declaration-owned entries), the store atomically records `workspaceOverrides[canonicalWorkspace] = 'disabled'` on any same-named non-versioned global extension policy inside the same workspace-scoped transaction. The versioned slot has no remaining reference to that workspace and becomes immediately eligible for pruning, while the legacy plain global extension is never revived.
- `pruneUnusedVersions` accepts optional `pruneDisabled: true`: for versioned slots with `defaultActivation: 'disabled'`, no legacy path rules, not `declarationOwned` / protected, and no `'enabled'` workspace overrides (disabled-only slots), it records `workspaceOverrides[ws] = 'disabled'` on any same-named non-versioned primary for each disabled workspace, detaches the disabled refs and workspace env files, and reclaims the slot.
- Omitting `suppressGlobalFallback` and `pruneDisabled` preserves existing default semantics.

### 5. Process-Global `POST /extensions/prune` Route

- Route ownership: **process-global**, behind `mutate({ strict: true })` and `sendOperation(..., { skipRefresh: true })`, honoring `?waitForTurnDrainMs=...`.
- Request body: optional `{ dryRun?: boolean, missingWorkspaces?: boolean, pruneDisabled?: boolean }` (400 on non-boolean values).
- Before invoking `extensionManager.pruneUnusedVersions`, the handler collects declared extension IDs from `.qwen/extensions.json` across all registered trusted local workspaces in `workspaceRegistry` and passes them as `additionalProtectedIds`.
- Returns `202` with terminal result `{ status: 'pruned', dryRun, removedWorkspaceRefs, pruned: [{ extensionId, name, versionSlot }] }`.

## Constraints and Risks

- **Turn-reader safety on prune**: `POST /extensions/prune` acquires an unscoped writable store lock because an active turn started before an unbind may still read a slot's files until the turn finishes. Callers can pass `?waitForTurnDrainMs=...` to wait for in-flight turns to drain.
- **Schema compatibility**: `workspaceSourceDigests` is optional on `ExtensionPolicy` and validated in `parseState`; older snapshots without the field load unchanged.
- **Documentation contracts**: Protocol documentation updates must preserve all contract assertions in `capabilities-docs-contract.test.ts` and `rest-integration-docs-contract.test.ts`.

## Validation Plan and Acceptance Criteria

1. `GET /capabilities` advertises `versioned_workspace_extensions` and passes capability parity and server feature tests.
2. `POST /extensions/install` validates and persists opaque `sourceDigest` per workspace across fresh and idempotent versioned installs, echoing `versionKey`, `versionSlot`, and `sourceDigest` on `GET /workspaces/:workspace/extensions`.
3. `PUT /workspaces/:workspace/extensions/activation` succeeds while a sibling workspace holds an active turn-reader lease and fails with `extension_store_in_use` when the target workspace holds one.
4. `DELETE /workspaces/:workspace/extensions/:extensionId/activation?suppressGlobalFallback=true` and batch `state: "inherit"` with `suppressGlobalFallback: true` detach the versioned binding without reviving a same-named legacy plain global extension, allowing `POST /extensions/prune` to reclaim the slot.
5. `POST /extensions/prune` validates options, supports `dryRun`, `missingWorkspaces`, and `pruneDisabled` (suppressing global plain fallback when reclaiming disabled-only slots), and protects `.qwen/extensions.json` declarations across registered trusted workspaces.
