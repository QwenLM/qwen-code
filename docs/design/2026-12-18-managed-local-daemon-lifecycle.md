# Managing Local Managed Agent Lifecycle with `qwen daemon` (OPS-1)

[English](2026-12-18-managed-local-daemon-lifecycle.md) | [简体中文](2026-12-18-managed-local-daemon-lifecycle.zh-CN.md)

- **Status:** Implemented (ships together with the [`--managed-only` mode](2026-12-18-managed-local-managed-only.md))
- **Date:** 2026-12-18
- **Scope:** `qwen daemon start|status|logs|stop|restart` lifecycle management and non-secret discovery metadata for local Managed Agent (`qwen serve --managed`)
- **Related Designs:** [Local Managed Agent Unified Discovery & Ops](2026-12-15-managed-local-discovery-ops.md), [Local Managed Serve](2026-10-20-managed-local-serve.md)

## 1. Context and Problem

`qwen serve --managed` runs a fused local runtime comprising three cooperating processes behind one authenticated front door:

1. **Front-door Daemon / WebShell** (`runQwenServe` with `managedLocalWeb`)
2. **Java Managed Agent Server** (embedded H2 or configured MySQL datasource, Actuator readiness)
3. **Hosted Harness** (`qwen serve --profile hosted-harness`)

While [Slice P3-1](2026-12-15-managed-local-discovery-ops.md) published a `managedLocal` marker into `$QWEN_RUNTIME_DIR/daemon/daemon-<port>.json`, `qwen daemon` still could not manage the full background lifecycle of a local Managed instance:

- **No background launch:** `qwen daemon start` had no `--managed` support; operators had to keep a foreground terminal open or hand-roll background wrappers.
- **No managed restart:** `qwen daemon restart` unconditionally refused records with `managedLocal.enabled === true`.
- **No replayable mode metadata:** Discovery records stored `dataDirectory` but omitted `approvalMode` (and had no forward-compatible `managedOnly` marker for OPS-2), so restart could not accurately preserve `--managed-approval-mode` or distinguish managed-only deployments.
- **Inadequate cold-start and graceful-stop timeouts:** Java + Flyway + Hosted Harness cold starts exceed the plain daemon's 30 s discovery/readiness window, and coordinated front-door + Harness + Spring graceful shutdown can exceed the plain daemon's 10 s stop window.
- **Loopback `--wait` deadlock without explicit token:** `qwen serve --managed` always sets `requireAuth: true` and falls back to `state.json`'s persisted `publicToken` on loopback. Polling `/daemon/status` without an explicit token returns HTTP `401`, which caused `waitForDaemonReady` to loop until timeout.
- **Single-source log tailing:** `qwen daemon logs` only read the front-door `daemon.log` and could not inspect `<dataDirectory>/logs/server.log` or `<dataDirectory>/logs/harness.log`.

## 2. Goals and Non-Goals

### Goals

1. **Non-secret discovery extensions:** Add optional `approvalMode?: 'default' | 'auto-edit'` and `managedOnly?: boolean` to `DaemonDiscoveryManagedLocal` with strict allowlist validation, forwarded from `managed-local-serve.ts` via `managed-local-web.ts` into `run-qwen-serve.ts`.
2. **Background launch (`qwen daemon start --managed`):** Support `--managed`, `--managed-data-dir`, `--managed-approval-mode`, and `--managed-only`, with upfront flag/auth validation, canonical `dataDirectory` conflict detection, extended cold-start timeouts (120 s), early-exit log diagnostics, and reliable `--wait` convergence on loopback with or without an explicit bearer token.
3. **Managed restart (`qwen daemon restart`):** Support restarting `managedLocal` daemons while preserving HTTPS refusal, `hostedBy` anti-suicide guard, non-loopback auth enforcement, flag override guards, exact replay of `dataDirectory`/`approvalMode`/`managedOnly`/`conversationsDir`/`scratchRoot`/`startupWorkspaces`, and SQL writer lease takeover notice.
4. **Graceful stop window (`qwen daemon stop`):** Extend the graceful SIGTERM exit window to 75 s for `managedLocal` daemons before recommending or applying `--force`, covering the front door plus both children stopped in sequence.
5. **Multi-source safe log inspection (`qwen daemon logs --source`):** Add `--source daemon|server|harness` (default `daemon`), enforcing containment and non-symlink regular-file checks on `<dataDirectory>/logs/{server,harness}.log` for both tailing and `--follow`.
6. **Status visibility (`qwen daemon status`):** Preserve `[managed-local]` for dual-path instances and surface `[managed-local:only]` when `managedOnly === true`, while emitting the full non-secret `managedLocal` object in `--json`.

