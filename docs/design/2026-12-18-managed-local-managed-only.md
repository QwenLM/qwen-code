# Managed Local Pure Mode (`qwen serve --managed --managed-only`)

[English](2026-12-18-managed-local-managed-only.md) | [简体中文](2026-12-18-managed-local-managed-only.zh-CN.md)

Status: Implemented
Date: 2026-12-18

## Problem and motivation

`qwen serve --managed` starts the private loopback Java Managed Agent control plane, embedded Runtime Broker, and pull-mode Hosted Harness, then fronts them with a fused `runQwenServe` Node Local Daemon (`docs/design/2026-10-20-managed-local-serve.md`, `docs/design/2026-12-15-managed-local-frontdoor-parity.md`).

For operators who want Managed Local to fully replace the legacy Node Daemon rather than run side by side, the fused dual-track architecture carries unnecessary runtime cost and mental overhead:

1. **Redundant legacy Node Daemon footprint**: `runQwenServe` boots a full `WorkspaceRegistry`, loads `~/.qwen/daemon/workspaces/<hash>.json`, scans `~/.qwen/projects` JSONL transcripts, initializes the legacy ACP bridge and workspace services, and mounts the legacy daemon API surface alongside Managed routes.
2. **Dual-track UX and operational ambiguity**: WebShell renders both Local Daemon and Managed sections with asymmetric data visibility (Local reads `~/.qwen/projects`; Managed uses embedded H2 and isolated `worker-home/`), and operators must reason about legacy daemon tuning flags (`--workspace`, `--max-sessions`, `--event-ring-*`, etc.) that do not govern Managed sessions.
3. **No local-only pure Managed mode**: The existing `--managed-web-config` gateway (`managed-web-serve.ts`) is pure Managed (`managedOnly: true`), but it is an external deployment front door that expects an externally managed Java service and intentionally never mounts local diagnostics (`/managed/local/ops/*`).

## Goals and non-goals

### Goals

1. Add `--managed-only` (requires `--managed`) to run Managed Local with a lightweight, dedicated local Managed Web gateway (`packages/serve/src/managed-local-gateway.ts`) without calling `runQwenServe`, building `WorkspaceRegistry`, starting legacy ACP bridge workers, or scanning `~/.qwen/projects`.
2. Fail closed on invalid option combinations: reject `--managed-only` without `--managed`, and reject all legacy Local Daemon flags when `--managed-only` is enabled while preserving network, TLS, auth, CORS, UI, and Managed Local options.
3. Preserve all Managed Local security invariants (mandatory bearer auth, strictly loopback Java/Harness/Broker, TLS support, Host allowlist on loopback binds, scheme-aware Origin/CORS and WebSocket CSWSH enforcement) while ensuring `--managed-web-config` continues to never expose `/managed/local/ops/*`.
4. Maintain compatibility with `qwen daemon` discovery and health/status probes (`/health`, `/daemon/status`, `$QWEN_RUNTIME_DIR/daemon/daemon-<port>.json` with `managedLocal.managedOnly: true`).
5. Expose a restrained, low-footprint local service status entry in WebShell's pure Managed sidebar when `/managed/boot` advertises `localOpsAvailable: true`, opening the existing `ManagedLocalOpsCard` inside a shared `Dialog` primitive, while keeping external `--managed-web-config` UI completely unchanged.

### Non-goals

- Changing the default dual-track behavior of `qwen serve --managed` (without `--managed-only`).
- Redesigning the `qwen daemon` lifecycle commands or the dual-track front door. `packages/serve/src/support/commands/daemon.ts` and `packages/serve/src/run-qwen-serve.ts` are changed by the companion [`qwen daemon` lifecycle design](2026-12-18-managed-local-daemon-lifecycle.md), which ships in the same change; this mode only adds the discovery marker and options those commands replay.
- Changing Java control plane persistence (H2 / external DB), Hosted Harness lifecycle, or Managed Local runtime resolution.
- Importing legacy `~/.qwen/projects` JSONL sessions into Managed H2.

## Design

### 1. CLI option and fail-closed flag validation

