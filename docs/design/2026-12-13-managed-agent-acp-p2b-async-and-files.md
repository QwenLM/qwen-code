# Managed Agent `/acp` P2-b Alignment: Non-Blocking Async Control Completion, Side-Queries, User Shell & Workspace File Extensions

[English](2026-12-13-managed-agent-acp-p2b-async-and-files.md) | [简体中文](2026-12-13-managed-agent-acp-p2b-async-and-files.zh-CN.md)

**Status**: Implemented (verified locally on H2, disposable MySQL 8.4.13, Checkstyle, SpotBugs, and OpenAPI contract checks; full CI gates pending)
**Date**: 2026-12-13
**Tracking Issue**: [#19386](https://github.com/QwenLM/qwen-code/issues/19386)
**Builds On**: P0 ([#19391](https://github.com/QwenLM/qwen-code/pull/19391)), P1 ([#19396](https://github.com/QwenLM/qwen-code/pull/19396)), P1 Follow-up / SDK Interop ([#19480](https://github.com/QwenLM/qwen-code/pull/19480)), P2-a ([#19543](https://github.com/QwenLM/qwen-code/pull/19543))

## Problem Statement

After P2-a (#19543), Managed Agent Server's `/acp` endpoint advertises `agentCapabilities._meta.qwen.methods` and implements 12 synchronous, SQL-backed `_qwen/*` session and health methods. However, two structural gaps remain before higher-level Daemon SDK operations work over `/acp`:

1. **Head-of-line blocking on `ma_acp_control_request`**: `serveControlStream` currently emits `CONTROL` replies strictly in `row.id` order (`row.id * 1_000_000 + 999_999`), breaks on the first `PENDING` row, enforces a single-pending `CONTROL` gate (except `session/permission`), and expires pending rows after `ADMITTING_STALE_MILLIS = 15s`. Long-running control-stream RPCs — specifically LLM side-queries (`_qwen/session/btw`, `_qwen/session/recap`, up to 300 s) and direct user shell commands (`_qwen/session/shell`, up to 55 s execution + 30 s settle) — cannot run through this FIFO path without blocking every other control RPC on the connection and tripping the 15 s stale timeout.
2. **Missing bridged `_qwen/*` methods already backed by MA services**: Managed Agent Server already provides durable `ManagedSideQueryService` (`btw` / `recap`), optional `WorkspaceUserShellService` (`!cmd` user shell when Runtime Broker is enabled), and `WorkspaceFileStore` (read-only workspace directory listing and UTF-8 text file reads), none of which are exposed on `/acp`.

## Goals

1. Introduce **stateless, multi-replica, non-blocking out-of-order completion** on the ACP Control stream while keeping SSE `Last-Event-ID` strictly monotonic across synchronous replies, out-of-order async replies, and multi-frame `session/load` history replays.
2. Bridge **3 async session extensions** onto `/acp` (HTTP/SSE + WebSocket): `_qwen/session/btw`, `_qwen/session/recap`, and conditionally advertised `_qwen/session/shell`.
3. Bridge **2 read-only workspace file extensions** onto `/acp` (HTTP/SSE + WebSocket): `_qwen/file/list` and `_qwen/file/read` over Managed Agent's virtual workspace path format (`/workspaces/<workspaceId>[/<rel>]`).
4. Preserve all Managed Agent authorization boundaries, tenant/actor isolation, idempotency guarantees, and stateless replica takeover semantics.

## Scope Boundaries

### In Scope (P2-b)

| Method                | Mode  | Header Policy (`Acp-Session-Id`) | Backing MA Service                                                      | Advertisement |
| --------------------- | ----- | -------------------------------- | ----------------------------------------------------------------------- | ------------- |
| `_qwen/session/btw`   | Async | Optional (cross-checked)         | `ManagedSideQueryService` (`kind = "btw"`, `trigger = "manual"`)        | Always        |
| `_qwen/session/recap` | Async | Optional (cross-checked)         | `ManagedSideQueryService` (`kind = "recap"`, `trigger = "manual"`)      | Always        |
| `_qwen/session/shell` | Async | Optional (cross-checked)         | Optional `WorkspaceUserShellService` (requires open connection binding) | Conditional   |
| `_qwen/file/list`     | Sync  | Forbidden                        | `WorkspaceFileStore.query`                                              | Always        |
| `_qwen/file/read`     | Sync  | Forbidden                        | `WorkspaceFileStore.read`                                               | Always        |

### Out of Scope (Deferred to P2-c / Future Phases)

- **Client-MCP / client-files transport convergence** (`mcp_register` / `mcp_message` / `mcp_unregister` on `/acp` WS) and **WebShell `ManagedAcpConversation`** capability enablement.
- **Mutating / extended file endpoints** (`_qwen/file/read_bytes`, `_qwen/file/stat`, `_qwen/file/glob`, `_qwen/file/write`, `_qwen/file/edit`): `WorkspaceFileStore` currently supports read-only directory queries (up to 50 entries) and bounded UTF-8 text reads (up to 24 KiB); mutating or binary file APIs are not faked.
- **Single-workspace Daemon methods** (`_qwen/workspace/{mcp,skills,memory,agents,trust,permissions,voice,auth}`): Managed Agent `/acp` is multi-workspace with session-scoped MCP/skills and tenant-scoped memory/agent definitions; bridging those cleanly requires either workspace-qualified mounts or explicit scope conventions.
- **`session/fork`**, **`available_commands_update`**, **browser WS ticket auth**, and **`_qwen/notify`**.

## Proposed Solution & Design Decisions

### 1. Monotonic Out-of-Order Control-Stream Delivery (`control_event_seq` + `emitted_event_id`)

Previously, Control SSE IDs were derived directly from auto-increment row identity (`row.id * CONTROL_STRIDE + CONTROL_REPLY_SLOT`), which forced strict FIFO delivery by `id` — emitting row `N+1` before row `N` would advance `Last-Event-ID` past row `N` and hide row `N` permanently.

P2-b decouples emission order from insertion order cleanly without adding new tables:

- **`ma_acp_connection.control_event_seq`** (`BIGINT UNSIGNED NOT NULL DEFAULT 0`): monotonic block counter incremented only when a `CONTROL` row is assigned its emission slot.
- **`ma_acp_control_request.emitted_event_id`** (`BIGINT UNSIGNED`, existing nullable column): now populated for `CONTROL` rows as well as `SESSION` rows. For any `CONTROL` row, its assigned `emitted_event_id` is `seq * CONTROL_STRIDE + CONTROL_REPLY_SLOT`; for `session/load`, replay frames occupy `[emitted_event_id - CONTROL_REPLY_SLOT .. emitted_event_id - 1]` and the terminal reply occupies `emitted_event_id`.
- **`ma_acp_control_request.external_ref`** (`VARCHAR(128)`, nullable) and **`deadline_at`** (`BIGINT UNSIGNED`, nullable): store durable external operation identity (the `ManagedSideQuery` `queryId`) and DB-clock timeout deadline for async `CONTROL` rows so any replica taking over the Control stream can resume polling without in-memory state.
- **Atomic, generation-fenced slot allocation (`assignControlRequestEventId`)**: executes in a short transaction that locks `ma_acp_connection` (`SELECT ... FOR UPDATE`), verifies `control_stream_gen == generation`, `closed_at IS NULL`, and `expires_at > NOW`, checks `emitted_event_id IS NULL` on `ma_acp_control_request`, increments `control_event_seq`, and writes `emitted_event_id`. Locking `ma_acp_connection` before `ma_acp_control_request` matches `closeConnectionByHash` / `sweepExpired` lock order and eliminates stale-writer races.
- **Stream query & ordering (`listControlRequestsForStream`)**: selects `CONTROL` rows with `emitted_event_id IS NULL OR emitted_event_id > cursorId`, ordered by `CASE WHEN emitted_event_id IS NULL THEN 1 ELSE 0 END ASC, emitted_event_id ASC, id ASC`. Already-assigned rows replay first in exact emission order (including mid-replay `session/load` resume); unassigned settled rows receive strictly increasing slots as they complete; still-`PENDING` async rows are polled/checked and skipped without blocking subsequent settled rows.
- **Replay validation & pruning**:
  - `maxControlEmittedId` uses `max(control_last_emitted_id, control_event_seq * CONTROL_STRIDE + CONTROL_REPLY_SLOT)` so mid-`session/load` reconnects stay valid while future cursors still fail with `410 acp_replay_expired`.
  - `pruneDeliveredControlRequests` deletes only settled `CONTROL` rows with `emitted_event_id IS NOT NULL AND emitted_event_id <= control_last_emitted_id` beyond the retained 64 newest emissions, so unsettled async rows are never pruned.

### 2. Async Control Concurrency Policy

- Synchronous `CONTROL` requests retain the 1-pending gate (excluding `session/permission` and async methods), so an in-flight `btw`, `recap`, or `shell` never blocks `_qwen/health`, `session/list`, `session/new`, `session/load`, `session/permission`, etc.
- Async `CONTROL` methods (`_qwen/session/btw`, `_qwen/session/recap`, `_qwen/session/shell`) share a dedicated per-connection concurrency cap (`MAX_CONCURRENT_ASYNC_CONTROL = 8`, returning `409 acp_busy` when full), while still enforcing unique pending JSON-RPC `id` (`409 acp_request_pending`) and `MAX_CONTROL_REQUESTS = 256`.

### 3. Method Specifications

#### `_qwen/session/btw` & `_qwen/session/recap`

- **Validation**: resolves `sessionId` from `params.sessionId` / optional matching `Acp-Session-Id`. `_qwen/session/btw` requires `params.question` to be a string with non-blank trimmed text and raw length `<= 4096` (matching Daemon `BTW_MAX_INPUT_LENGTH` and MA `SideQueryRequests`).
- **Admission**: reserves an async `CONTROL` row and invokes `ManagedSideQueryService.create(tenantId, actorId, sessionId, new Create(kind, "manual", question, reservation.requestKey(), null, null))` synchronously during `POST /acp`.
  - If `create` throws `ManagedAgentException` (`404`, `403`, `409 side_query_active`, `409 explicit_model_config_required`, `503 side_query_unavailable`), the control row fails immediately with that error envelope.
  - If the returned `Query` is already terminal (e.g., cached `recap` reuse), the control row completes immediately.
  - Otherwise, `attachAsyncControlRef(rowId, query.queryId(), query.deadlineAt() + 15_000)` records the durable `queryId` and deadline in SQL so any replica serving `serveControlStream` polls `sideQueries.get(...)` until terminal.
- **Terminal mapping**:
  - `_qwen/session/recap`:
    - `completed` + `success` → `{ "sessionId": sessionId, "recap": query.text() }`
    - `completed` + `insufficient_context` or `failed` → `{ "sessionId": sessionId, "recap": null }` (matching Daemon's best-effort `DaemonSessionRecapResult` contract)
    - `cancelled` → JSON-RPC error `409 side_query_cancelled`
    - `interrupted` → JSON-RPC error (`504 side_query_expired` when expired, else `503 side_query_interrupted`)
  - `_qwen/session/btw`:
    - `completed` + `success` → `{ "sessionId": sessionId, "answer": query.text() }`
    - `completed` + `insufficient_context` → `{ "sessionId": sessionId, "answer": null }`
    - `failed` → JSON-RPC error `502` with `query.errorCode()` (or `side_query_failed`)
    - `cancelled` → JSON-RPC error `409 side_query_cancelled`
    - `interrupted` → JSON-RPC error (`504 side_query_expired` when expired, else `503 side_query_interrupted`)
  - If `sideQueries.get(...)` throws `401`/`403`/`404` during polling, the async row fails with that error rather than tearing down the whole control stream.

#### `_qwen/session/shell`

- **Conditional advertisement**: `ManagedAcpFrames.initializeResult(boolean shellEnabled)` includes `_qwen/session/shell` in `agentCapabilities._meta.qwen.methods` only when `WorkspaceUserShellService` is present (i.e., `qwen.managed-agent.runtime-broker.enabled=true`), matching Daemon's `advertisedQwenVendorMethods(sessionShellCommandEnabled)`.
- **Disabled refusal**: when `WorkspaceUserShellService` is absent, `POST /acp` refuses synchronously with HTTP `403`, code `session_shell_disabled`, matching Daemon's `SessionShellDisabledError`.
- **Authorization & validation**: requires an open ACP binding (`store.requireOpenBinding(connection.hash(), sessionId)`, matching Daemon's bound-client requirement), plus non-blank `params.command` (`<= 8192` chars, no NUL character).
- **Async execution**: reserves an async `CONTROL` row with `deadline_at = now + 95_000` ms and dispatches `userShell.execute(tenantId, actorId, sessionId, command)` on `managedAgentExecutor`. On completion, emits Daemon's `DaemonShellCommandResult`: `{ "exitCode": result.exitCode(), "output": result.output(), "aborted": result.aborted() || result.timedOut() }`. On `ManagedAgentException` or unexpected failure, records `FAILED` and wakes the control stream.

#### `_qwen/file/list` & `_qwen/file/read`

- **Header policy**: connection-only control methods (reject supplied `Acp-Session-Id` with `400 acp_invalid_params`).
- **Virtual path parsing**: `params.path` must start with `/workspaces/<workspaceId>` (no backslashes, no `.` or `..` workspace segments). Trailing slashes are normalized for `_qwen/file/list` (yielding workspace root `"."` or relative subdirectory); `_qwen/file/read` requires a non-root relative file path (`!= "."`).
- **`_qwen/file/list`**: calls `workspaceFiles.query(tenantId, actorId, workspaceId, ".", directory, "", null)` and maps entries to `{ "path": rawPath, "entries": [{ "name", "kind", "ignored": false }], "truncated": result.truncated() }`.
- **`_qwen/file/read`**:
  - Validates optional `maxBytes` (`1..10_485_760`), `line` (`>= 1`), `limit` (`1..2000`), and `cursor` (non-empty `<= 256` chars, `line:<positive-int>` format, mutually exclusive with `line`), matching Daemon `dispatch.ts` / `workspace-file-system.ts`.
  - Calls `workspaceFiles.read(tenantId, actorId, workspaceId, ".", filePath, null)` (which enforces `workspaceFilesEnabled`, read grants, containment, and SHA-256 verification).
  - Applies line/limit/maxBytes slicing in UTF-8 without splitting multi-byte code points, detects BOM and CRLF/LF line endings, and emits Daemon's `DaemonWorkspaceFile` envelope (`kind: "file"`, `path`, `content`, `encoding: "utf-8"`, `bom`, `lineEnding`, `sizeBytes`, `returnedBytes`, `truncated`, `hash: { algorithm: "sha256", value }`, `matchedIgnore: null`, `originalLineCount`, `nextCursor`, `hasMore`).

### 4. SQL Schema & OpenAPI Contract

- Edit `V1__managed_schema.sql` in place (per pre-release schema policy in `packages/managed-agent-server/AGENTS.md`):
  - Add `control_event_seq BIGINT UNSIGNED NOT NULL DEFAULT 0` to `ma_acp_connection`.
  - Add `external_ref VARCHAR(128)` and `deadline_at BIGINT UNSIGNED` to `ma_acp_control_request`, update `emitted_event_id` comment, and extend `ck_ma_acp_control_request_method` for the 5 new `_qwen/*` methods.
  - Register `ma_acp_control_request.deadline_at` in `ManagedSchemaTimeContractTest` (total timestamp columns `118 -> 119`).
- Update `/acp` `post` description in `managed-agent-public-api.openapi.json` and bump `info.version` from `1.141.0` to `1.142.0`.

## Constraints & Risks

- **Authorization Parity**: Side-queries enforce `ManagedSideQueryStore` actor/session grants; user shell enforces both ACP session binding and `WorkspaceTerminalRelayService.admitUserShell`; workspace files enforce `WorkspaceFileStore` read grants and storage-kind/path containment guards.
- **No Unbounded Concurrency**: Async `CONTROL` requests are bounded at 8 concurrent pending items per connection and share the 256-row `ma_acp_control_request` cap.
- **No Stale Timeout Regressions**: Sync `CONTROL` requests (`deadline_at IS NULL`) continue using `admittingStaleMillis = 15s` measured from `gmt_modified`; async `CONTROL` requests use their explicit `deadline_at` (or fall back to `admittingStaleMillis` if a node crashed before attaching `external_ref` / `deadline_at`).
- **Safe Error Sanitization**: HTTP `504` messages (timeout) are preserved safely alongside `501` and `503` in `errorFrame`, while other `>= 500` failures keep the generic safe message.

## Validation Plan & Acceptance Criteria

1. **Schema & Contract Tests**:
   - `ManagedSchemaTest`, `ManagedSchemaTimeContractTest` (119 timestamp columns), `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, and `node scripts/check-contract-version.js` (`1.142.0` > `1.141.0`).
   - `npm run generate:managed-agent-api --workspace=packages/web-shell` produces no unexpected generated type drift.
2. **Store Unit & MySQL Concurrency Tests**:
   - `ManagedAcpStoreTest`: verify `assignControlRequestEventId` monotonic allocation and generation fencing, out-of-order `listControlRequestsForStream` ordering, async concurrency cap (8) independent of sync 1-pending gate, `attachAsyncControlRef`, pruning with unsettled async rows, and all 17 `QWEN_VENDOR_METHODS` under H2 CHECK constraints.
   - `ManagedAcpStoreMySqlIT`: verify concurrent `assignControlRequestEventId` and all 17 `QWEN_VENDOR_METHODS` under InnoDB (local if MySQL 8.4 is available within budget; otherwise CI `mysql-integration` gate).
3. **Integration Tests (`ManagedAgentAcpP2bIntegrationTest` + updated `ManagedAgentAcpIntegrationTest`)**:
   - `initialize` advertises 16 methods when shell is disabled and 17 (including `_qwen/session/shell`) when `WorkspaceUserShellService` is present, on both HTTP and WebSocket.
   - Non-blocking out-of-order completion: slow async `_qwen/session/btw` in flight while `_qwen/health` and `_qwen/session/heartbeat` complete immediately, followed by `btw` completion with strictly increasing SSE `id`s and lossless `Last-Event-ID` resume.
   - `_qwen/session/btw` & `_qwen/session/recap`: validation (`question` required / `<= 4096`), async completion (`completed`/`success`), cached recap reuse, `insufficient_context` → `null`, `recap` `failed` → `null`, `btw` `failed` → JSON-RPC error, `cancelled`/`interrupted` errors, and cross-replica takeover polling from durable `external_ref`.
   - `_qwen/session/shell`: `403 session_shell_disabled` when disabled; bound-session execution returning `{ exitCode, output, aborted }`, `timedOut` mapped to `aborted: true`, unbound session rejected (`404`/`410`), and WebSocket dispatch.
   - `_qwen/file/list` & `_qwen/file/read`: directory listing, full text read, `line`/`limit`/`cursor`/`maxBytes` slicing with UTF-8 boundary safety, `cursor` + `line` mutual exclusion, invalid paths/headers rejected with `400`, unauthorized/disabled errors propagated cleanly.
4. **Code Quality**:
   - Maven `checkstyle:check` and `spotbugs:check` pass with zero warnings; Prettier passes on docs and OpenAPI JSON.