### Non-Goals (Scope Boundaries)

- **No front-door redesign:** the lifecycle commands orchestrate the existing front doors and never change their route contracts. `packages/serve/src/support/commands/serve.ts`, `packages/serve/src/managed-local-frontdoor-options.ts`, `packages/serve/src/managed-local-diagnostics.ts`, and `packages/web-shell/**` are changed by the companion [`--managed-only` design](2026-12-18-managed-local-managed-only.md), which ships in the same change; `--managed-only` in `daemon start`/`restart`/`status` pairs with its `serve --managed --managed-only`.
- **No TLS restart automation:** Restarting an `https:` daemon remains refused because TLS certificate/key paths are intentionally not stored in discovery records.
- **No secret persistence in discovery:** Tokens, signing keys, database passwords, and environment variables are never written to `daemon-<port>.json`.

## 3. Discovery Record Schema and Passthrough

### 3.1 Non-Secret Extension (`packages/serve/src/daemon-discovery.ts`)

```ts
export type DaemonDiscoveryManagedLocalApprovalMode = 'default' | 'auto-edit';
export type DaemonDiscoveryManagedLocalDatabaseEngine = 'h2' | 'mysql';

export interface DaemonDiscoveryManagedLocal {
  enabled: true;
  dataDirectory?: string;
  approvalMode?: DaemonDiscoveryManagedLocalApprovalMode;
  managedOnly?: boolean;
  databaseEngine?: DaemonDiscoveryManagedLocalDatabaseEngine;
  databaseTarget?: string;
  databasePasswordProtected?: boolean;
}
```

`isValidManagedLocal` enforces a strict key allowlist (`enabled`, `dataDirectory`, `approvalMode`, `managedOnly`, `databaseEngine`, `databaseTarget`, `databasePasswordProtected`):

- `enabled` must be strictly `true`.
- `dataDirectory`, when present, must be a fully qualified path containing no NUL bytes.
- `approvalMode`, when present, must be `'default'` or `'auto-edit'` (`'yolo'` and arbitrary strings are rejected).
- `managedOnly`, when present, must be a `boolean`.
- `databaseEngine`, when present, must be `'h2'` or `'mysql'`.
- `databaseTarget` is required when `databaseEngine === 'mysql'` and forbidden otherwise; it must be a sanitized `mysql://` or `mysql+srv://` target with no whitespace/control characters, no `@` userinfo, no `?` query string, and no `#` fragment.
- `databasePasswordProtected`, when present, must be a boolean and is allowed only when `databaseEngine === 'mysql'`; the daemon writes `true` when the running instance resolved a non-empty password and never stores password material.
- Any unknown key (including `token`, `publicToken`, `signingKey`, `dbPassword`, etc.) marks the discovery file invalid.

Old v1 discovery records containing only `{ enabled: true }` or `{ enabled: true, dataDirectory }` remain valid without migration.

### 3.2 Passthrough Path

- `ManagedLocalWebOptions` (`packages/serve/src/managed-local-web.ts`) carries `approvalMode`, `dataDirectory`, `managedOnly`, and `localOps.{databaseEngine, databaseTarget, databasePasswordProtected}`.
- `runManagedLocalServe` (`packages/serve/src/managed-local-serve.ts`) passes the already-validated `approvalMode`, `databaseEngine`, sanitized `databaseTarget`, and non-secret password-presence flag into `managedLocalWeb`.
- Both `runQwenServe` (`packages/serve/src/run-qwen-serve.ts`) and `startManagedLocalGateway` (`packages/serve/src/managed-local-gateway.ts`) publish discovery metadata through the shared `buildDaemonDiscoveryManagedLocal` helper.

## 4. CLI Options and Validation Rules

### 4.1 `qwen daemon start`

