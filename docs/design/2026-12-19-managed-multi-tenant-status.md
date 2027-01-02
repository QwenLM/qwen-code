# Managed Agent Multi-Tenant Status Architecture (Dual-Surface A + B)

[English](2026-12-19-managed-multi-tenant-status.md) | [简体中文](2026-12-19-managed-multi-tenant-status.zh-CN.md)

Status: Implemented (S1–S6 complete; S5 served strictly on `/internal/managed-ops/v1/ui`)
Date: 2026-12-19 (Updated: 2026-12-20)

## Problem Statement & Current State

In single-host `qwen serve`, `DaemonStatusDialog` (`packages/web-shell/client/components/dialogs/DaemonStatusDialog.tsx`) serves both the end user and the host operator in one modal with four tabs (`overview`, `usage`, `metrics`, `diagnostics`) plus `ManagedLocalOpsCard` in local fused mode (`qwen serve --managed`). That page relies on a single-owner, single-process mental model:

- It exposes physical process and host details (`PID`, `uptime`, `workspaceCwd`, Node `RSS`/`heapUsed`, `eventLoopLagP99Ms`, `loadRatio`, host filesystem mounts, global SSE/ACP connection caps, slow HTTP routes, process-wide active sessions, and sanitized local log tails).
- In multi-tenant Managed Agent (`packages/managed-agent-server`), that topology no longer exists. Execution is split across stateless Java control-plane replicas, a shared Hosted Harness pool (`ma_harness_boot`, `ma_harness_contract`, `ma_harness_request`), Runtime Broker bindings (`ma_runtime_binding`, `ma_storage`, `ma_storage_owner`), and tenant/workspace resources (`ma_workspace`, `ma_workspace_access`, `ma_session`, `ma_turn`, `ma_channel_instance`, `ma_delivery`, `ma_schedule`, `ma_output_capture`).
- Exposing single-host physical metrics to tenants violates Managed Agent's isolation invariants (`ManagedChannelController` explicitly forbids Runtime identity, credentials, paths, or PIDs on public routes; `ManagedLocalOpsCard` is only mounted when `/managed/boot` advertises `localOpsAvailable`, which external `--managed-web-config` deployments never set).
- Today, standalone `ManagedAgentWebShell` (`ManagedStandaloneSidebar.tsx`) has **no** workspace/service status entry point, no tenant-scoped quota or active-session triage view, no pre-aggregated multi-session usage dashboard, and no dedicated internal fleet-ops API summarizing `ma_harness_boot`, `ma_runtime_binding`, `ma_operation`, and noisy-neighbor tenants. Existing `ManagedDiagnosticsController` routes are strictly single-session scoped.

## Goals

1. **Split single-host Daemon Status into two physically separated surfaces** with unambiguous ownership:
   - **Surface A (Tenant-Facing Service Status)** inside `ManagedAgentWebShell` (rebranded from "Daemon Status" to "Service Status" / "运行状态"), strictly scoped by `TenantContext(tenantId, actorId)` and existing `ma_workspace_access` roles (`READER`, `OPERATOR`, `OWNER`).
   - **Surface B (Platform Fleet Ops)** on the internal listener (`/internal/managed-ops/v1/*`) protected by `PublicSurface.internal(...)` and `OperatorCredential`, giving SREs cross-tenant cluster, Harness pool, Runtime recovery, async queue, and noisy-neighbor visibility plus audited mitigation actions.
2. **Preserve zero-daemon and zero-physical-leak invariants** across Surface A: no `DaemonClient` imports in `managed-host` bundles; no PIDs, host paths, container/Pod IPs, internal endpoints, `harness_boot_id`, stack traces, or cross-tenant totals in public responses or support exports.
3. **Reuse existing Web Shell UI primitives via neutral data adapters** (following the S4 `TokenUsagePanel` pattern in `managed-usage-time-panel-reuse.md`) and avoid online table scans or waking idle Runtimes when reading status.
4. **Define a clean S1–S6 slice roadmap** so backend persistence/APIs and frontend views can be built and verified incrementally or in parallel.

## Non-Goals & Scope Boundaries

- **No global Tenant Admin role in this design.** Authorization strictly reuses `TenantContext(tenantId, actorId)` and per-workspace roles in `ma_workspace_access` (`READER`, `OPERATOR`, `OWNER`). Cross-workspace tenant administration (and per-member Top-N usage attribution) is deferred until an explicit tenant-admin scope is introduced in `AuthenticatedTenantActor`.
- **No product-specific integrations inside `packages/managed-agent-server`.** External host integrations (e.g., DataWorks console embedding or external scheduler hooks) stay outside `managed-agent-server` per `packages/managed-agent-server/AGENTS.md`.
- **No changes to local fused mode (`qwen serve --managed`).** Local fused mode continues rendering `ManagedLocalOpsCard` inside `DaemonStatusDialog`.
- **No billing/pricing engine.** Usage views display token, request, and cache metrics honestly without fabricating monetary costs when unit pricing is unavailable.
- **No replacement of single-session diagnostics.** `ManagedRightPanel` (`ManagedUsageTab`, `ManagedContextUsagePanel`, `ManagedTrajectoryView`) and `ManagedDiagnosticsPanel` remain authoritative for single-session drill-downs.

