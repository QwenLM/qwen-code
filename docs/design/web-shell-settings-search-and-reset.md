# Web Shell Settings Search, Override Reset, Scope Clarity, and Restart Details

> Language: English | [中文](./web-shell-settings-search-and-reset.zh-CN.md)

## Status

Implemented

## Motivation

As the Web Shell Settings panel has grown across ten+ categories and four distinct configuration lifetimes (workspace `.qwen/settings.json`, user `~/.qwen/settings.json`, browser-local storage, and daemon/desktop host settings), users ran into four daily friction points:

1. **Discovery across categories**: Finding a setting by schema key (such as `maxSessions` or `cleanupPeriodDays`), description, or option label required clicking through categories one by one, and there was no quick way to inspect which settings were overridden in the active scope.
2. **Clearing overrides**: Once a setting was written to Workspace or User scope, the Web Shell had no way to remove that override and return to inheritance or the schema default. On disk, deleting nested properties also left behind empty parent objects (or materialized empty files when unsetting against a nonexistent file).
3. **Scope ambiguity**: Browser-local rows (`Chat width`, `Arrow key history`, `Browser notifications`) and daemon/desktop cards (`Local Control`, `Qwen Live`, `Conversations folder`) sat alongside Workspace/User settings without explicit scope badges, the non-embedded header subtitle stayed pinned to `Workspace`, and the Workspace/User tabs did not clarify which settings file edits target.
4. **Opaque restart feedback**: Users did not know ahead of time which rows require a restart, and once a restart-requiring change occurred, the top indicator only showed a generic badge without naming which specific settings were pending restart.

## Scope & Non-Goals

- **In scope**:
  - Cross-category real-time search and a "Modified only" filter with per-scope override count in `SettingsMessage`.
  - Backend `DELETE /workspace/settings` and `DELETE /workspaces/:workspace/settings` endpoints, clean nested-key deletion with empty-parent pruning in `LoadedSettings` / JSONC editor, SDK/hook plumbing, and per-row Reset controls with graceful degradation on older daemons.
  - Explicit scope badges for browser-local, daemon, and desktop controls; target settings file hints for Workspace/User scopes; dynamic non-embedded header subtitle; clearer effective value provenance (`Workspace`/`User`, `Inherited from User`, `Overridden in Workspace`, `Default`, `Not set`, plus default value hints on overridden rows).
  - Pre-edit `Restart required` row metadata and named pending-restart items in the top notice.
- **Out of scope**:
  - Changes to workspace-restricted 400 error routing, multi-workspace model sub-dialogs, `SettingInput` rollback / multi-key busy maps, mobile header layout, combobox portals, URL query sync, or category reorganization (handled separately).
  - Changing the default opening scope tab (`workspace` when `workspaceSettingsWritable` is true, `user` otherwise) so existing host and E2E contracts remain intact.

## Backend Design

### Clean Nested-Key Deletion & Empty-Parent Pruning

- `deleteNestedPropertySafe` accepts an optional `{ pruneEmptyParents?: boolean }` flag (default `false` to preserve v2-to-v3 migration expectations). `LoadedSettings.setValue` and `LoadedSettings.setValues` pass `{ pruneEmptyParents: true }` when `value === undefined` so in-memory `settings` and `originalSettings` do not retain empty parent containers. Pruning runs only when the leaf property actually existed (`Object.prototype.hasOwnProperty.call`), so a no-op unset of an absent child never removes an explicitly empty parent object.
- `updateJsoncContent` / `applyUpdates` in `packages/cli/src/utils/jsonc-editor.ts` detects pure-deletion nested update objects (all leaves `undefined`):
  - If the target file does not exist on disk and the update is a pure deletion, `updateSettingsFilePreservingFormat` returns `true` without creating an empty file.
  - If an ancestor object does not exist in the file during a pure deletion, no empty parent object is created.
  - After deleting a leaf key from an existing non-empty parent object (`existingHadKeys`) during a pure deletion, empty ancestors are pruned recursively while preserving sibling keys and preserving intentional explicit empty-object writes (such as `"ui": {}` or `mcpServers: {}`). When a pure deletion produces no content change, `updateSettingsFilePreservingFormat` returns without rewriting the file or backup.