| Option                       | Type    | Default | Validation & Semantics                                                                                                                                            |
| ---------------------------- | ------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--managed`                  | boolean | `false` | Launches `qwen serve --managed` detached in the background. Mutually exclusive with `--no-web`.                                                                   |
| `--managed-data-dir`         | string  | unset   | Requires `--managed`; single value only; trimmed non-empty; no NUL or `path.delimiter`; `~/` expanded and resolved to absolute.                                   |
| `--managed-approval-mode`    | string  | unset   | Requires `--managed`; single value only; validated as `'default'` or `'auto-edit'` before spawn (`'yolo'` rejected with guide).                                   |
| `--managed-only`             | boolean | `false` | Requires `--managed`. Rejects `--conversations-dir` and `--scratch-root`. Accepts repeatable explicit `--workspace` directories without importing cwd or history. |
| `--managed-db-url`           | string  | unset   | Requires `--managed`; single value only; validated fail-closed via `validateAndFormatMySqlJdbcUrl` before spawn.                                                  |
| `--managed-db-username`      | string  | unset   | Requires `--managed`; single value only; trimmed non-empty; no NUL bytes.                                                                                         |
| `--managed-db-password`      | string  | unset   | Requires `--managed`; single value only; mutually exclusive with `--managed-db-password-file`; emits stderr warning; passed to child via env rather than argv.    |
| `--managed-db-password-file` | string  | unset   | Requires `--managed`; single value only; trimmed non-empty; no NUL bytes; `~/` expanded and resolved to absolute against caller `cwd`; validated before spawning. |

Additional pre-spawn guards:

- **Pre-spawn database validation:** Under `--managed`, `handleStart` resolves the effective database configuration (`CLI > QWEN_MANAGED_LOCAL_DB_* > managed.database`) before spawning the detached child so partial credentials, missing usernames, unreadable/non-owner-only password files, or unset `passwordEnv` fail fast without creating a detached process. Relative `managed.database.passwordFile` paths resolve against the detached instance's working directory (the primary `--workspace` for dual-track, or the caller directory for `--managed-only`) in both this preflight check and the restart guard, matching the child process.
- **Duplicate `dataDirectory` guard:** Under `--managed`, resolve the target data directory (explicit `--managed-data-dir` or default `<Qwen home>/managed-local`) and canonicalize existing ancestor prefixes via `realpath`. If any live local `managedLocal` daemon already owns that canonical data directory, refuse startup immediately (even when `--port` is explicitly specified) and report the conflicting port instead of spawning a child that will fail on `.launcher.lock` / H2 exclusive lock.
- **Duplicate primary workspace guard:** Preserved for dual-path `--managed` (`!managedOnly`) when `--port` is omitted; skipped for `--managed-only`, which validates explicit Managed workspaces separately and has no legacy primary workspace.
- **Child command generation (`buildDaemonStartArgs`):** Under `managed: true`, emits `serve --managed --port <port> --hostname <hostname> --no-token-qr`, plus optional `--managed-data-dir`, `--managed-approval-mode`, `--managed-db-url`, `--managed-db-username`, `--managed-db-password-file` (never `--managed-db-password`), and either `--managed-only` (followed by any explicit `--workspace ...`) or `--conversations-dir`, an optional `--scratch-root` and `--workspace ...`. Never emits `--no-web` or redundant `--require-auth`. Every emitted flag is validated against `SUPPORTED_MANAGED_LOCAL_FLAGS`. Dash-prefixed values such as `--managed-db-username=-ops` are emitted as a single `--flag=value` argument so yargs replays them instead of treating the value as a new flag.
- **Child environment (`buildDaemonStartEnv` + `applyManagedDatabaseChildEnv`):** Preserves host `QWEN_MANAGED_LOCAL_DB_*` variables (resolving relative `QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE` against caller `cwd`), forwards any CLI `--managed-db-password` via `QWEN_MANAGED_LOCAL_DB_PASSWORD` while clearing superseded env password sources, and continues stripping parent session/worker attribution variables (`QWEN_CODE_MANAGED_RUNTIME`, `QWEN_CODE_AGENT_ID`, `QWEN_CODE_SESSION_ID`, etc.) and all `QWEN_CODE_PRIVATE_*` markers. When `--managed` launches on loopback without an explicit token, any inherited empty/whitespace `QWEN_SERVER_TOKEN` is deleted so `serve --managed` falls back cleanly to `state.json`.
- **Start output:** Human summary prints mode details (`managed-local` or `managed-local (managed-only)`, `approval`, `db=h2|mysql(<target>)`, `data`) and hints `qwen daemon logs --port <port> --source server|harness`. `--json` includes `managedLocal` when present on the published record and reports `managedOnlyWorkspaces` as `workspaces` for managed-only records (falling back to `workspaces` for older records).

### 4.2 `qwen daemon status`

- Table suffix: `[managed-local:only]` when `record.managedLocal?.managedOnly === true`, `[managed-local]` when `record.managedLocal?.enabled === true`. For managed-only records, the WORKSPACES column and JSON `workspaces` field show `managedOnlyWorkspaces` when recorded, falling back to `record.workspaces` for older records.
- `--detail` summary: includes `db=mysql(<target>)` or `db=h2` from `/managed/local/ops/status` `storage.databaseEngine` / `storage.databaseTarget` when present.
- JSON output: emits the full non-secret `record.managedLocal` object when present and omits the key for plain daemons.

### 4.3 `qwen daemon restart`

- **Preserved guards:** HTTPS refusal runs first; `hostedBy` parent-chain check refuses self-terminating restarts from inside the daemon before the stop leg runs; `rejectsToken` validates any supplied token against the running daemon before stopping.
- **Managed flag override guards:** `--no-web` and `--no-require-auth` are rejected for `managedLocal` records; `--managed-db-*` flags are accepted on `managedLocal` records and rejected for plain daemons.
- **Pre-stop database compatibility guard (`validateManagedLocalRestartDatabase`):** Before stopping a running `managedLocal` daemon, captures one read-only storage snapshot of the recorded `dataDirectory` through the shared bounded no-follow reader (`inspectManagedLocalStorageState`: absent path is allowed, symlinks, non-directories, non-regular or symlinked `storage-meta.json`, metadata whose file identity cannot be verified, and inspection errors are rejected, and oversized metadata is treated as corrupt), resolves the replacement database config (`--managed-db-* > QWEN_MANAGED_LOCAL_DB_* > managed.database`, whose shared resolver rejects NUL bytes in the final password before any process runs), and checks it against the daemon's bound engine/target from discovery metadata and that snapshot, passing the same snapshot synchronously into `checkManagedLocalMySqlRestartCompatibility` so there is only one canonicalization and one metadata read. Refuses before stopping if a MySQL daemon lacks MySQL configuration, targets a different catalog, is `databasePasswordProtected` but the replacement password is empty, if MySQL is inferred solely from disk (a pre-upgrade discovery record without database engine metadata) and the replacement password is empty without an explicitly configured password source (an explicit empty password remains allowed, as do passwordless-to-passwordless restarts of current records), if the live discovery and data directory disagree, if metadata is corrupt/missing its `databaseTarget`, if H2 database files or engine metadata are present, or if an H2 daemon would restart into MySQL.
- **Replay plan (`startArgs`):** Replays `daemon start --managed --port <port> --hostname <hostname> --wait`, appending `--managed-data-dir`, `--managed-approval-mode`, any supplied `--managed-db-url`/`--managed-db-username`/`--managed-db-password-file` (forwarding `--managed-db-password` via env only), and either `--managed-only` (replaying recorded `managedOnlyWorkspaces` as repeated `--workspace` flags and never falling back to internal `startupWorkspaces`; old records without it replay none with a notice) or `--conversations-dir`, `--scratch-root` when recorded and `startupWorkspaces`. Managed-only replay paths are revalidated after async token/database probes and before the stop leg.
- **Lease notice:** Prints a notice before stopping that continuing an active Managed Session after restart may wait for its previous SQL writer lease to expire (60 s default).
- **Persisted token sidecar safety:** If a `--save-token` sidecar existed on the old PID and the restart omits an explicit token on loopback (so the new instance falls back to `state.json`'s `publicToken`), `runDaemonRestart` does **not** re-write the stale sidecar token onto the new PID and emits a warning instead.

### 4.4 `qwen daemon logs --source daemon|server|harness`

- `--source` defaults to `daemon`, keeping existing front-door log behavior unchanged.
- `--source server` resolves `<dataDirectory>/logs/server.log`; `--source harness` resolves `<dataDirectory>/logs/harness.log`.
- Rejected with a clear error when the selected daemon is not `managedLocal` or lacks `managedLocal.dataDirectory`.
- Works with both `--lines` and `--follow`.

## 5. Authentication and Security Invariants

1. **Zero secrets in discovery:** Discovery records never store `publicToken`, `signingKey`, `harnessToken`, `brokerToken`, `writerBindingKey`, `runtimeCredentialKey`, or `QWEN_MANAGED_LOCAL_DB_*` credentials.
2. **Loopback vs. non-loopback auth symmetry:**
   - Under `--managed` on loopback (`127.0.0.1`, `::1`, `localhost`), omitting `--token` and `QWEN_SERVER_TOKEN` is allowed on both `daemon start` and `daemon restart` (even if `--require-auth` is passed on `start`), because `serve --managed` enforces `requireAuth: true` using `state.json`'s persisted `publicToken`. `--save-token` still requires an explicit token.
   - Under `--managed` on non-loopback binds (`0.0.0.0`, LAN IPs, `::`), both `daemon start` and `daemon restart` continue to require an explicit `--token` or `QWEN_SERVER_TOKEN`.
   - An explicit empty `--token ""` is rejected under `--managed`.
3. **Anti-suicide restart guard:** `runDaemonRestart` retains the `hostedBy(record.pid)` ancestor check for `managedLocal` daemons so a Managed WebShell terminal or agent tool cannot kill its own parent daemon mid-restart.
4. **Log file confinement and symlink defense:**
   - `resolveManagedLocalLogFile` validates with `lstat` that `<dataDirectory>` is a non-symlink directory, resolves its canonical `realpath`, validates with `lstat` that `<dataDirectory>/logs` is a non-symlink directory contained directly under `<realDataDir>`, maps `source` through a closed allowlist (`server -> server.log`, `harness -> harness.log`), verifies strict containment inside `realLogsDir`, and rejects symlinks or non-regular files via `lstat`.
   - `printTail` and `followFile` open managed log targets with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (where supported by the OS) and verify `fstat().isFile()`, eliminating TOCTOU symlink races and FIFO blocking. During `--follow`, each poll uses `lstat` and re-validates container invariants on rotation/reopen, terminating with an error if the target is replaced with a symlink or non-regular file.

## 6. Startup, Readiness, and Shutdown Timeout Strategy

### 6.1 Verified `managed-local-serve.ts` Startup Ordering

In `packages/serve/src/managed-local-serve.ts`, startup executes strictly in this order:

1. Validate front-door config, TLS files, workspaces, and runtime assets; open and lock `managed-local` state (`openManagedLocalState`).
2. Spawn Hosted Harness and Java Control Plane.
3. Wait for Java `/actuator/health/readiness` (`<= 120 s`).
4. Wait for Hosted Harness health file `state === 'ACCEPTING'` and `pollStatus === 'ok'` (`<= 120 s`).
5. Bootstrap the idempotent default Managed workspace via signed Java API (`POST /api/agent/web-shell/v1/workspaces/create`).
6. Start the fused front door (`runQwenServe`), which binds the HTTP listener, publishes `daemon-<port>.json`, and runs `startRuntime()` to mount the full `runtimeApp` (including pre-auth WebShell static assets at `GET /` and `/managed/*`).

### 6.2 Timeout Values and Early-Exit Handling

| Operation                     | Plain Daemon | Managed-Local Daemon | Rationale                                                   |
| ----------------------------- | ------------ | -------------------- | ----------------------------------------------------------- |
| Discovery publish wait        | 30 s         | 120 s                | Covers Java JVM boot + Flyway + Hosted Harness readiness    |
| `--wait` readiness wait       | 30 s         | 120 s                | Covers full runtime mount after discovery publish           |
| Graceful `daemon stop` window | 10 s         | 75 s                 | Covers front-door + sequential Harness & Java/H2 (2×35 s)   |
| Unwaited settle grace window  | 3 s          | 3 s                  | Catches immediate post-listen `startRuntime()` crashes fast |

If the detached child exits before publishing a discovery record, the discovery wait loop breaks immediately on `child.exitCode !== null || child.signalCode !== null`, reports the exit code/signal, and prints the trailing 40 lines of the startup log instead of waiting out the full 120 s timeout.

### 6.3 `--wait` Convergence Without Explicit Token

When `qwen daemon start --managed --wait` runs on loopback without `--token` / `QWEN_SERVER_TOKEN`:

1. `waitForDaemonReady` calls `fetchDaemonDetail(record, true, undefined)`, which receives HTTP `401` (`auth required; set QWEN_SERVER_TOKEN`) because `serve --managed` enforces `requireAuth: true` with `state.json`'s `publicToken`.
2. Rather than treating `401` as a timeout failure, when `record.managedLocal?.enabled === true` and no explicit token was supplied, `waitForDaemonReady` probes `GET /` (the pre-auth WebShell root).
   - While `bootstrapApp` is still starting `runtimeApp`, `GET /` falls into `bearerAuth` and returns `401`, so polling continues (preserving failure detection if `startRuntime()` crashes and the process exits).
   - Once `runtimeApp` mounts (and Java + Harness + default workspace were already verified before listen), `mountWebShellAssets` serves `GET /` pre-auth with HTTP `200`, converging immediately to ready (`{ status: 'ok', issues: [] }`).
3. When an explicit token **is** supplied, `waitForDaemonReady` authenticates `/daemon/status?detail=summary` directly; both front doors serve that route, so no secondary probe is needed. If a supplied explicit token receives `401`, it does **not** fall back to unauthenticated probing (fail-closed).

## 7. Risks and Trade-offs

- **SQL writer lease window on restart:** Restarting a `managedLocal` daemon does not clear existing durable worker leases; operators receive an explicit notice during `daemon restart` and can continue monitoring lease settling via WebShell local ops.
- **No automatic discovery of `state.json` token:** `daemon start` intentionally does not read `state.json` to extract `publicToken`, keeping credential access strictly confined to `managed-local-state.ts` and avoiding credential duplication in CLI orchestration code.

## 8. Validation Plan and Acceptance Criteria

### Automated Tests

1. `packages/serve/src/daemon-discovery.test.ts`: round-trip and strict validation of `managedLocal.approvalMode`, `managedLocal.managedOnly`, and `managedOnlyWorkspaces`, rejecting `'yolo'`, non-boolean `managedOnly`, invalid paths, and secret keys.
2. `packages/serve/src/managed-local-serve.test.ts`: verify `approvalMode` is passed through `managedLocalWeb` to `runQwenServe`.
3. `packages/serve/src/managed-local-discovery-lifecycle.test.ts`: verify `runQwenServe` publishes `approvalMode` and `managedOnly` to `daemon-<port>.json` with zero secrets and cleans up on close.
4. `packages/serve/src/support/commands/daemon.test.ts`, `packages/serve/src/support/commands/daemon-managed.test.ts`, and `packages/serve/src/support/commands/daemon.managed.test.ts`:
   - Flag validation matrix (`--managed-data-dir`, `--managed-approval-mode`, `--managed-only`, `--no-web`, duplicates, invalid values).
   - Auth matrix (loopback no-token, loopback `--require-auth`, `--save-token`, non-loopback).
   - Canonical `dataDirectory` conflict detection (default and explicit, even with `--port`, symlinked parents).
   - `buildDaemonStartArgs` verified against `SUPPORTED_MANAGED_LOCAL_FLAGS`, including `managedOnly` with repeated explicit `--workspace` values and no implicit cwd import.
   - `buildDaemonStartEnv` preserving `QWEN_MANAGED_LOCAL_DB_*` while stripping session/private env vars.
   - `handleStart` early child exit diagnostic tail, `--wait` loopback no-token `401 -> GET / 200` convergence, `--json` and summary output.
   - `daemon status` `[managed-local]` and `[managed-local:only]` markers, JSON output, and explicit `managedOnlyWorkspaces` reporting.
   - `daemon restart` for `managedLocal` (loopback no-token, token verification via `rejectsToken`, non-loopback rejection, HTTPS refusal, `hostedBy` refusal, `--no-web`/`--no-require-auth` refusal, full flag replay including `managedOnly`, `managedOnlyWorkspaces` pre-stop validation and old-record notice, lease notice, stale persisted token guard).
   - `daemon logs --source daemon|server|harness` (valid tail, missing file, non-managed refusal, symlink refusal on `dataDirectory`/`logs`/`server.log`/`harness.log`, `--follow` symlink-swap refusal).
   - `daemon stop` 75 s graceful timeout selection for `managedLocal`, pinned against the per-child stop grace so the budget cannot silently drop below the sequential two-child worst case.

### Repository Verification Gates

- `npm run build`
- `npm run typecheck`
- Targeted vitest runs for all modified/added test suites
- `npm run lint` (ESLint + Oxlint) and Prettier check
- `node scripts/ts-file-size-ratchet.mjs` check on touched files
- At least two consecutive clean full-diff self-audit passes per `AGENTS.md`