## Proposed Architecture: Dual-Surface Split

### Surface Ownership & Security Boundary

| Dimension             | Surface A: Tenant Service Status                                                                                               | Surface B: Platform Fleet Ops                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Audience              | Tenant actors and workspace `READER` / `OPERATOR` / `OWNER`                                                                    | Platform SRE / Managed Agent operators                                                                    |
| Deployment Surface    | Inside `ManagedAgentWebShell` (public web origin)                                                                              | Internal ops console / internal listener only (never bundled into public tenant Web Shell)                |
| Route Prefix          | `/api/agent/web-shell/v1/status/*` (`PublicSurface.covers`)                                                                    | `/internal/managed-ops/v1/*` (`PublicSurface.internal`)                                                   |
| Auth & Isolation      | `TenantContextFilter` (`X-Qwen-Tenant-Id` + `AuthenticatedTenantActor`) + `ma_workspace_access` + `owner_only` checks          | Internal listener routing filter + `OperatorCredential.require(...)` (or internal SRE RBAC gateway)       |
| Response Cache Policy | `Cache-Control: no-store`                                                                                                      | `Cache-Control: no-store`                                                                                 |
| Hard Redaction Rule   | Zero physical topology (no PID, host path, IP, `runtime_endpoint`, `binding_id`, `boot_id`, raw stack trace, or other tenants) | Full infrastructure topology; still never exposes tenant prompt bodies, transcripts, or decrypted secrets |

### Workspace Role Permission Matrix (Surface A)

Surface A aggregates **only** workspaces where the authenticated `(tenantId, actorId)` holds a row in `ma_workspace_access` (or `owner_only` sessions owned by `actorId`). Missing, foreign, and unreadable workspaces fail closed on a single throw site without existence leaks.

| Capability                                                             | `READER`                             | `OPERATOR` | `OWNER` |
| ---------------------------------------------------------------------- | ------------------------------------ | ---------- | ------- |
| View workspace logical runtime/storage status & counts                 | Yes (authorized workspaces only)     | Yes        | Yes     |
| View tenant/workspace quota headroom & rate-limit counters             | Yes (read-only for authorized scope) | Yes        | Yes     |
| View channels, schedules & PR watches for workspace                    | Yes (read-only, zero credentials)    | Yes        | Yes     |
| View pre-aggregated usage dashboard                                    | Yes (authorized workspaces only)     | Yes        | Yes     |
| Trigger recovery recheck (`/session-recovery/recheck`)                 | No                                   | Yes        | Yes     |
| Retry failed channel deliveries                                        | No                                   | Yes        | Yes     |
| Cancel Turn / pause-resume queue on workspace sessions (including own) | No                                   | Yes        | Yes     |
| Access `owner_only` sessions of another actor                          | No                                   | No         | No      |
| Export redacted Support Bundle JSON                                    | Yes (authorized scope only)          | Yes        | Yes     |

### Single-Host Daemon Status to Multi-Tenant Mapping

| Single-Host `DaemonStatusDialog` Item                                  | Surface A (Tenant Service Status)                                                                                                                                                                                      | Surface B (Platform Fleet Ops)                                                                                              |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `PID`, `mode`, `uptime`, Node version                                  | Replaced by control-plane connectivity, server version, contract generation, active actor SSE/ACP streams, and Client Files binding count                                                                              | Control-plane replica table (version, uptime, JVM heap, active streams, HTTP P99) + `ma_harness_boot` table                 |
| `workspaceCwd` absolute path                                           | Never shown; replaced by workspace display name and logical node label (`SshWorkspaceController`)                                                                                                                      | Physical storage registration and mount fences (`ma_storage`, `ma_storage_owner`)                                           |
| Process `RSS`/`heapUsed`, `eventLoopLagP99Ms`, `loadRatio`, Disk Space | Replaced by tenant/workspace Quotas & Capacity (active Turns, Runtime slots, `ma_output_capture` bytes, extension bytes, active worktrees, rate-limit rejects)                                                         | JVM/DB/OSS health, `ma_harness_request` queue depth, `MicrometerManagedMetrics` histograms                                  |
| Global SSE/ACP occupancy & caps                                        | Only actor/authorized-workspace active stream count                                                                                                                                                                    | Cluster-wide SSE/ACP occupancy + per-tenant Top-N                                                                           |
| `WorkspacesCard` & `ChannelWorkersCard`                                | Authorized workspaces with logical Runtime state (`READY`/`PROVISIONING`/`DRAINING`/`RECOVERY_BLOCKED`/`IDLE`), storage fence state, channels, schedules & PR watches                                                  | Global Runtime Broker state distribution, recovery inbox, channel dead-letter backlog                                       |
| `UsageDashboardTab` (local JSONL scan)                                 | Pre-aggregated rollup ledger (`ma_usage_rollup_*`) by model / workspace / source, preserving cache-unknown honesty                                                                                                     | Cross-tenant usage & capacity governance                                                                                    |
| `Metrics` tab (CPU/RSS/slow routes)                                    | Tenant-facing Performance & Queue SLO (cold-start provision vs. claim wait vs. TTFT, effective tok/s, model backoff retry breakdown)                                                                                   | Cluster slow routes, `managed.turn.claim.wait`, `managed.harness.exchange.queue.wait`, `managed.runtime.provision.duration` |
| `Diagnostics` active sessions + log tail                               | Cross-workspace active session triage (risk chips, jump, inline-confirmed cancel, queue pause/resume, batch cancel) + controlled 24h incident feed (`error_code`, `request_id`, `traceparent`) + Support Bundle export | Cross-tenant session drill-down, Harness Drain, tenant throttle, `WorkspaceRecoveryCommand` workflow                        |

