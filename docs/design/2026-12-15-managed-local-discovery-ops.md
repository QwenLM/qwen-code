# Local Managed Agent Unified Discovery, Authenticated Ops Diagnostics, and Restart/Lease Visibility

[中文](2026-12-15-managed-local-discovery-ops.zh-CN.md)

- **Status:** Active
- **Date:** 2026-12-15
- **Scope:** Local `qwen serve --managed` dogfooding (Slice P3-1: discovery record metadata, authenticated local ops endpoints, WebShell local ops card)

## 1. Context & Problem

`qwen serve --managed` starts a fused local runtime consisting of three cooperating processes behind one authenticated loopback front door:

1. **Fused Daemon / WebShell Front Door** (`runQwenServe` with `managedLocalWeb`) on `127.0.0.1:<port>`
2. **Java Managed Agent Server** (`application-managed-local.yml`, embedded H2 database, durable local-process runtime broker, Actuator readiness) on a private loopback port
3. **Hosted Harness** (`qwen serve --profile hosted-harness`) writing `hosted-harness-health.json` under `<dataDir>/harness/`

Previously, running `qwen serve --managed` long-term lacked operational parity with the plain local daemon:

- **Discovery blindness:** `$QWEN_RUNTIME_DIR/daemon/daemon-<port>.json` did not indicate that the registered process is a local Managed front door or where its Managed data directory resides, and `qwen daemon restart` could mistakenly attempt to restart it as a plain daemon without `--managed`.
- **Opaque health & storage:** Operators had no authenticated HTTP endpoint or WebShell view to inspect Java control-plane readiness, Hosted Harness poll/drain health, `<dataDir>` disk & H2 database size, or surviving durable runtime workers.
- **Opaque restart/takeover window:** After restarting `qwen serve --managed`, durable local-process workers outlive the server restart while in-flight SQL writer leases (`qwen.managed-agent.session-store.writer-lease-duration`, default `60s`) settle before takeover. Operators had no visibility into the remaining lease takeover window or surviving worker count.
- **Unsafe/inconvenient log inspection:** Reading `<dataDir>/logs/{server,harness}.log` required shell access without centralized bounded tailing or credential redaction.

## 2. Goals & Non-Goals

### Goals

1. **Unified discovery record (`daemon-discovery.ts`):** Extend `DaemonDiscoveryRecord` with an optional, strictly validated `managedLocal` metadata object (`{ enabled: true, dataDirectory? }`) while preserving backward compatibility for all existing `qwen daemon` consumers and keeping cleanup on exit intact.
2. **Authenticated local ops endpoints (`managed-local-diagnostics.ts`):** Expose two strictly `process-global`, bearer-authenticated, primary-listener-only endpoints on the fused front door:
   - `GET /managed/local/ops/status`
   - `GET /managed/local/ops/logs?source=server|harness&tailLines=200`
3. **Defense-in-depth redaction and filesystem confinement:** Ensure no secrets ever leak in discovery files, status payloads, or log tails, and prevent symlink following, FIFO blocking, or path traversal on disk reads.
4. **WebShell local ops view (`ManagedLocalOpsCard.tsx`):** Surface Java readiness, Hosted Harness health, data/DB storage, surviving runtime workers, SQL writer lease takeover countdown, and on-demand sanitized tail logs inside the existing fused WebShell Daemon Status dialog with complete 5-locale (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) catalog parity.

### Non-Goals (Slice Boundaries)

- No changes to `managed-local-serve.ts` `tenantId` handling (Slice P1-1), `serve.ts` `--managed` CLI flags (Slice P1-2), `managed-local-runtime.ts` (Slice P1-3), `ManagedSessionsPage.tsx` (Slice P1-4), `V1__managed_schema.sql` (Slice P2-2), or V1–V4 sidebar/right-panel/trajectory/terminal surfaces (Slice P2-3).
- No remote/multi-tenant ops surface: standalone `qwen managed-web` (`managedOnly: true`) does **not** mount `/managed/local/ops/*`.
- No destructive lifecycle controls (no restart/kill mutations over HTTP in this slice); ops endpoints are strictly read-only.