- `packages/serve/src/types.ts` adds `'managed-only'?: boolean` to `ServeArgs`.
- `packages/serve/src/support/commands/serve.ts` registers `--managed-only` (boolean, default `false`) and rejects `--managed-only` without `--managed` immediately with `qwen serve: --managed-only requires --managed.`.
- `packages/serve/src/fast-path.ts` falls back to full yargs parsing for any flag outside its narrow fast-path allowlist, so `--managed --managed-only` routes directly to `serveCommand` without pulling heavy modules into the fast-path closure.
- `packages/serve/src/managed-local-frontdoor-options.ts`:
  - Adds `--managed-only` to `SUPPORTED_MANAGED_LOCAL_FLAGS` and `managedOnly?: boolean` to `ManagedLocalServeOptions`.
  - Defines `SUPPORTED_MANAGED_ONLY_FLAGS`: `--managed`, `--managed-only`, `--managed-data-dir`, `--managed-approval-mode`, `--reset-local-storage`, `--no-reset-local-storage`, `--managed-db-url`, `--managed-db-username`, `--managed-db-password`, `--managed-db-password-file`, `--port`, `--hostname`, `--tls-cert`, `--tls-key`, `--allow-origin`, `--token`, `--require-auth`, `--web`, `--open`, `--no-open`, `--open-with-auth`, `--no-open-with-auth`, `--token-qr`, `--no-token-qr`, `--channel`, `--workspace`.
  - When `--managed-only` is enabled, both raw CLI flag validation (`validateManagedLocalFlags`) and programmatic/argv validation (`buildManagedLocalServeOptionsFromArgv`, `validateManagedLocalFrontDoorConfig`) fail closed on legacy Local Daemon flags (`--conversations-dir`, `--scratch-root`, `--openai-logging-dir`, `--http-bridge`, `--max-sessions`, `--max-total-sessions`, `--max-sessions-per-child`, `--max-pending-prompts-per-session`, `--max-connections`, `--max-sse-connections`, `--event-ring-*`, `--compacted-replay-max-bytes`, `--max-journal-*`, `--load-admission` / `--no-load-admission`, `--mcp-client-budget`, `--mcp-budget-mode`, `--memory-budget-mb`, `--memory-pressure-mode`, `--child-heap-mode`, `--prompt-deadline-ms`, `--writer-idle-timeout-ms`, `--channel-idle-timeout-ms`, `--idle-acp-reclaim-after-ms`, `--initialize-timeout-ms`, `--session-restore-timeout-ms`, `--session-reap-interval-ms`, `--session-idle-timeout-ms`, `--session-prompt-settled-close-grace-ms`, `--permission-response-timeout-ms`, `--rate-limit*`), stating clearly that `--managed-only` does not start the legacy Local Daemon. Repeatable explicit `--workspace` directories are supported: paths are canonicalized, validated for leading/trailing whitespace, ambiguous symlink/`..` resolution and final symlinks, deduplicated and rejected when nested; omitting the flag does not import the launch directory or history.

### 2. Lightweight pure Managed local gateway (`managed-local-gateway.ts`)

When `options.managedOnly === true`, `runManagedLocalServe` validates explicit `--workspace` entries with the Managed-only rules above, skips legacy `runQwenServe`, and calls `startManagedLocalGateway(...)` with the canonical explicit paths as `managedOnlyWorkspaces`. Startup stdout prints `Mode: managed-only (no legacy local daemon)`.

#### Middleware chain

1. `app.disable('x-powered-by')`
2. `installSelfOriginStripMiddleware(app, getPort, hostname)` — strips same-origin `Origin` on loopback binds.
3. `hostAllowlist(hostname, getPort)` — enforces DNS-rebinding defense on loopback binds.
4. `installRemoteSelfOriginMiddleware(app, hostname, token)` — scheme-aware self-origin stripping on authenticated non-loopback binds (`TLSSocket` -> `https`, plain socket -> `http`).
5. `allowOriginCors(parseAllowOriginPatterns(allowOrigins), { includeAcpHeaders: true })`
6. Public WebShell static assets and document navigation (`mountWebShellAssets(assets, webShellDir, webShellFrameAncestors, false, true)`), admitted for `GET`/`HEAD` requests — `mountWebShellAssets` serves `/`, `/index.html`, `/assets/*`, `WEB_SHELL_PWA_ASSETS`, and document-navigation-only `WEB_SHELL_PAGE_PATHS` / `/session/:id` while forwarding JSON API fetches, writes, and unknown paths to `bearerAuth`.
7. Pre-auth `/mcp-app-sandbox` (lazily mounted via `mountLazyRoutes` + `mountMcpAppSandbox`, matching `createServeApp`, and torn down via `await mcpAppSandboxHandle.stop()` on `close()`).
8. Global `bearerAuth(token)` — mandatory for all API routes; empty tokens are rejected at startup.

#### Route ownership classification