## Surface A: Tenant-Facing Service Status (Web Shell)

### Entry Point, Polling Discipline & Mobile Layout

- **Sidebar entry (`ManagedStandaloneSidebar.tsx`)**: Add a single compact footer status trigger showing an overall status dot, the localized label (`Service Status` / `运行状态`), and compact active-Turn headroom. Keep zero permanent auxiliary cards in the chat viewport.
- **On-alert single-line strip**: Only when degraded/blocked/attention-needed conditions exist (control-plane unreachable, `RECOVERY_BLOCKED`/`LOST` Runtime, quota/rate-limit pressure, pending `ACTION` approvals, failed channel deliveries, or repeated schedule gate failures), surface a single clickable alert row in the sidebar (and mobile header) that opens the modal directly on the relevant tab.
- **Polling discipline (zero cold wakeups)**:
  - Closed dialog: lightweight summary poll every **20 seconds** (paused when `document.hidden`, deduplicated in flight, suspended while the dialog is open), or event-driven refresh on SSE state transitions.
  - Open dialog: poll the active tab only (`overview` / `diagnostics` at 15s, `usage` / `performance` on-demand + manual refresh).
  - Backend status queries **must only read persisted SQL rows and bounded telemetry rollups**—never probe or start an `IDLE` Runtime binding, and never treat a persisted `READY` row as proof of live process health (surface `lastHealthAt` honestly).
- **Mobile (`<= 760px` / 390px viewport)**: Single-column stacked cards, horizontally scrollable single-row tab strip (`flex: 0 0 auto`), compact scope selector, inline confirmation controls meeting coarse-pointer hit-target minimums.

### Four-Tab Information Architecture

1. **Overview (`overview`)**:
   - Actionable alert banner (only when issues exist) with direct deep-links or role-gated inline actions.
   - **Service & Connectivity card**: control-plane health, `tenantId` (copyable), actor identity, server version/contract generation, active SSE/ACP stream count, active `ma_client_files_binding` count & earliest expiry.
   - **Quotas & Capacity card**: active Turns vs. limit, active Runtime slots vs. limit, `ma_output_capture` `used_bytes`/`held_bytes` vs. limit, extension package bytes, active `ma_session_worktree` count, 1h rate-limit/quota rejections. Limits not configured render explicitly as `Unlimited` / `Not configured` rather than fabricated numbers.
   - **Workspaces & Runtimes card**: authorized workspaces with `role` badge, logical Runtime state (`READY`, `PROVISIONING`, `DRAINING`, `RECOVERY_BLOCKED`, `LOST`, `IDLE`), storage state (`REGISTERED`, `FENCE_ONLY`, `RETIRING`), logical isolation class label, logical node name (if SSH-backed), active sessions / running Turns / queued messages (`ma_user_message`), `lastHealthAt`, and `OPERATOR`/`OWNER` recovery-recheck action.
   - **Channels, Schedules & PR Watches card**: connected/degraded channels with pending/failed `ma_delivery` counts and `OPERATOR`/`OWNER` retry trigger; enabled/blocked `ma_schedule` summary with 24h `ma_schedule_occurrence` outcomes and `gate_failures`; active `ma_pr_watch_binding` count.
2. **Usage (`usage`)**:
   - Reuses the visual layout of `UsageDashboardTab` (`Today` / `7D` / `30D`, hero KPIs, activity heatmap, ranked share bars with cache-read overlay, daily charts, CSV export).
   - Breakdown switcher: `By Model` / `By Workspace` (authorized workspaces only) / `By Source` (`main`, `child_agent`, `schedule_channel`, `side_query_compression`).
   - Preserves the S4 cache-honesty invariant: buckets with `usageKnown.cached === 0` display `Cache: Unavailable` and are excluded from the aggregate cache-hit denominator instead of rendering a fake `0%`.
3. **Performance & Queue (`performance`)**:
   - Four KPI cards: Turn queue + cold-start average, model TTFT average, effective output speed (`tok/s`, matching Daemon/V4 effective-speed semantics), and model backoff retry rate. Averages without any sample stay unavailable rather than displaying `0 ms`.
   - Time-series charts (pure inline SVG, no external chart library) splitting `runtime_provision` vs. `claim_wait` vs. `ttft` so tenants distinguish environment cold-start delays from model latency, plus failure breakdown (`429`, `5xx`, `timeout`, `transport`) and active background workload counts (`ma_side_query`, `ma_session_worktree`, `ma_output_capture`).