### Route Ownership & Guards

Both `POST` (set) and `DELETE` (unset) share one primary mutation pipeline and one workspace-qualified mutation pipeline in `packages/cli/src/serve/routes/workspace-settings.ts` so validation, locking, live sync, cache invalidation, and event broadcasting cannot drift:

| Route                                    | Ownership        | Allowed scopes                              | Trust & mutation guards                                                                                                                                          |
| ---------------------------------------- | ---------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DELETE /workspace/settings`             | Legacy-primary   | `workspace`, `user`                         | `mutate({ strict: true })`, primary `isWorkspaceTrusted` gate for `workspace` scope (`403 untrusted_workspace`), `captureGenerationAssertion` (`503` if closed)  |
| `DELETE /workspaces/:workspace/settings` | Selected-runtime | `workspace` only (`QUALIFIED_WRITE_SCOPES`) | `mutate({ strict: true })`, `resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime` (no primary fallback), `runtime.generationGuard?.assertOpen()` |

- **Parameters**: `DELETE` reads `scope` and `key` from JSON body if explicitly present as own properties, otherwise from query parameters (`?scope=...&key=...`). `DaemonClient` sends query parameters to remain safe across proxies that strip `DELETE` bodies.
- **Key guards**: Enforces the exact same key rules as `POST` — `allowedKeys` (excluding read-only `general.outputLanguage`, TUI-only keys, and security-sensitive keys like `tools.approvalMode`), `rejectWorkspaceRestrictedWrite` (`400 workspace_restricted_setting` on workspace scope, allowed on user scope), `LIVE_MANAGED_SETTINGS` (`400 live_managed_setting`), `getSettingDefinition`, and `X-Qwen-Client-Id` validation.
- **Side effects & broadcasts**:
  - `mcpServers` unsets serialize under `withMcpServerMutationLock`.
  - `experimental.sessionWorkflow` unsets serialize under `withSessionWorkflowWriteLock`, re-read the post-unset effective value, push to live session(s), and fan out to sibling runtimes on primary user-scope unsets; if the live push fails after disk persistence, `settings_changed` is still broadcast before returning `500`.
  - `experimental.generatedUi` unsets run `reloadLiveGeneratedUi` with the same local-runtime set as `POST` and return the authoritative `requiresRestart` and `restartCheckCoversAllWorkspaces`.
  - `imageModel` unsets trigger `syncImageModel` (primary) or `reloadModelProviders` (qualified) and set `requiresRestart: true` when sync fails.
  - Emits `settings_changed` with `value: undefined` and invalidates the serve features cache.
- **Writable scope metadata & telemetry**: `buildSettingsResponse` publishes `writableScopes?: ReadonlyArray<'workspace' | 'user'>` derived from `READ_ONLY_SETTINGS`, `LIVE_MANAGED_SETTINGS`, `SECURITY_SENSITIVE_SETTINGS`, and `WORKSPACE_RESTRICTED_KEYS` (`[]` for non-writable keys, `['user']` for workspace-restricted keys, `['workspace', 'user']` otherwise). `computeDaemonTelemetryRoute` maps both `DELETE /workspace/settings` and `DELETE /workspaces/:workspace/settings` to the low-cardinality `DELETE /workspace/settings` route template alongside `GET` and `POST`.
- **Response shape**: `200 { key, scope, unset: true, requiresRestart, restartCheckCoversAllWorkspaces? }`.

### SDK & Client Hook Integration

- `DaemonSettingDescriptor` adds optional `writableScopes?: ReadonlyArray<'workspace' | 'user'>`; `DaemonSettingUpdateResult` makes `value` optional and adds `unset?: boolean`.
- The four settings contracts (`DaemonSettingDescriptor`, `DaemonWorkspaceSettingsStatus`, `DaemonWorkspaceSettingWriteOptions`, `DaemonSettingUpdateResult`) live in `daemon/settings-types.ts` and are re-exported from `daemon/types.ts`, following the existing `capabilities-types.ts` / `disk-space-types.ts` convention. The public `@qwen-code/sdk/daemon` surface is unchanged; the split keeps `types.ts` under its file-size ratchet ceiling after upstream consumed the remaining headroom.
- `DaemonClient.unsetWorkspaceSetting(scope, key, opts)` calls `DELETE /workspace/settings?scope=...&key=...`; `WorkspaceDaemonClient.unsetWorkspaceSetting('workspace', key, opts)` calls `DELETE /workspaces/:workspace/settings?scope=...&key=...`.
- `useDaemonSettings` exposes `unsetValue`, routing workspace-scope resets through `workspaceByCwd` when `workspaceCwd` is set and routing user-scope (or primary) resets through `actions.unsetWorkspaceSetting`.
- `App.tsx` wires `unsetValue` into `targetedWorkspaceSettingsState` via `unsetTargetedModelSetting` / `unsetVoiceModelSetting`, routing secondary-session `voiceModel` / `visionModel` / `visionBridgeTimeoutMs` / `imageModel` workspace resets to the resolved workspace client (and bumping the voice revision for `voiceModel`), matching the write path.

## Frontend Design

### Cross-Category Search & "Modified Only" Filter

- A compact filter toolbar appears inside the scope header whenever a scope-bearing settings category is active (hidden on scope-free categories `Archived` and `Connections` and during initial loading, avoiding collisions with `Archived`'s own search input).
- **Search matching** (`settings-search.ts`): Case-insensitive substring matching across all visible categories against localized and raw label, localized and raw description, raw schema key, enum option values/labels (localized and raw), language/theme labels, visible browser-local settings (`ui.chatWidth`, `ui.arrowKeyHistory`, `ui.browserNotifications`), and visible section cards (`Local Control`, `Qwen Live`).
- **Keyboard & clearing**: Includes a one-click clear button; pressing `Escape` while the search query is non-empty clears the query and stops both React and native propagation so the Settings panel does not close.
- **Modified-only filter**: Toggle button (`aria-pressed`) showing the count of visible settings honored in the active scope where `scopeHasValue(setting, scope)` is true (including falsy overrides `false` and `0`, and excluding workspace-restricted entries on the Workspace tab when `writableScopes` omits `'workspace'`). Switching between `Workspace` and `User` preserves the active filter and updates the count and matching rows immediately.
- **Visibility invariants**: Both search and the modified-only counter/list read strictly from the already-filtered `categories` (honoring `HIDDEN_SETTING_KEYS`, `LIVE_SETTING_KEYS`, and host `presentation` `includeItems` / `excludeItems`) plus `isSettingVisibleInScope`, ensuring excluded or out-of-scope items can never leak into search results. The category navigation badge applies the same `isSettingVisibleInScope` predicate, reporting `0` when every setting in a category is hidden in the active scope and reserving the `1` floor strictly for `model-management` card-only categories.
- **Results & navigation**: Active filters render a live-region (`role="status"`) match count summary, a "Clear filters" action, and matched rows grouped by category; zero matches display an empty state with "Clear filters". Clicking any category in the navigation rail clears active filters and switches directly to that category.

### Per-Row Override Reset & Value Provenance

- `SettingsMessageSettingsState.unsetValue` is optional for backwards compatibility with older hosts.
- A compact `Reset` button (`data-reset-setting="<key>"`, accessible `aria-label`) renders only when `unsetValue` is provided, `!unsetUnsupported`, the setting has a honored override in the active scope, and `isSettingWritableInScope(setting, scope)` is true (using daemon-published `writableScopes` when present, falling back to the client denylist for older daemons).
- In-flight set/reset operations are tracked per key in a `Set` (`busyKeys`) plus a synchronous ref guard (`inFlightKeysRef`) so concurrent operations on different rows do not clobber each other's spinner or duplicate-click guard.
- Clicking `Reset` calls `unsetValue(scope, key)`, reloads settings, and updates pending restart tracking (including clearing Generated UI restart state when `requiresRestart` returns `false`).
- **Older daemon degradation**: If `unsetValue` rejects with HTTP `404` or `405`, the panel marks unset as unsupported for the session, displays a non-fatal notice, and hides reset buttons instead of crashing. Other errors surface in the alert banner while keeping retry available.
- **Provenance metadata & title isolation**: `SettingsRow` wraps `{title}` in its own `<span>` inside `<FieldTitle>` so badges sit on the title line without polluting the label's exact text node, and keeps the primary status badge first in DOM order (preserving `aria-describedby` semantics for unset booleans):
  - Overridden in current scope: `Workspace` / `User` badge + `Default: <value>` reference in the description when a default exists.
  - Inherited or overridden across scopes (except user-only `general.displayLanguage`): `Inherited from User` on the Workspace tab when only User sets a value, and `Overridden in Workspace` on the User tab when only Workspace sets a value.
  - Unset boolean: `Not set` badge linked via `aria-describedby`.
  - Default value in effect: `Default` badge.

### Scope Clarity & Restart Details

- **Four scopes made explicit**:
  - Browser-local rows (`Chat width`, `Arrow key history`, `Browser notifications`): `This browser` outline badge.
  - Daemon-level cards (`LocalControlSettingsCard`, `LiveVoiceSettingsCard`): `Daemon` outline badge.
  - Desktop shell card (`DesktopConversationsSection`): `Desktop` outline badge.
  - Workspace / User tabs: explicit target file hint (`.qwen/settings.json` vs `~/.qwen/settings.json`), and non-embedded mode's header subtitle tracks the active `scope` dynamically instead of hardcoding `Workspace`.
- **Restart clarity**:
  - Rows with `setting.requiresRestart === true` (excluding immediately applied `general.language` and `general.outputLanguage`) display a subtle pre-edit `Restart required` metadata badge after the primary badge.
  - When changes or resets trigger `requiresRestart: true`, the top pending restart notice displays both `This change requires a restart to take effect.` and the deduplicated localized names of every pending setting (`Pending: ...`), staying visible even when switching to `Archived` or `Connections`.

## Verification & Acceptance Criteria

- **Persistence**: Unsetting a nested setting removes the key and prunes empty parent objects on disk and in memory without disturbing siblings, without breaking explicit `{}` writes, and without creating nonexistent settings files (`jsonc-editor.test.ts`, `settingsUtils.test.ts`, `settings.test.ts`).
- **Backend routes**: `DELETE /workspace/settings` and `DELETE /workspaces/:workspace/settings` pass all unit tests for user/workspace scopes, secondary workspaces, untrusted workspaces, workspace-restricted, read-only, live-managed, malformed/unknown keys, `experimental.sessionWorkflow`, `experimental.generatedUi`, `imageModel`, closed generation, and broadcast/cache invalidation (`workspace-settings.test.ts`).
- **SDK & hook**: `DaemonClient.settings.test.ts` and `useDaemonSettings.test.tsx` verify primary vs workspace-qualified `DELETE` routing, `clientId` forwarding, and `404`/`405` error surfacing.
- **Web Shell UI & i18n**: `SettingsMessage.dom.test.tsx`, `DesktopConversationsSection.test.tsx`, `LocalControlSettingsCard*.test.tsx`, `LiveVoiceSettingsCard.test.tsx`, `AppVoiceAndSettings.test.tsx`, and `i18n.test.ts` (EN / ZH / ZH-TW / RU / AR) all pass.
- **Per-field DELETE resolution**: both routes carry a mixed body/query case (body `scope` + query `key`, and body `key` + query `scope`, each with a conflicting value in the other source). A copy-paste defect in either own-property condition turns both red. The e2e mock daemon resolves the same way and refuses a non-string `scope`/`key` with the route's status and code, so a conflicting or null-valued pair cannot answer differently in the harness than on a live daemon.
- **Shared test harness**: the settings DOM suites use `client/test/settingsMessageHarness.tsx`, the harness the mobile settings work introduced. This change extends it with the `unsetValue` state parameter and the `embedded` render override rather than keeping a second parallel harness; panel cleanup goes through its `mounted` / `cleanupMounted` pair.
- **Repo gates**: `npm run build`, `npm run typecheck`, `npm run lint`, and the `ts-file-size-ratchet.test.js` meta-test in `npm run test:scripts:unit` all pass. The rest of the scripts suite has host-environment failures unrelated to this change (the guest-vsock helpers need Python 3.10+, and one cache fixture asserts empty stderr while newer Node emits a module-type warning); CI runs it on its own toolchain.
