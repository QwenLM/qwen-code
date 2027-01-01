# Web Shell One-Click Update for Local Managed Agent

[English](2026-12-22-managed-local-web-update.md) | [简体中文](2026-12-22-managed-local-web-update.zh-CN.md)

Status: Implemented (composite Managed runtime update behavior superseded by [Managed Local composite update](2026-12-29-managed-local-composite-update.md))
Date: 2026-12-22

## Problem and motivation

The legacy Local Daemon (`qwen serve`) supports one-click self-update from Web Shell (`GET /daemon/update`, `POST /daemon/update/prepare`, `POST /daemon/update/restart`, sidebar `UpdateControl`, and `DaemonStatusDialog` `DaemonUpdateStatusRow`). However, Local Managed Agent lacked Web Shell one-click updates in both modes:

1. **Dual-track `qwen serve --managed`**: `runManagedLocalServe` invoked `runQwenServe` without `updateRestartArgv` or a custom `restartForUpdate` callback, causing `/daemon/update` to report `state: 'unavailable'` and hiding the sidebar update button.
2. **Pure `--managed-only` (`qwen serve --managed --managed-only`)**: `managed-local-gateway.ts` did not mount `/daemon/update*`, `/managed/boot` did not advertise local update availability, and `ManagedStandaloneSidebar` / `ManagedLocalOpsCard` had no update controls.

Operators running Local Managed Agent (foreground `qwen serve --managed` or background `qwen daemon start --managed`, with or without `--managed-only`) therefore had to leave Web Shell and manually run `qwen update` plus `qwen daemon restart`.

## Goals and non-goals

### Goals

1. Support Web Shell one-click update and manual update check/prepare in both **dual-track `qwen serve --managed`** and **pure `qwen serve --managed --managed-only`** (including `qwen daemon start --managed [--managed-only]`).
2. Shut down the full Managed Local process tree (front door, managed channels, Hosted Harness, Java control plane, H2 file lock, and discovery record) cleanly before replacing the launcher process in-place via `execve`, preserving the PID, bound port, bearer token, the opt-in `--save-token` sidecar, and MySQL database credentials.
3. Strip one-shot startup flags (`--reset-local-storage`, `--no-reset-local-storage`, `--open`, `--open-with-auth`, `--token`, `--managed-db-password`) from the replayed `argv` so an update restart never archives/resets local storage, never opens a stray browser tab, and never leaves credentials on the command line.
4. Protect colocated complete bundles (`qwen-code-managed-local-<target>.tar.gz`, native macOS/Linux, `runtime.source === 'colocated'`), explicit `QWEN_MANAGED_LOCAL_RUNTIME_DIR` overrides (`runtime.source === 'explicit'`), and installed runtimes that rely on a bundled JRE (`runtime.source === 'installed'` with `javaSource !== 'system'`) from unsafe automatic overwrites by surfacing `canInstall: false` with clear manual update instructions while still reporting update availability.
5. Keep external `--managed-web-config` deployments and embedded `managed-host` consumers completely unchanged: zero `/daemon/update*` requests, zero daemon runtime imports in `managed-host.tsx`, and zero overlap with external systemd deployment upgrade (`enableDeploymentUpgrade`).

### Non-goals

- Changing external systemd deployment upgrades (`enableDeploymentUpgrade` / `ManagedUpgrade` / `qwen-managed-agent-upgrade`).
- Auto-downloading or replacing bundled JREs inside a colocated `qwen-code-managed-local-<target>` standalone bundle; those bundles report manual instructions instead.
- Adding a separate Java-side update endpoint; on restart, the new CLI binary resolves/downloads the matching server JAR via `managed-runtime-manifest.json` (with compatible cache fallback) and runs H2 pre-upgrade backup plus Flyway migrations automatically.

## Design

### 1. Multi-process graceful shutdown and `execve` restart

- `packages/serve/src/daemon-update-restart.ts`:
  - Inlines argv filtering to strip `--reset-local-storage` and `--no-reset-local-storage` so one-shot storage reset flags are never replayed on an update restart.
  - Strips `--managed-db-password` from the replayed argv and accepts `managedLocalDbPassword?: string`. When set, injects `QWEN_MANAGED_LOCAL_DB_PASSWORD` into the `execve` environment and removes `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE` (preserving CLI precedence over env without leaving the password in `argv`).