## 3. Route Ownership & Access Control

Every new HTTP route is classified as **`process-global`**:

| Route                           | Scope / Ownership                                           | Auth & Listener Gate                                                                                                                   | Availability                                                                                                                                                      | Downstream Consumers                                       |
| ------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `GET /managed/local/ops/status` | `process-global` (single fused `qwen serve --managed` host) | Front-door `bearerAuth` + `listenerIdentityOf(req).kind === 'primary'` (`403 primary_listener_required` on secondary/remote listeners) | Mounted **only** when `deps.managedLocalWeb` is set on the fused daemon (`!managedOnly`); absent on plain `qwen serve` and standalone `managed-web-serve` (`404`) | WebShell `ManagedLocalOpsCard`, local operator CLI/scripts |
| `GET /managed/local/ops/logs`   | `process-global` (single fused `qwen serve --managed` host) | Front-door `bearerAuth` + `listenerIdentityOf(req).kind === 'primary'` (`403 primary_listener_required` on secondary/remote listeners) | Same as above                                                                                                                                                     | WebShell `ManagedLocalOpsCard`, local operator CLI/scripts |

Both routes set `Cache-Control: no-store`. Neither route accepts a workspace identifier or resolves workspace runtimes, so workspace-scoped fallback to the primary runtime cannot occur.

## 4. Sensitive Credential Redaction Boundary

### Secrets Covered

The following process-local Managed credentials **must never** appear in `daemon-<port>.json`, `/managed/boot`, `GET /managed/local/ops/status`, or `GET /managed/local/ops/logs`:

- `signingKey` (`QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY`, HMAC-SHA256 `X-Qwen-Signature`)
- `harnessToken` (`QWEN_MANAGED_AGENT_HARNESS_TOKEN`)
- `brokerToken` (`QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN`)
- `publicToken` (front-door `Authorization: Bearer` token)
- `runtimeCredentialKey` (`QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY`)
- `writerBindingKey` (`QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY`)

### Enforcement Layers

1. **Discovery record allowlist:** `DaemonDiscoveryRecord.managedLocal` allows **only** `{ enabled: true, dataDirectory?: string }`. `isValidRecord()` rejects any record containing extra keys under `managedLocal` or invalid/relative/NUL-bearing paths.
2. **Status response projection:**
   - Actuator health probing extracts only top-level `status` strings and component `status` strings (dropping arbitrary actuator `details` maps).
   - Durable worker records read from `<dataDir>/runtime/*.json` (which `LocalRuntimeStore` already persists without credentials) project only a 12-character `resourceId` prefix, `state`, `pid`, liveness boolean, `sameBoot`, and schema `version` — omitting raw `endpoint`, `identityDigest`, `hostId`, and filesystem recipes.
   - Error strings are bounded and passed through the credential redactor.
3. **Log tail redaction (`redactManagedLocalLogLine`):**
   - **Exact-literal scrubbing:** Every configured runtime secret (`signingKey`, `publicToken`, `harnessToken`, `brokerToken`, `writerBindingKey`, `runtimeCredentialKey`, plus URL-encoded forms) is replaced with `<redacted>` regardless of surrounding syntax.
   - **Pattern scrubbing:** Applies `@qwen-code/acp-bridge`'s `redactLogCredentials` plus Managed-specific rules for `X-Qwen-Signature`, `v1=<hex>`, `qwen-bearer.<ticket>`, key/value assignments (`signingKey`, `harnessToken`, `brokerToken`, `publicToken`, `runtimeCredentialKey`, `writerBindingKey`, `credential-key`, `binding-key`), and JSON-encoded Spring property secrets (`qwen.managed-agent.*key|token|secret|password`).
   - **Control-character stripping:** Strips C0/ESC control sequences (except `\t`) so logs cannot smuggle ANSI or terminal control escapes.