4. **Sessions & Diagnostics (`diagnostics`)**:
   - Cross-workspace active session triage reusing `daemon-ops/*` interaction patterns: quick filter chips (`All Active`, `Pending Approval`, `Recovery Blocked`, `Retrying`, `Queued Inputs`), multi-select batch cancel, inline-confirmed Turn cancel (`/turns/cancel` with `idempotencyKey`), queue pause/resume (`ma_user_message_queue`), recovery recheck (`/session-recovery/recheck`), and session jump. Workspace sessions are mutable only by `OPERATOR`/`OWNER` actors (matching server authorization); `READER` workspace sessions are read-only even for the caller's own sessions.
   - Controlled 24h Incident Feed aggregating failed Turns, failed `ma_delivery`, failed/missed `ma_schedule_occurrence`, blocked `ma_session_worktree`, and failed `ma_extension_operation` using safe `error_code`, human-readable remediation hint, `request_id`, and `traceparent` (never raw exception stacks).
   - Redacted **Support Bundle Export** (JSON copy) containing `schema`, `capturedAt`, `tenantId`, `serverVersion`, `workspaceScope`, summary counts, and recent safe error refs, with explicit redaction guarantees.

### Public API Contract (`/api/agent/web-shell/v1/status/*`)

All endpoints use `POST` JSON bodies matching existing `WebShellAgentController` conventions, enforce `TenantContextFilter`, set `Cache-Control: no-store`, and project closed domain records through explicit wire maps. Java serializes closed backend domain records (`controlPlane`, `quota`, `attention`, `workspaces`, `channels`, `automations`, `clientFiles`, `totals`/`models`/`dailySeries`, `summary`/`hourlySeries`), and the Web Shell `managed-status-wire-adapter` normalizes them into the display-facing fields listed below. Metrics the backend does not expose (such as session counts in usage rollups, per-actor SSE/ACP stream counts, extension-package/worktree quotas, PR-watch binding counts, or 24h succeeded/missed schedule counts) render as `—` instead of a fabricated `0`.