- `packages/serve/src/managed-local-serve.ts`:
  - Accepts optional `deps?: ManagedLocalServeDeps` (`updateRestartArgv`); `packages/serve/src/support/commands/serve.ts` passes `{ updateRestartArgv: process.argv.slice(2) }`.
  - Adds `{ finishProcess?: boolean; preserveDaemonToken?: boolean }` (default `true` / `false`) to `shutdown()`. When `finishProcess: false`, `shutdown()` drains the front door, stops managed channels, cancels background tasks, stops Hosted Harness and Java in order, removes signal handlers, releases `<dataDir>/.lock`, and restores scrubbed database env vars **without** resolving `handle.finished` (preventing `packages/serve/src/support/commands/serve.ts` from racing `process.exit(0)` ahead of `process.execve`). `preserveDaemonToken` is passed only by the update-only close callback after the launcher version check succeeds, so a normal stop during that check still removes the token sidecar.
  - Preserves the original OS process start time across `execve` via a PID-bound, consume-once environment marker (`QWEN_SERVE_PROCESS_STARTED_AT=<pid>:<iso>`). After an in-place update, both dual-track (`run-qwen-serve.ts`) and pure `--managed-only` (`managed-local-gateway.ts`) keep `startedAt` set to the original process start time so `daemon stop` / `daemon restart` / `daemon status` continue to verify process identity even after running for more than 10 minutes (while still rejecting a recycled PID owned by a different process), and separately record `serviceStartedAt` for the new service image's boot time.
  - Merges `scrubbedDatabaseEnv` back into the `execve` restart environment only (never into child processes).
  - If closing the front door fails with a worktree retention flush error (or leaves the listener open), the update restart aborts before stopping children or releasing the data-directory lock, keeping the server alive to report the error.
  - Wraps the restarter so that if `execve` itself throws after the teardown has already torn down the server, `finish(1)` is called so the process exits cleanly instead of hanging.
- `packages/serve/src/run-qwen-serve.ts`, `server.ts`, `daemon-maintenance.ts`:
  - Allow callers (`runManagedLocalServe`) to supply a custom `restartForUpdate` callback and optional `daemonUpdateManualOnlyInstructions` hook to `registerDaemonUpdateRoutes`.

### 2. Colocated bundle & explicit runtime guard

- `packages/serve/src/managed-local-runtime.ts`:
  - Exposes `source?: 'explicit' | 'colocated' | 'installed' | 'fallback'` on `ManagedLocalRuntime`.
- `packages/serve/src/routes/daemon-update.ts`:
  - Accepts optional `manualOnlyInstructions?: (latestVersion: string) => readonly string[]` and `isolated?: boolean` on `UpdateRouteDeps`.
  - When `manualOnlyInstructions` is provided, `GET /daemon/update` still checks for updates and respects `general.enableAutoUpdate`, but sets `canInstall: false` and returns the supplied manual instructions without staging a standalone or npm overwrite.
  - `managed-local-serve.ts` passes `manualOnlyInstructions` for `runtime.source === 'colocated'` (to prevent overwriting a bundled JRE/runtime with a standard CLI-only standalone archive), `runtime.source === 'explicit'` (where `QWEN_MANAGED_LOCAL_RUNTIME_DIR` is pinned by the operator), and installed runtimes whose `runtimeMetadata.javaSource !== 'system'` (to prevent an update from failing to start when the next CLI requires system Java 21 before installing its runtime).
  - Background `qwen daemon` start (`buildDaemonStartEnv`) restores a verified `cli-entry.js` bootstrap into the child environment when its realpath matches `QWEN_CODE_MANAGED_NPM_PIN.bootstrap`, so both dual-track and `--managed-only` daemons started from a managed npm installation can still resolve the launcher for one-click updates.

### 3. Pure `--managed-only` gateway wiring

- `packages/serve/src/managed-local-gateway.ts`:
  - Tags the HTTP/HTTPS listener with `tagListener(server, { kind: 'primary' })` so `createPrimaryRuntimeCredentialGate` explicitly binds to the primary listener.
  - Scopes `express.json({ limit: '16kb' })` (with a 400 JSON-parse error handler) strictly to `/daemon/update` so `mountManagedLocalWeb`'s raw-body HMAC proxy remains unaffected.
  - Registers `registerDaemonUpdateRoutes(app, { ..., isolated: true, mutate: createMutationGate({ tokenConfigured: true, requireAuth: true }) })` — process-global, primary-listener + primary runtime credential + mutation gate protected.
  - Holds `ensureManagedNpmVersionLease()` while running and cleans up staged updates (`app.locals.cleanupDaemonUpdate`) on ordinary shutdown.
  - Advertises `features: ['daemon_update']` on `/capabilities` when `restartForUpdate` is configured, and passes `localUpdateAvailable: true` into `mountManagedLocalWeb`.