## 5. Component Designs

### 5.1 Unified Process Discovery (`daemon-discovery.ts`, `run-qwen-serve.ts`, `commands/daemon.ts`)

- Add `DaemonDiscoveryManagedLocal = { enabled: true; dataDirectory?: string }` as an optional property `managedLocal` on `DaemonDiscoveryRecord` (`v: 1`).
- In `run-qwen-serve.ts`, when `deps.managedLocalWeb` is set, include `managedLocal: { enabled: true, ...(dataDirectory ? { dataDirectory } : {}) }` in `writeDaemonDiscovery(...)`.
- Existing cleanup (`removeDiscoveryRecord()` in `handle.close()` and `process.once('exit', removeDiscoveryRecord)`) removes `daemon-<port>.json` on shutdown.
- Existing `qwen daemon` readers continue to parse `v: 1` records seamlessly.
- In `commands/daemon.ts`:
  - `buildDaemonRestartPlan()` detects `record.managedLocal?.enabled` and returns a clear operator error guiding them to stop via `qwen daemon stop --port <port>` and restart via `qwen serve --managed --port <port> [--managed-data-dir <dir>]` instead of launching an incompatible plain daemon.

### 5.2 Local Ops Diagnostics (`packages/cli/src/serve/managed-local-diagnostics.ts`)

#### `GET /managed/local/ops/status`

Aggregates five read-only diagnostic slices concurrently, failing open per section (degrading only the affected section rather than failing the whole response):

1. **Java Control Plane (`java`):** Fetches `${javaUrl}/actuator/health/readiness` with a 2 s timeout and `redirect: 'manual'`. Parses `status` and safe component statuses (`readinessState`, `db`, `harnessContract`). Also checks `javaPid` liveness when known.
2. **Hosted Harness (`harness`):** Reads `<dataDir>/harness/hosted-harness-health.json` with `O_NOFOLLOW` + regular-file check + 64 KiB cap. Reports `state`, `pollStatus`, `pid`, `pidAlive`, `instanceId`, `startedAt`, `lastPollAt`, `updatedAt`, and staleness (`> 60s` since `updatedAt` or dead PID).
3. **Storage (`storage`):** Walks `<dataDir>` with `lstat` (never following symlinks, bounded depth/entries) to compute `dataDirectoryBytes`, `databaseBytes` (`<dataDir>/database`), and `logsBytes` (`<dataDir>/logs`), and invokes `fs.promises.statfs(dataDirectory)` for `diskFreeBytes`, `diskTotalBytes`, and `diskUsedPercent`.
4. **Durable Runtime Workers (`workers`):** Scans `<dataDir>/runtime/*.json` (symlink-refused, 64 KiB/file cap, max 256 files) written by Java `LocalRuntimeStore`. Verifies process liveness using Linux `/proc/<pid>/stat` start-ticks comparison + non-zombie check when `started` uses `ticks:<n>` (preventing recycled-PID false positives), falling back to `isProcessAlive(pid)` elsewhere. Summarizes `total`, `alive`, `ready`, `retiring`, `retired`, `stale`, and up to 50 worker items.
5. **Graceful Restart & SQL Writer Lease Takeover (`takeover`):** Uses `startedAt` and `DEFAULT_SQL_WRITER_LEASE_DURATION_MS` (`60_000`, matching `qwen.managed-agent.session-store.writer-lease-duration: 60s`) to report:
   - `uptimeMs`, `writerLeaseDurationMs`, `leaseTakeoverRemainingMs`, `leaseTakeoverActive`
   - `phase: 'settling' | 'steady'`
   - `adoptableWorkers`: count of surviving alive durable workers ready for Broker adoption.
6. **Log Availability (`logs.sources`):** Safe `lstat` metadata (`available`, `sizeBytes`, `updatedAt`) for `server` and `harness`.

#### `GET /managed/local/ops/logs?source=server|harness&tailLines=200`