| Endpoint                                                       | Purpose                                                                       | Key Request Fields                                                                                                             | Key Response Fields                                                                                                                                                                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /api/agent/web-shell/v1/status/summary`                  | Lightweight sidebar badge + Overview tab snapshot                             | `{ workspaceId?: string }`                                                                                                     | `overallLevel`, `serverVersion`, `contractGeneration`, `capturedAt`, `connectivity`, `quotas`, `workspaces[]` (logical state only, no `bindingId`/`endpoint`), `channels[]`, `schedulesSummary`, `prWatchSummary`, `attentionCounts` |
| `POST /api/agent/web-shell/v1/status/usage/query`              | Usage tab pre-aggregated dashboard                                            | `{ range: 'today' \| 'week' \| 'month', workspaceId?: string, utcOffsetMinutes?: number, heatmapDays?: number }`               | `totals`, `cacheCoverage`, `heatmap[]`, `byModel[]`, `byWorkspace[]`, `bySource[]`, `dailySeries[]`                                                                                                                                  |
| `POST /api/agent/web-shell/v1/status/performance/query`        | Performance & Queue tab SLO snapshot                                          | `{ window: '1h' \| '6h' \| '24h', workspaceId?: string }`                                                                      | `kpis` (`queueAndProvisionAvgMs`, `ttftAvgMs`, `effectiveOutputTokPerSec`, `retryRate`), `latencySeries[]`, `failureBreakdown`, `asyncWorkloadCounts`, `primaryAttributionCode`                                                      |
| `POST /api/agent/web-shell/v1/status/sessions/query`           | Cross-workspace active/anomalous session triage                               | `{ workspaceId?: string, filter?: 'all' \| 'approval' \| 'recovery' \| 'retry' \| 'queued', cursor?: string, limit?: number }` | `items[]` (session summary, `workspaceId`, `role`, `canMutate`, `phase`, `startedAt`, `queuedCount`, `pendingApprovalCount`, `retryCount`, `subSessionCount`, `hasActiveTerminal`), `nextCursor`                                     |
| `POST /api/agent/web-shell/v1/status/incidents/query`          | Controlled 24h tenant incident feed                                           | `{ workspaceId?: string, cursor?: string, limit?: number }`                                                                    | `items[]` (`kind`, `workspaceId`, `errorCode`, `remediationKey`, `requestId`, `traceparent`, `occurredAt`), `nextCursor`                                                                                                             |
| `POST /api/agent/web-shell/v1/status/channel-deliveries/retry` | Role-gated (`OPERATOR`/`OWNER`) idempotent retry of failed channel deliveries | `{ channelId, deliveryIds?: string[], idempotencyKey }`                                                                        | `{ acceptedCount, skippedCount, replayed }`                                                                                                                                                                                          |

`/status/usage/query` accepts optional `utcOffsetMinutes` (caller-local offset, default `0`) and `heatmapDays` (1–366); `heatmap[]` covers the trailing `heatmapDays` natural calendar days in that offset ending with the caller's local today, independently of the selected `range`, while `dailySeries[]` stays scoped to `range`. Hour buckets are attributed to the local date of their midpoint, so half-hour and quarter-hour offsets keep `totals`, `dailySeries[]`, and `heatmap[]` on the same day boundary. Channel delivery retries are idempotent end to end: the Web Shell keeps the original request payload and idempotency key above the tab and dialog lifecycle, keyed by client, tenant, actor, and channel, while an attempt's outcome is uncertain; the sidebar's cached `initialSummary` is display-only and can never prune; only a freshly fetched summary for the currently selected workspace scope may prune, and a missing channel is treated as removed only in a complete (unfiltered) summary, so switching workspaces or returning to All workspaces while the fresh query is still pending keeps the pending key. When an already-loaded workspace later returns `workspace_not_found`, the poller clears the stale summary and scope (hiding prior workspaces, channels, and actions), keeps the error and polling, and shows the switch-or-retry guidance until a later success restores the summary. A later unsupported response (generic 404 or 405) likewise clears the stale summary and scope, marks the endpoint unsupported, stops polling, and shows the unavailable state instead of stale actions. Batch plans are persisted atomically with the receipt; legacy planless PENDING receipts are filled with a conditional atomic update (`state='PENDING'`, `result_json IS NULL`, actor and request digest bound) so concurrent recovery adopts the first saved plan; PENDING receipts whose executor exited, or stopped on an uncertain 5xx/Harness disconnect, can be taken over after reusing the stable local planned delivery or Harness `resend_delivery` chain instead of allocating a duplicate.

Existing endpoints reused directly without duplication:

- `POST /api/agent/web-shell/v1/turns/cancel`
- `POST /api/agent/web-shell/v1/session-recovery/recheck`
- `POST /api/agent/web-shell/v1/runtime-nodes/query`
- `GET /v1/agent-channels` (and `/deliveries`)

### Persistence Schema Additions (V13 Incremental Migration)

Shipped `V1__managed_schema.sql` through `V12__runtime_mount_leases.sql` remain byte-identical (the frozen V1 checksum is unchanged). A new `V13__managed_ops_status.sql` migration adds five bounded tables, the supporting indexes, and extends `ManagedSchemaContract.TABLES` while keeping the V1 baseline table contract untouched; existing V12 H2/MySQL catalogs upgrade through Flyway with historical rows preserved, and fresh catalogs baseline at V13.

1. **`ma_tenant_quota`**: Per-tenant status quota limits (`tenant_id`, `max_active_sessions`, `max_concurrent_turns`, `max_workspaces`, `max_storage_bytes`, `gmt_create`, `gmt_modified`), with server defaults applied when no explicit tenant row exists.
2. **`ma_usage_rollup_hourly`**: Pre-aggregated usage counters keyed by `(tenant_id, bucket_hour_ms, workspace_id, source_kind, model_key, owner_actor_key)` storing `model_display_name`, `requests_total`, `requests_success`, `requests_error`, `prompt_tokens`, `output_tokens`, `cached_tokens`, `cache_known_prompt_tokens`, `cache_known_requests`, `total_ttft_ms`, `ttft_count`, `total_generation_ms`, `generation_count`, `throughput_output_tokens`, `throughput_ttft_ms`, `throughput_generation_ms`, `backoff_retries`, `failures_429`, `failures_5xx`, `failures_timeout`, `failures_other`, `runtime_provision_ms_sum`, `runtime_provision_count`, `claim_wait_ms_sum`, `claim_wait_count`. `owner_actor_key` is empty for shared workspace usage and carries the owner's actor key for usage from owner-only Sessions; usage, performance, and async workload reads filter `(owner_actor_key = '' OR owner_actor_key = actor)` so another user's private Session never enters shared aggregates. Updated incrementally from committed native model-statistics snapshots so `status/usage/query` and `status/performance/query` never scan `ma_message` or `ma_session_journal_tx`.
3. **`ma_ops_audit_log`, `ma_ops_harness_drain`, and `ma_ops_tenant_throttle`** (for Surface B mutations and control-plane enforcement): Immutable operator audit trail (`audit_id`, `operator_principal`, `action_kind`, `target_scope`, `target_id`, `idempotency_key`, `request_digest`, `reason`, `outcome`, `result_json`, `gmt_create`) plus dedicated state tables consumed by `HarnessWorkPoll` (blocking new claims on draining instances) and `ManagedAgentService` / `ManagedStatusService` (enforcing temporary active-Turn caps with `429 tenant_throttled`).
4. **Read-path indexes**: Covering indexes on `ma_turn (tenant_id, status, gmt_modified)`, `ma_runtime_binding (tenant_id, workspace_id, last_active_at)`, and `ma_usage_rollup_hourly (tenant_id, [workspace_id,] bucket_hour_ms)` so status endpoints execute bounded index scans.

### Frontend Architecture & Neutral Primitives

- **Zero `DaemonClient` coupling**: All Surface A components live under `packages/web-shell/client/components/managed/status/`:
  - `ManagedStatusDialog.tsx` (modal shell + 4 tabs + Support Bundle export)
  - `ManagedStatusOverviewTab.tsx`
  - `ManagedStatusUsageTab.tsx`
  - `ManagedStatusPerformanceTab.tsx`
  - `ManagedStatusDiagnosticsTab.tsx`
  - `use-managed-status.ts` (visibility-gated, deduplicated summary/tab reader)
  - `managed-status-messages.ts` (5-locale catalog: `en`, `zh-CN`, `zh-TW`, `ru`, `ar`)
- **Neutral UI reuse**:
  - Extract a backend-neutral `UsageDashboardView` + `UsageDashboardSnapshot` type from `UsageDashboardTab.tsx` so both `UsageDashboardTab` (Daemon SDK adapter) and `ManagedStatusUsageTab` (Managed status provider adapter) render the exact same heatmap, share bars, and charts with zero duplicated styling.
  - Reuse the risk-badge and inline-confirmation styling conventions from `components/dialogs/daemon-ops/` via a small neutral helper that does not import `DaemonClient`.
- **Provider extension**: Add an optional `status?: ManagedStatusProvider` property on `ManagedAgentProvider` (`managed-agent-provider.ts`) and implement it in `java-managed-agent-provider.ts`. When `provider.status` is absent (older servers or custom hosts), `ManagedStandaloneSidebar` gracefully omits the status trigger rather than showing broken UI.
- **File-size ratchet discipline**: Keep net line additions to `ManagedStandaloneSidebar.tsx`, `ManagedSessionsPage.tsx`, and `App.tsx` minimal (`<= 30` lines each) by keeping dialog logic and hooks in dedicated sibling files.

## Surface B: Platform Fleet Ops Console (Internal Only)

### Five Operational Domains

Surface B is an internal-only operational console (hosted separately from the public tenant Web Shell or served strictly on the internal management plane) with five focused domains:

1. **Cluster & Control Plane Overview**: Stateless Java replica liveness/version/JVM heap/active SSE & ACP counts/HTTP P99, MySQL pool/deadlock/slow-query health, OSS availability & GC backlog, Event Transport (`producerRetryBufferCapacity`) saturation, and `MicrometerManagedMetrics` P95 summaries (`managed.turn.claim.wait`, `managed.harness.exchange.queue.wait`, `managed.harness.exchange.execution`, `managed.runtime.provision.duration`, `managed.turn.dispatch.retries`, `managed.turn.recovery`).
2. **Hosted Harness Fleet (`ma_harness_boot`, `ma_harness_contract`, `ma_harness_request`)**: Per-instance `instance_id`, `boot_id`, `lease_until` remaining seconds, contract convergence (`contract_hash` / `generation`), held Session count, reported free Turn slots, relayed `PENDING`/`DELIVERED`/`EXPIRED` request queue depth, and audited **Drain / Undrain** toggle (sets instance draining so it stops claiming new sessions/turns while letting in-flight work finish).
3. **Runtime Broker & Storage Recovery Inbox (`ma_runtime_binding`, `ma_storage_owner`, `ma_hosted_cleanup_retry`)**: Binding state counts grouped by `provisioner_kind`, plus an actionable inbox of `RECOVERY_BLOCKED`, `LOST`, `OPERATOR_RECOVERY`, stale physical storage fences, and repeated `ma_hosted_cleanup_retry` rows. Links directly into the attested recovery flow (`WorkspaceRecoveryCommand`: `inspect → prepare → attest → complete`) without bypassing fences.
4. **Noisy Neighbor Leaderboard**: Cross-tenant Top-N table sortable by active Turns, active Runtimes, active SSE/ACP streams, `ma_output_capture` bytes, or 15m dispatch retries, with audited **Temporary Throttle / Release** override stored against `ma_tenant_quota` / admission guard.
5. **Schedules, Operations & Delivery Queues (`ma_operation`, `ma_schedule`, `ma_delivery`)**: Pending/expired-lease `ma_operation` counts, session journal pack/compaction lag, scheduler slot throughput vs. `maxSlotsPerTick`, and cross-tenant dead-letter `ma_delivery` counts.

### Internal API Contract (`/internal/managed-ops/v1/*`)

All routes reside under `/internal/managed-ops/v1/*`, so `PublicSurface.internal(request)` locks them to the internal listener. Every data and mutation controller method invokes `OperatorCredential.require(request, properties, server)` before reading or mutating state; the three static console shell assets (`ui`, `ui/styles.css`, `ui/app.js`) require only the loopback internal listener (`OperatorCredential.requireLoopback`) so a browser can load the token prompt, and contain no tenant or fleet data.

| Endpoint                                                    | Purpose                                                                                                | Mutating / Audited            |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------- |
| `GET /internal/managed-ops/v1/cluster/summary`              | Control-plane, backing-store, and Micrometer low-cardinality snapshot                                  | Read-only                     |
| `GET /internal/managed-ops/v1/harness/fleet`                | `ma_harness_boot` leases, `ma_harness_contract` convergence, `ma_harness_request` queue depth          | Read-only                     |
| `POST /internal/managed-ops/v1/harness/{instanceId}:drain`  | Mark Harness instance draining / undrained (`{ draining: boolean, reason, idempotencyKey }`)           | Mutating + `ma_ops_audit_log` |
| `GET /internal/managed-ops/v1/recovery/inbox`               | Paginated `RECOVERY_BLOCKED`/`LOST`/`OPERATOR_RECOVERY` bindings, fenced storages, cleanup retries     | Read-only                     |
| `GET /internal/managed-ops/v1/runtime/work`                 | What still runs on one Worker (`?provisionRequestId=`), asked before a platform deletes its container  | Read-only                     |
| `GET /internal/managed-ops/v1/tenants/top`                  | Top-N tenant leaderboard (`?sortBy=turns\|runtimes\|streams\|storage\|retries&limit=20`)               | Read-only                     |
| `POST /internal/managed-ops/v1/tenants/{tenantId}/throttle` | Apply or lift temporary tenant admission cap (`{ maxActiveTurns, expiresAt, reason, idempotencyKey }`) | Mutating + `ma_ops_audit_log` |
| `GET /internal/managed-ops/v1/queues/summary`               | `ma_operation`, `ma_schedule`, `ma_delivery`, and journal lag aggregates                               | Read-only                     |

## Design Decisions & Rationale

1. **Dual-surface physical separation over role-toggled single page.** Hiding SRE tabs behind a frontend feature flag in the public Web Shell invites accidental bundle leakage and IDOR bugs. Separating `/api/agent/web-shell/v1/status/*` from `/internal/managed-ops/v1/*` reuses `PublicSurface.internal(...)` + `OperatorCredential` so the network/listener layer itself enforces isolation.
2. **Reuse `ma_workspace_access` (`READER`/`OPERATOR`/`OWNER`) instead of inventing a new Tenant Admin role now.** Every workspace-scoped authorization check already exists and is battle-tested across `WebShellAgentController`, `ManagedChannelController`, and `WorkspaceDiscoveryController`. Adding a global tenant-admin role later is purely additive.
3. **Pre-aggregated `ma_usage_rollup_hourly` instead of online log/journal scans.** Single-host `UsageDashboardTab` hit 26–30s latency on large local corpora (see `usage-dashboard-latency-and-compact-cache.md`). In a multi-tenant SQL database, online scans over `ma_message` or `ma_session_journal_tx` would contend directly with Turn admission. Hourly rollups keep `status/usage/query` O(days × workspaces × models) and fast.
4. **Never probe or wake idle Runtimes from status endpoints.** Status polling is passive observation. Treating persisted `READY` rows with their `last_health_at` timestamp respects `packages/managed-agent-server/AGENTS.md` and avoids thundering-herd cold starts when many users open Web Shell.
5. **Rebrand tenant UI from "Daemon Status" to "Service Status" (`运行状态`).** Multi-tenant users have no daemon process; exposing daemon terminology causes confusion with local `qwen serve`. Local fused mode keeps `DaemonStatusDialog` + `ManagedLocalOpsCard` untouched.

## Constraints & Risks

- **Module architecture & class-size ratchets (Java)**: `persistence` stores must stay under `ClassSizeRatchetTest` thresholds (`< 800` lines each); `control-plane` must remain SQL-free; `contracts` must remain Spring/SQL-free. Split into focused stores (`ManagedStatusQueryStore`, `ManagedUsageRollupStore`, `ManagedOpsQueryStore`).
- **Bundle isolation & file-size ratchets (TypeScript)**: `build-artifact.test.ts` enforces zero daemon runtime in `managed-host`. Never import from `@qwen-code/web-shell/daemon-react-sdk` or `DaemonClient` inside `components/managed/status/` or neutral primitives.
- **React 18/19 & Portal scoping**: All Radix dialogs/menus/tabs in `ManagedStatusDialog` must use `React.forwardRef` where ref-sensitive and render portals into `useWebShellPortalRoot()`.
- **Rollup write amplification**: Updating `ma_usage_rollup_hourly` synchronously inside the Turn commit transaction could create row-lock hotspots on popular `(tenant_id, bucket_hour_ms, workspace_id, model_key)` rows. Mitigate by updating rollups asynchronously in bounded batches (or post-settlement upsert with retry) and tolerating a few seconds of eventual consistency on the Usage tab.
- **Noisy-neighbor query cost on Surface B**: `GET /internal/managed-ops/v1/tenants/top` aggregates across tenants; bound it with indexed group-bys and a short 10–15s server-side cache so ops polling cannot stress MySQL.

## Parallelizable Implementation Slices (S1–S6)

Slices are designed with minimal file overlap so independent slices can be developed and reviewed in parallel:

| Slice  | Layer & Module                                                      | Scope                                                                                                                                                                                                                                                                                                  | Dependencies                                                                 |
| ------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| **S1** | Java (`persistence`, `control-plane`, `server`)                     | `ma_tenant_quota` schema + `ManagedStatusQueryStore` + `ManagedStatusController` (`status/summary`, `status/sessions/query`, `status/incidents/query`, `channel-deliveries/retry`) with strict `ma_workspace_access` & zero-physical-leak tests                                                        | None (foundational)                                                          |
| **S2** | Java (`persistence`, `control-plane`, `server`)                     | `ma_usage_rollup_hourly` schema + post-settlement rollup writer + `status/usage/query` & `status/performance/query` endpoints + cache-coverage honesty tests                                                                                                                                           | None (parallel with S1)                                                      |
| **S3** | Web Shell (`components/dialogs`, `components/managed/status`)       | Extract neutral `UsageDashboardView` + `ManagedStatusProvider` interface & `JavaManagedAgentProvider` client bindings + `ManagedStatusDialog` (4 tabs, role gating, Support Bundle export, 5-locale catalog, mobile layout) + `ManagedStandaloneSidebar` compact status trigger & alert strip          | OpenAPI/wire contract from S1/S2 (can build against typed mocks in parallel) |
| **S4** | Java (`persistence`, `control-plane`, `server`)                     | `ma_ops_audit_log` schema + `ManagedOpsQueryStore` + `ManagedOpsController` (`/internal/managed-ops/v1/*`: cluster summary, Harness fleet + drain, recovery inbox, noisy-neighbor Top-N + temporary throttle, queues summary) gated by `OperatorCredential`                                            | None (parallel with S1–S3)                                                   |
| **S5** | Internal Ops UI (standalone internal app/package or internal route) | Platform Fleet Ops UI consuming `/internal/managed-ops/v1/*` (5 domains, inline-confirmed Drain/Throttle, audit log view), strictly excluded from public `managed-host` bundle                                                                                                                         | S4                                                                           |
| **S6** | Integration & E2E verification                                      | Cross-language contract generation (`managed-agent-api.ts`), real isolated Java + Playwright Chromium desktop/mobile E2E across `OWNER`/`OPERATOR`/`READER`, negative security tests (cross-tenant isolation, `READER` mutation denial, zero physical-field leakage, `managed-host` zero-daemon check) | S1 + S2 + S3 (+ S4/S5 for Ops checks)                                        |

## Validation Plan

1. **Java unit, architecture & MySQL integration tests** (`packages/managed-agent-server`):
   - `ModuleArchitectureTest` and `ClassSizeRatchetTest` pass.
   - Both Checkstyle passes (`mvn checkstyle:check checkstyle:check@runtime-broker-checkstyle`) pass.
   - Focused tests verify:
     - Cross-tenant isolation and `ma_workspace_access` role enforcement (`READER` denied mutations, `owner_only` isolation, unknown/foreign workspace returns uniform fail-closed error).
     - Negative redaction assertions on every Surface A JSON payload (absent: `pid`, `runtime_endpoint`, `binding_id`, `boot_id`, absolute filesystem path, stack trace).
     - `/internal/managed-ops/v1/*` data and mutation endpoints reject non-loopback or missing/invalid `OperatorCredential` with `403 operator_credential_required`; static UI shell assets require loopback only so the browser can load the token prompt.
     - `ma_usage_rollup_hourly` preserves `cache_known_prompt_tokens` and never manufactures `0%` for unknown-cache models.
     - Status reads never invoke Runtime provision/health-probe calls for `IDLE` bindings.
2. **Web Shell unit, bundle & typecheck gates**:
   - `npm run build && npm run typecheck` at repository root.
   - Vitest suites for `ManagedStatusDialog` (all 4 tabs, role gating, batch cancel confirmation, Support Bundle redaction, 5 locales), `UsageDashboardView` daemon parity regression, and `build-artifact.test.ts` (confirming `managed-host` stays daemon-free).
3. **Real browser E2E (Playwright headless Chromium)**:
   - Desktop (`1280×800`) and mobile (`390×844`) visual and interaction tests covering healthy state, alert state (`RECOVERY_BLOCKED` + failed delivery + pending approval), role switching (`OWNER`/`OPERATOR`/`READER`), and dark/light themes, with before/after screenshots.

## Acceptance Criteria

- Standalone `ManagedAgentWebShell` exposes a compact `Service Status` entry in `ManagedStandaloneSidebar` that stays unobtrusive when healthy and surfaces a single-line actionable strip when degraded/blocked.
- Surface A displays accurate workspace-scoped overview, pre-aggregated usage, latency/queue SLOs, and active-session triage with inline role-gated actions (`OWNER`/`OPERATOR` vs. `READER`), and passes automated zero-physical-leak assertions.
- Single-host `DaemonStatusDialog` (including `UsageDashboardTab` and local fused `ManagedLocalOpsCard`) exhibits zero functional or visual regressions.
- Surface B (`/internal/managed-ops/v1/*`) is unreachable on the public listener, requires `OperatorCredential`, records every Drain/Throttle mutation in `ma_ops_audit_log`, and surfaces Harness fleet, recovery inbox, queue health, and noisy-neighbor Top-N accurately.
- Both `en` and `zh-CN` design docs remain synchronized as slices S1–S6 progress from `Proposed` to `Implemented`.

## Open Questions

1. **External host embedding (future)**: When embedded in a host platform (such as DataWorks), should quota ceilings and external scheduler health be pushed into `ma_tenant_quota` via an internal operator sync route, or injected via an optional host provider callback on `<ManagedAgentWebShell />`?
2. **Surface B UI packaging**: Should Surface B's frontend live in a dedicated private/internal package (e.g., `packages/managed-ops-ui`) or be served directly as static assets only on `managed-agent-server`'s internal listener port?
3. **Tenant Admin extension**: If a future product phase introduces cross-workspace Tenant Admins, `AuthenticatedTenantActor` can add an explicit `Set<String> tenantRoles()` method without breaking any S1–S3 wire schema (simply unlocking an "All Tenant Workspaces" scope and per-actor usage breakdown).