- `packages/serve/src/managed-local-web.ts`:
  - Emits `localUpdateAvailable: true` in `/managed/boot` only when both `options.managedOnly` and `options.localUpdateAvailable` are true. External `--managed-web-config` (`managed-web-serve.ts`) never emits this field.

### 4. Web Shell UI for both modes

- `packages/web-shell/client/components/sidebar/UpdateControl.tsx`:
  - Adds optional `restartUnreachableCapMs?: number` (default `60_000`) and exports `MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS = 180_000`. Local Managed restarts include graceful Java/Harness shutdown, potential 53 MB JAR download, H2 pre-upgrade snapshot, Flyway migration, and Java cold boot.
- Dual-track `--managed`:
  - Reuses the existing `WebShellSidebar` `UpdateControl` and `DaemonStatusDialog` `DaemonUpdateStatusRow`, passing `MANAGED_LOCAL_RESTART_UNREACHABLE_CAP_MS` when `hasManagedAppMarker()` is true.
- Pure `--managed-only`:
  - `ManagedStandaloneApp.tsx` strictly validates optional boolean `localUpdateAvailable` from `/managed/boot` (ignoring URL query parameters, failing closed on non-boolean values).
  - When `state.localUpdateAvailable && !isDesktopShell()`, constructs a lightweight same-origin Bearer client over `/daemon/update`, `/daemon/update/prepare`, and `/daemon/update/restart` (type-only import from `@qwen-code/sdk/daemon`), provides `ManagedLocalUpdateContext` to `ManagedStandaloneSidebar` (rendering `UpdateControl` + dismissible error feedback in a zero-footprint `empty:hidden` footer slot that stays mounted across sidebar fold/unfold), and passes `<DaemonUpdateStatusRow>` via `updateSlot` into `ManagedLocalOpsCard`.
  - `ManagedStandaloneSidebar.tsx` and `ManagedLocalOpsCard.tsx` only consume the context / `ReactNode` slot and never import daemon modules, preserving `managed-host.tsx`'s zero-daemon boundary.

## Security & route ownership classification

| Route                         | Ownership scope | Auth & boundary                                                                                                          |
| :---------------------------- | :-------------- | :----------------------------------------------------------------------------------------------------------------------- |
| `GET /daemon/update`          | Process-global  | Primary listener + primary runtime bearer credential (rejects pairing/web-shell device tokens and secondary listeners)   |
| `POST /daemon/update/prepare` | Process-global  | Primary listener + primary runtime bearer credential + `createMutationGate` (same-origin / CORS) + empty JSON body check |
| `POST /daemon/update/restart` | Process-global  | Primary listener + primary runtime bearer credential + `createMutationGate` + empty JSON body check                      |

External `--managed-web-config` gateways never register `/daemon/update*` and never set `localUpdateAvailable: true` in `/managed/boot`.

## Acceptance criteria

1. `qwen serve --managed` (dual-track) advertises `daemon_update`, checks/prepares updates, and restarts the entire Managed Local stack in-place via `execve` without replaying `--reset-local-storage` or losing scrubbed DB env vars.
2. `qwen serve --managed --managed-only` mounts `/daemon/update*` behind primary bearer auth and mutation gate, advertises `localUpdateAvailable: true` in `/managed/boot`, renders `UpdateControl` in `ManagedStandaloneSidebar` (expanded and collapsed, zero footprint when up-to-date), and renders `DaemonUpdateStatusRow` inside `ManagedLocalOpsCard`.
3. Colocated complete bundles (`runtime.source === 'colocated'`) and explicit runtime overrides (`runtime.source === 'explicit'`) report `canInstall: false` with manual instructions instead of overwriting `standaloneDir`.
4. External `--managed-web-config` and embedded `managed-host` builds have zero `/daemon/update*` probes, zero daemon imports in `managed-host.tsx`, and unchanged `enableDeploymentUpgrade` behavior.