Every route mounted by `managed-local-gateway.ts` is **`process-global`** (there is no legacy Node `WorkspaceRegistry` or per-workspace legacy runtime in this process; all Managed workspace isolation happens inside the loopback Java control plane and isolated Runtime Broker workers):

| Route / Upgrade                                                                                                                      | Ownership Scope  | Auth / Gate                                                                          | Purpose                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`/`HEAD` WebShell static assets & document routes (`/`, `/index.html`, `/assets/*`, PWA, `WEB_SHELL_PAGE_PATHS`, `/session/:id`) | `process-global` | Host + CORS (pre-auth static/document nav; JSON/POST/unknown fall through to Bearer) | Serves WebShell SPA with `<meta name="qwen-managed-app" content="true">`.                                                                                                                                                                                                                                                                          |
| `GET /mcp-app-sandbox`                                                                                                               | `process-global` | Host + CORS + `allowOriginMatches`/same-origin `hostOrigin` check (pre-auth)         | Lazily mounted MCP App iframe sandbox redirect/document proxy matching `createServeApp`; torn down via `await mcpAppSandboxHandle.stop()` on `close()`.                                                                                                                                                                                            |
| `GET /health`                                                                                                                        | `process-global` | Bearer auth                                                                          | Liveness probe compatible with `qwen daemon status` (`probeHealth`). Returns `{ status: 'ok' }`.                                                                                                                                                                                                                                                   |
| `GET /capabilities`                                                                                                                  | `process-global` | Bearer auth                                                                          | Gateway capability summary `{ mode: 'managed', managedOnly: true }`.                                                                                                                                                                                                                                                                               |
| `GET /daemon/status`                                                                                                                 | `process-global` | Bearer auth                                                                          | Lightweight read-only `v: 1` contract (`{ v: 1, status: 'ok', daemon: { qwenCodeVersion, uptimeMs }, issues: [] }`) compatible with `summarizeDaemonStatus` and `waitForDaemonReady`.                                                                                                                                                              |
| `/image-proxy`                                                                                                                       | `process-global` | Bearer auth                                                                          | Lazily mounted via `mountLazyRoutes` reusing `registerImageProxyRoutes`.                                                                                                                                                                                                                                                                           |
| `/managed/boot`, `/managed/local-assets`, `/acp`, `/api/agent/web-shell/v1/**`, artifact content                                     | `process-global` | Bearer auth + signed upstream headers                                                | Mounted via `mountManagedLocalWeb(app, { ...managedLocalWeb, managedOnly: true })`. Maps Managed ACP directly onto `/acp`. Local assets bridge operates in `worker-home` mode for host `~/.qwen/` user skills/MCP/hooks and fails closed (`403 untrusted_workspace`) if `skillTarget=workspace` is requested without a trusted workspace resolver. |
| `GET /managed/local/ops/status`, `GET /managed/local/ops/logs`                                                                       | `process-global` | Bearer auth + ownership gate (`localOps && dataDirectory`)                           | Mounted via `mountManagedLocalDiagnostics(app, managedWebOptions)`. Returns read-only Java/Harness/H2/worker diagnostics and redacted logs.                                                                                                                                                                                                        |
| Fallback `*`                                                                                                                         | `process-global` | Bearer auth                                                                          | Always returns JSON `404 { error: 'not_found' }`; legacy daemon endpoints never exist.                                                                                                                                                                                                                                                             |
| `WS /acp` and `WS /api/agent/web-shell/v1/sessions/:id/terminal`                                                                     | `process-global` | Loopback Host allowlist + CSWSH Origin check + Java single-use ticket subprotocol    | Forwarded to loopback Java via `forwardManagedAcpUpgrade` / `forwardManagedTerminalUpgrade`, with all upgraded sockets tracked and destroyed on `close()`.                                                                                                                                                                                         |

#### TLS, port retry, and quickstart QR

- When `tlsCert` and `tlsKey` are provided, `loadServingTlsFiles` reads and validates the certificate/key pair before spawning Java/Harness, and the gateway serves HTTPS (`https.createServer`).
- Port binding mirrors `runQwenServe`: bracketed IPv6 literals such as `[::1]` are normalized via `normalizeServeListenHostname` before calling `server.listen`, `port === 0` binds an ephemeral kernel port once, and non-zero ports retry up to 20 adjacent ports (`<= 65535`) on `EADDRINUSE` and fail immediately on any other bind error.
- `--token-qr` / `--no-token-qr` are wired to `tokenQrNoEffectReason` and `printRemoteQuickstart` so non-loopback binds honor operator QR policy identically to `qwen serve`.

#### Discovery record compatibility

- `DaemonDiscoveryManagedLocal` in `packages/serve/src/daemon-discovery.ts` adds optional `managedOnly?: boolean`, validated strictly as boolean in `isValidManagedLocal` (preserving the strict key allowlist that forbids secret fields). `DaemonDiscoveryRecord` also accepts optional `managedOnlyWorkspaces?: string[]` (validated absolute directory paths), separate from the internal storage root; older records without it replay no explicit Managed directories.
- Once listening, the gateway publishes `$QWEN_RUNTIME_DIR/daemon/daemon-<port>.json` with `v: DAEMON_DISCOVERY_VERSION`, `pid`, `port`, `hostname`, `url`, `workspaces: [workspacesRoot]`, `startupWorkspaces: [workspacesRoot]`, `managedOnlyWorkspaces: <canonical explicit directories>`, `primaryWorkspace: workspacesRoot`, `startedAt`, `auth: 'bearer'`, `web: true`, `requireAuth: true`, `logPath: path.join(dataDirectory, 'logs', 'server.log')`, `pidNamespace: currentPidNamespace()`, and `managedLocal: { enabled: true, dataDirectory, managedOnly: true }`.
- Both `close()` and a `process.once('exit', ...)` handler remove the discovery file via `removeDaemonDiscovery(actualPort, { expectedPid: process.pid })`.

### 3. Diagnostics ownership gate and `/managed/boot` capability flag

- `mountManagedLocalDiagnostics` in `packages/serve/src/managed-local-diagnostics.ts` previously returned early on `if (options.managedOnly)`. It is updated to gate purely on real ownership: `if (!options.localOps || !options.dataDirectory) return;`.
  - External standalone gateway (`--managed-web-config` / `managed-web-serve.ts`) provides neither `localOps` nor `dataDirectory`, so `/managed/local/ops/*` remains **never mounted** (HTTP 404).
  - Local `--managed --managed-only` provides both `localOps` and `dataDirectory`, so diagnostics mount normally behind bearer auth.
- `mountManagedLocalWeb` in `packages/serve/src/managed-local-web.ts` adds `localOpsAvailable: true` to `/managed/boot` **only** when both `options.localOps` and `options.dataDirectory` are present. External `--managed-web-config` omits this field completely.

### 4. Security invariants

1. **Mandatory front-door bearer auth**: No unauthenticated API mode exists; blank tokens are rejected before binding.
2. **Loopback private backend**: Java control plane, Runtime Broker, and pull-mode Hosted Harness stay strictly bound to `127.0.0.1` with private credentials that never leave the gateway.
3. **Header sanitization & signing**: All proxied `/acp` and `/api/agent/web-shell/v1/**` HTTP and WebSocket upgrades strip caller `Authorization`, `Cookie`, and `X-Qwen-*` headers and authenticate upstream with `signingKey` or Java single-use ticket subprotocols.
4. **CSWSH & DNS-rebinding defense**: HTTP requests pass `hostAllowlist` + scheme-aware self-origin stripping + `allowOriginCors`; WebSocket upgrades enforce loopback `Host` allowlist and strict `Origin` matching (explicit `--allow-origin`, scheme-matched self-origin, or loopback same-port alias; wildcard `*` and `Origin: null` are denied on WebSocket upgrades).
5. **External gateway isolation**: `--managed-web-config` never receives `localOps` or `dataDirectory`, never mounts `/managed/local/ops/*`, never sets `localOpsAvailable`, and renders no local service button in WebShell.

### 5. WebShell pure Managed local ops entry

- `ManagedStandaloneApp.tsx`:
  - Strictly validates optional `localOpsAvailable` in `/managed/boot` (if present, must be boolean).
  - When `boot.managedOnly && boot.localOpsAvailable`, provides `ManagedLocalOpsContext` around `<ManagedGatewaySurface />` with a render callback for `<ManagedLocalOpsCard request={localOpsRequest} standalone />`, where `localOpsRequest` issues same-origin `fetch(..., { cache: 'no-store', redirect: 'error' })` with the active standalone bearer token.
  - When `localOpsAvailable` is absent or `false` (`--managed-web-config`), passes `undefined` so external gateway UI is unchanged.
- `ManagedLocalOpsCard.tsx`:
  - Separates the daemon-context wrapper (`useWorkspace`) from the pure request-driven view so passing an explicit `request` prop never calls `useWorkspace()` and works cleanly outside `DaemonWorkspaceProvider`, while keeping `<ManagedLocalOpsCard refreshKey={...} />` in `DaemonStatusDialog` unchanged.
  - When `standalone` is enabled (pure Managed modal), provides feature parity with the fused `DaemonStatusDialog`: 5-second live auto-refresh with Pause/Resume and `document.hidden` suppression, a top-level derived Issues summary reusing `deriveManagedLocalOpsIssues`, and a `Copy diagnostics` button reusing `formatManagedLocalOpsExportLines` + `redactDiagnosticText`.
- CLI parity (`qwen daemon status --detail` / `--detail --json`):
  - For running instances with `managedLocal.enabled === true`, concurrently queries `GET /managed/local/ops/status` under the same verified-listener bearer-token gate and 128 KiB response cap, printing a concise sanitized Managed runtime summary line (control-plane workload, JVM heap, DB pool pressure, stack RSS, durable workers, takeover phase) and exposing `managedOps` in `--json` output (404 degrades silently on older runtimes).
- `ManagedStandaloneSidebar.tsx`:
  - Consumes `ManagedLocalOpsContext` without importing `ManagedLocalOpsCard` or any daemon module, preserving the `managed-host.tsx` zero-daemon-dependency boundary verified by `chat-core/boundary.test.ts`.
  - Renders a compact icon button (`ActivityIcon`, ghost icon button) in the sidebar action row (and folded rail footer) only when a slot is provided, opening a shared `Dialog` (`packages/web-shell/client/components/ui/dialog.tsx`, using `useWebShellPortalRoot()` and `React.forwardRef` for React 18/19).
  - On mobile compact view, closes the drawer before opening the dialog so `inert` overlays do not collide.
- Localization:
  - Adds `managedLocalOps.openDialogButton` and `managedLocalOps.dialogDescription` across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) in `managed-local-ops-messages.ts`; because `vite.lib.config.ts` aliases the module to the empty `managed-local-ops-messages.transcript-stub.ts` in `--mode transcript`, exported `web-templates` document bundle size grows by 0 bytes.

## Verification plan

1. **CLI unit & real-socket transport tests**:
   - `managed-local-gateway.test.ts`: real HTTP + self-signed HTTPS servers, bearer auth enforcement, `/health`, `/capabilities`, `/daemon/status` (`summarizeDaemonStatus` + `isDaemonReady`), `/managed/boot` (`managedOnly: true`, `localOpsAvailable: true`), `/acp` HTTP/WS proxy, terminal WS proxy, loopback Host & Origin CSWSH rejections, `/managed/local/ops/status` & `/managed/local/ops/logs`, legacy daemon 404 isolation, port-in-use retry, discovery file creation and cleanup on `close()`.
   - `managed-local-frontdoor-options.test.ts`: allowed `--managed-only` flags and fail-closed rejection of legacy Local Daemon flags across both raw args and programmatic options.
   - `managed-local-diagnostics.test.ts`: external `managedOnly` without `localOps`/`dataDirectory` returns 404; local `managedOnly` with `localOps` & `dataDirectory` mounts and serves diagnostics.
   - `managed-local-serve.test.ts`: `managedOnly: true` invokes `startManagedLocalGateway`, prints `Mode: managed-only (no legacy local daemon)`, validates/forwards explicit `--workspace` directories without importing cwd, preserves startup-interrupt admission checks, and never calls `runQwenServe`.
   - `serve.test.ts`: standalone `--managed-only` without `--managed` fails closed before dispatch.
   - `daemon-discovery.test.ts`: `managedLocal.managedOnly` validation and round-trip.
   - `managed-local-web.test.ts`: `/managed/boot` `localOpsAvailable` presence/omission.
2. **WebShell unit & boundary tests**:
   - `ManagedStandaloneApp.test.tsx` & `ManagedStandaloneSidebar.test.tsx`: `localOpsAvailable: true` shows the sidebar button and opens `ManagedLocalOpsCard` inside the portal Dialog; omitted/`false` hides it completely; invalid non-boolean `localOpsAvailable` fails closed.
   - `ManagedLocalOpsCard.test.tsx`, `managed-local-ops-messages.test.ts`, `i18n.test.ts`, `chat-core/boundary.test.ts`, `sidebar-core/boundary.test.ts`.
3. **Repo gates**:
   - `npm run build && npm run typecheck`
   - `node scripts/check-serve-boundary.mjs`
   - `npm run bundle` + `node scripts/check-serve-fast-path-bundle.js`
   - `packages/web-templates` export-html bundle size check
   - `npm run lint` and Prettier formatting check on all changed files.