- **Source allowlist:** Only `'server'` (`logs/server.log`) and `'harness'` (`logs/harness.log`). Any other value returns `400 { error: 'invalid_log_source' }`.
- **Line bounds:** Default `200`, minimum `1`, maximum `1000`. Non-positive or non-integer values return `400 { error: 'invalid_tail_lines' }`.
- **Filesystem hardening:**
  - Verifies `<dataDir>` and `<dataDir>/logs` are non-symlink directories (`lstat`).
  - Opens log file with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (POSIX; fallback `lstat` + `(dev, ino)` match where `O_NOFOLLOW` is unavailable).
  - Verifies `fh.stat().isFile()` so symlinks (`403 log_symlink_refused`), FIFOs, sockets, and directories (`403 log_not_regular_file`) are rejected without blocking.
  - Always closes the descriptor via best-effort `fh.close().catch(() => {})` in `finally`.
- **Bounded read:** Reads at most `256 KiB` from the tail of the file, drops a leading partial line when starting mid-file, truncates lines > 4 KiB, strips control characters, and runs `redactManagedLocalLogLine` over every line.

### 5.3 WebShell Ops View (`ManagedLocalOpsCard.tsx`)

- New self-contained component `packages/web-shell/client/components/managed/ManagedLocalOpsCard.tsx` + dedicated CSS module `ManagedLocalOpsCard.module.css` + dedicated transcript-stubbed i18n catalog `managed-local-ops-messages.ts` / `.transcript-stub.ts` (all 5 locales: `en`, `zh-CN`, `zh-TW`, `ru`, `ar`), registered in `vite.lib.config.ts` and spread into all 5 locale bundles.
- Minimal integration in `DaemonStatusDialog.tsx` (Overview tab, rendered only when `managedLocalOpsEnabled` is true — defaulting to `hasManagedAppMarker()`, also passed from `App.tsx` when `managedAgentProvider` is active).
- Features:
  - Rolled-up health badge + manual refresh button
  - Java control-plane readiness & actuator component statuses + Hosted Harness state / `pollStatus` / PID
  - Storage metrics (Managed data directory, H2 database size, logs size, free disk space)
  - Durable runtime worker summary (`alive` / `ready` / `stale` / `retired`) + active SQL writer lease takeover countdown banner during the post-restart settling window
  - On-demand log drawer/section with source selector (`server.log` / `harness.log`), refresh button, copy button, truncation/redaction indicators, and bounded scrollable monospace viewer.

## 6. Acceptance Criteria

1. `qwen serve --managed` writes `managedLocal: { enabled: true, dataDirectory }` into `daemon-<port>.json` with zero secrets, and cleans it up on shutdown.
2. `qwen daemon restart` refuses to restart a `managedLocal` record as a plain daemon and prints the `qwen serve --managed` command.
3. `GET /managed/local/ops/status` and `GET /managed/local/ops/logs` reject unauthenticated requests (`401`) and secondary-listener requests (`403`), and are absent (`404`) when `managedLocalWeb` is not configured.
4. `GET /managed/local/ops/logs` rejects invalid `source` (`400`), invalid `tailLines` (`400`), symlink log targets (`403`), symlink `logs` directories (`403`), and non-regular files such as FIFOs (`403`), while scrubbing `signingKey`, `harnessToken`, `brokerToken`, `publicToken`, `runtimeCredentialKey`, `writerBindingKey`, `Bearer` tokens, and `X-Qwen-Signature` headers.
5. `ManagedLocalOpsCard` renders cleanly across locales (with full 5-locale catalog parity verified by `i18n.test.ts` and transcript stub parity) and displays live status, takeover countdown, and on-demand sanitized logs against a real authenticated HTTP server in Playwright Chromium.
6. All repository checks (`npm run build`, `npm run typecheck`, targeted CLI & Node 22 WebShell vitest suites, `ts-file-size-ratchet`, `check-test-file-size`, `check:serve-fast-path-bundle`) pass.
