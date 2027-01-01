# Scheduled Task External Webhook Triggers, Delivery Logs, and Starter Templates

> Language: **English** | [中文](scheduled-task-webhooks-and-templates.zh-CN.md)

## 1. Motivation & Goals

Durable scheduled tasks in `qwen serve` and Web Shell previously supported only cron-based triggers (with optional shell gates) and manual runs. Two recurring user workflows remained high-friction:

1. **Cold-start authoring**: users creating common repository automation tasks (daily PR patrol, dependency security audit, docs drift check, weekly progress digest) had to author prompts and cron schedules from scratch.
2. **External event triggers**: users wanting an existing scheduled task to react to external CI, GitHub, or deployment HTTP events had to either poll with cron or expose the daemon's global operator bearer token to third-party callers.

Templates and webhooks span `qwen serve`, `@qwen-code/sdk` and `@qwen-code/web-shell`. They preserve the scheduled task schema and Managed OpenAPI contracts.

## 2. Scope & Non-Goals

### In Scope

- **Starter automation templates** inside the Web Shell "New scheduled task" modal (zero permanent footprint on the main task list).
- **Per-task external webhook triggers** on `qwen serve`:
  - High-entropy per-task secret (`qwh_...`, 256-bit) supporting **Bearer** (`Authorization: Bearer` / `X-Qwen-Webhook-Secret`) or **HMAC-SHA256** (`X-Qwen-Signature-256` / `X-Hub-Signature-256`) authentication via constant-time comparison.
  - Plaintext secret displayed **once** on initial secret creation and secret rotation; masked (`secretPreview`) everywhere else (task list, webhook GET, logs).
  - Lightweight event-type and dot-path JSON payload filtering (`equals`, `not_equals`, `contains`, `starts_with`, `ends_with`, `exists`, `not_exists`, `in`; `all` / `any` combinator).
  - Per-task sliding-window rate limiting, concurrency protection, payload size cap (256 KiB), sensitive header allowlisting, and recursive payload secret redaction/truncation (512 chars).
  - Bounded delivery log persistence (up to 50 recent authenticated deliveries per task) and cascade cleanup when a task is deleted.
- **SDK types & REST helpers** (`@qwen-code/sdk/daemon`) and **Web Shell UI** (`ScheduledTaskWebhookDialog`, localized across all 5 Web Shell languages in a dedicated message module with a transcript stub).

### Non-Goals

- The `scheduled_tasks.json` schema stays unchanged. Webhook credentials stay out of core cron tools. See [Durable scheduled task storage](./durable-cron-storage.md) for the storage move in `packages/core`.
- No changes to `packages/managed-agent-server` or Managed OpenAPI contracts (`scheduled_task_webhooks` is registered as `NO_MANAGED_EQUIVALENT` in `capability-parity.ts`).
- No outbound webhook delivery or third-party OAuth app registration.

## 3. Capability Advertisement

- Capability tag: `scheduled_task_webhooks` (`since: 'v1'`, exported as `SCHEDULED_TASK_WEBHOOKS_CAPABILITY` from `@qwen-code/sdk/daemon`).
- Advertised conditionally when `hostedHarness !== true` and suppressed under `executionSandboxEnabled`.
- External trigger endpoints are mounted only when `!sandboxed && opts.profile !== 'hosted-harness'`.

## 4. Route Ownership & Trust Boundaries

Every added route has an explicit ownership class and never falls back to the primary runtime on workspace resolution failure:

| Route                                                                | Auth Gate                                    | Ownership Class    | Trust & Isolation Behavior                                                                                                                                                                                               |
| -------------------------------------------------------------------- | -------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /scheduled-tasks/:id/webhook`                                   | Daemon `bearerAuth`                          | `legacy-primary`   | Resolves primary runtime + open generation guard. Never returns plaintext `secret`.                                                                                                                                      |
| `PUT /scheduled-tasks/:id/webhook`                                   | Daemon `bearerAuth` + `mutate()`             | `legacy-primary`   | Rejects legacy-unsupported or one-shot (non-recurring) tasks (`409`). Returns plaintext `secret` only when newly generated.                                                                                              |
| `POST /scheduled-tasks/:id/webhook/rotate-secret`                    | Daemon `bearerAuth` + `mutate()`             | `legacy-primary`   | Rotates 256-bit secret atomically and returns plaintext `secret` once.                                                                                                                                                   |
| `DELETE /scheduled-tasks/:id/webhook`                                | Daemon `bearerAuth` + `mutate()`             | `legacy-primary`   | Removes webhook config and delivery history.                                                                                                                                                                             |
| `GET /scheduled-tasks/:id/webhook/deliveries`                        | Daemon `bearerAuth`                          | `legacy-primary`   | Returns up to 50 newest redacted deliveries.                                                                                                                                                                             |
| `POST /scheduled-tasks/:id/webhook/trigger`                          | Pre-`bearerAuth` per-task secret             | `legacy-primary`   | Pre-auth IP rate limit (when daemon rate limiting is enabled) → 256 KiB raw body → constant-time Bearer/HMAC auth → per-task rate/concurrency guards → dispatch.                                                         |
| `GET/PUT/DELETE /workspaces/:workspace/scheduled-tasks/:id/webhook*` | Daemon `bearerAuth` (+ `mutate()` on writes) | `selected-runtime` | Uses `resolveWorkspaceRuntimeWithLiveCompatibilityFromParam` + `requireTrustedWorkspaceRuntime`; unknown (`400`), untrusted (`403`), draining/bootstrapping/removed (`503`) fail closed without falling back to primary. |
| `POST /workspaces/:workspace/scheduled-tasks/:id/webhook/trigger`    | Pre-`bearerAuth` per-task secret             | `selected-runtime` | Same strict `selected-runtime` + trust resolution before reading workspace-isolated storage; shares the process-level per-task guard with primary so aliases cannot bypass rate/concurrency caps.                        |

## 5. Storage & Security Architecture

### 5.1 Workspace-Isolated Private Files

Webhook settings and delivery history stay in `<runtime>/tmp/<project-hash>/` so existing stores remain accessible when the schedule moves to `<runtime>/cron/<project-hash>/`. Within `Storage.runWithResolvedRuntimeBaseDir(target.runtimeBaseDir, ...)`, `new Storage(workspaceCwd).getProjectTempDir()` selects the project temp directory. The keepalive watches both directories and shares one debounce timer.

- `scheduled-task-webhooks.json` (`0o600`, atomic temp-file + rename, in-process queue plus cross-process `<file>.lock` covering each read-modify-write)
- `scheduled-task-webhook-deliveries.json` (`0o600`, atomic write, capped at 50 deliveries per `(taskId, sessionId, webhookId)` instance key, ordered by `receivedAt` descending)

Both store mutations and cleanup use the same cross-process lock path/order so concurrent daemons sharing a workspace never lose each other's records. Lock files carry an owner token and live-PID check so a live writer is never reclaimed merely for age; commits verify ownership before writing and releases only unlink their own token. Management mutations run the workspace generation guard before and after commit and restore the prior file state when the generation closes or a later commit fails (`503 workspace_runtime_unavailable`); delete commits the webhook config before pruning delivery history so a config-write failure preserves original history, while unreadable delivery storage still rejects the direct delete without touching config.

Keeping secrets out of `scheduled_tasks.json` prevents agent-side `cron_list` tools from ever reading webhook credentials. Delivery history and latest-delivery summaries are scoped to the webhook instance id, so a deleted-and-recreated webhook never inherits stale rows from a previous instance. Deleting a scheduled task via `DELETE .../scheduled-tasks/:id`, deleting a bound session, or consuming a one-shot task cascades deletion of its webhook config even when the delivery store is unreadable; stale delivery rows stay keyed by their original `(taskId, sessionId, webhookId)` and a reconciliation pass (driven by Serve list/management reads and the scheduled-task keepalive/watcher) cleans orphaned webhook configs and delivery rows after any durable task deletion, including `cron_delete`, without touching later instances or other tasks. Reconciliation and delivery pruning skip a missing task or webhook config file instead of treating it as an empty store, so a temporarily moved file keeps its recoverable data; a present empty task list still cleans orphans. A successful config commit writes a `scheduled-task-webhooks.json.initialized` marker (first-write marker failures roll back the config/deliveries file write and surface `webhook_store_unreadable`, while an existing marker is not rewritten); once initialized, a missing config makes reads and upserts fail closed with `webhook_store_unreadable`, and direct delete reports a retryable error instead of claiming deletion while confirming `{ deleted: false }` only for an uninitialized absent store. Config reads/upserts also re-open an existing file to recover from a transient read-time `ENOENT`; if the file exists on disk but both reads still report `ENOENT`, the store fails closed even without an initialized marker so markerless legacy stores are never overwritten from an empty snapshot. Rotation uses the same fail-closed classification and additionally fails closed with `webhook_store_unreadable` whenever a null config read coincides with an existing config file on disk. Direct `DELETE .../webhook` (`throwOnIndeterminateMissing`) applies the same existing-file or initialized-marker check before returning `{ deleted: false }`, so a markerless but present config is never reported as unconfigured during a read-fault window. Delivery appends, delivery-list reads, and direct `DELETE .../webhook` cleanup retry a transient missing delivery file and fail closed with `webhook_store_unreadable` when the file exists or history was initialized; appends otherwise skip with a reported error rather than overwriting from an empty snapshot, and task-list latest-delivery summaries degrade to no latest delivery. Stored delivery entries are validated for required fields, status enum, timestamps, optional text fields, and string header maps; structurally malformed entries fail closed with `webhook_store_corrupt` and preserve the file bytes. `PUT .../webhook`, `DELETE .../webhook`, and a `PATCH .../scheduled-tasks/:id` one-shot conversion share a cross-process per-workspace/task transition lock stored in a `webhook-task-locks/` directory under the resolved target runtime temp root (resolved by `Storage.getGlobalTempDir()` inside `runWithScheduledTaskTarget`), and cleanup paths acquire the same lock inside that runtime context. Daemons sharing a target runtime dir therefore still serialize when their default runtime dirs or `TMPDIR` values differ (such as under systemd `PrivateTmp`), while the lock directory stays outside the per-project cron directory so deleting a missing task never creates workspace storage directories. Concurrent requests cannot leave a one-shot task with a live webhook (`409 task_has_webhook` or `409 webhook_requires_recurring`). Lock acquisition timeouts and lock read/write I/O failures surface as structured `webhook_store_unreadable` errors on webhook management routes and on task `PATCH`/`DELETE` routes alike. Webhook management writes share a 24-second request deadline (below the 30-second client action timeout), reconciliation cleanup uses a bounded 750 ms lock wait, and expired writes are rejected at lock acquisition or pre-commit ownership checks before mutating config or secrets, so a client timeout cannot race a late server-side rotation/commit. Direct `DELETE .../webhook` surfaces `webhook_store_unreadable`/`webhook_store_corrupt` (`500`) without removing config when delivery cleanup cannot read the deliveries store, so callers can retry after fixing the store.

Readers use the configuration lock to avoid observing changes that can still roll back. The 24 s write deadline starts before reconciliation. Cleanup shares a 750 ms budget across nested locks. Writers check ownership and the deadline immediately before renaming temporary files. A delivery append uses one validated snapshot to distinguish first creation from an update. Legacy files receive their initialization marker before replacement so that a full disk leaves the previous data intact. For a new file, marker failure removes only the newly created file. Webhook management writes keep a temporary copy of each existing file they replace under the same lock. A failure restores the copies by rename, even if the disk has no space to write the JSON again.

### 5.2 Authentication, Rate Limits, and Concurrency Guards

- **Constant-time verification**:
  - `bearer`: SHA-256 digest + `crypto.timingSafeEqual` against `Authorization: Bearer <secret>` or `X-Qwen-Webhook-Secret`.
  - `hmac_sha256`: `crypto.createHmac('sha256', secret).update(rawBody).digest()` + `crypto.timingSafeEqual` against `X-Qwen-Signature-256` or `X-Hub-Signature-256` (`sha256=<64 hex>`).
  - Secrets are never accepted via URL query parameters.
  - Trigger bodies are buffered as raw bytes for every request regardless of whether `Content-Type` is present (`type: () => true`), so omitted `Content-Type` headers neither bypass the 256 KiB cap nor break HMAC verification or JSON payload filters.
  - Failed credentials return `401 webhook_unauthorized` without writing to the delivery log, preventing unauthenticated callers from evicting legitimate history.
- **Per-task guards**:
  - Pre-auth IP throttling uses the daemon rate limiter when enabled (`--rate-limit`); authentication, the 256 KiB body cap, and the per-task guards below always apply.
  - Sliding-window rate limit (default 10 authenticated requests / 60 s per `(workspaceCwd, taskId, sessionId)`), returning `429 webhook_rate_limited` + `Retry-After`.
  - Concurrency cap (default 2 in-flight triggers per task) plus persistent-session pending-interaction guard, returning `429 webhook_concurrency_limited`.
- **Payload filtering safety**:
  - Field paths reject `__proto__`, `constructor`, and `prototype` segments, cap depth at 8, and traverse objects strictly via `Object.hasOwn`.
- **Redaction & prompt-injection isolation**:
  - Only allowlisted non-sensitive headers (`content-type`, `user-agent`, `x-github-event`, `x-github-delivery`, `x-qwen-event`, `x-event-type`) are recorded, and their values pass the same inline secret redaction before storage.
  - Sensitive JSON keys (`secret`, `token`, `password`, `api_key`, `authorization`, `credential`, `cookie`, `signature`, etc.), inline bearer/token strings and multiline `Authorization` continuation lines, quoted/triple-quoted values, and URL userinfo credentials (`scheme://user:password@host`, empty-username `scheme://:password@host`, and token-only `scheme://token@host`) are replaced with `[REDACTED]`, then code-point-safely truncated to 512 characters.
  - The extracted event type and filter reasons pass the same inline secret redaction before being recorded in deliveries, returned by APIs, or embedded in triggered prompts.
  - Triggered prompts wrap the redacted event metadata and payload preview inside `<external_webhook_payload untrusted="true">...</external_webhook_payload>` (escaping closing tags) with an explicit instruction to treat it strictly as untrusted data.

### 5.3 Execution Dispatch

- **Latest-state revalidation**: triggers capture `receivedAt` at request receipt and re-read the latest persisted task under the task-file lock (after any queued PATCH) to re-check enabled state, recurring/running mode, legacy gates, and prompt, generating the dispatched prompt from that latest task. `persistent` triggers re-read the task again after awaiting `resumeSession` and before sending.
- **Runtime generation recheck**: after awaiting fresh-session spawn or session resume, the workspace generation guard is checked before `sendPrompt`; a closed generation returns `503 workspace_runtime_unavailable` and tears down a newly spawned child session without recording a run.
- **`per_run` tasks**: validates a task snapshot under the task-file lock, spawns a fresh thread child session via `dispatchTaskToFreshSession` (titling it with the trigger `receivedAt`, not a stale `lastFiredAt`), and re-validates ownership/enabled state/mode/model/latest prompt under the task-file lock before the first send; a model change aborts with `409 webhook_task_changed` and tears down the unused child. No provisional run entry is persisted: only after prompt admission is a run entry (`runId`, `kind: 'manual'`, child `sessionId`) atomically appended, capped to the newest 20 runs, and `lastFiredAt` advanced. Aborted or failed triggers leave existing run history untouched.
- **`persistent` tasks**: checks the bound session summary (reviving dormant sessions via `bridge.resumeSession` when supported), then inside the task transition lock re-reads the latest task, re-checks the session summary (workspace match, active turn, pending user interactions), sends the webhook prompt via `bridge.sendPrompt`, atomically appends the run and updates `lastFiredAt`, and records `status: 'triggered'`. A session that becomes busy or gains pending interactions while a trigger waits is rejected (`429 webhook_concurrency_limited`/`409 session_workspace_mismatch`).
- **Post-admission settlement**: once `sendPrompt` admits the prompt, run-history settlement and `lastFiredAt` updates are no longer gated on the generation guard, so a runtime that closes after admission still records the accepted run (with child session attribution) instead of leaving an unsettled provisional record.
- **Monotonic timestamps**: `lastFiredAt` updates use `max(existing, now)` so delayed triggers never move recent timestamps backwards; delivery history is retained by `receivedAt` descending and latest-delivery summaries pick the maximum `receivedAt`.

After spawn, the child title and group come from the same revalidated task as its prompt. Clearing the name uses the latest prompt for the title.

## 6. Web Shell UX & Starter Templates

### 6.1 Starter Templates (Zero Permanent Footprint)

- Rendered **only inside the "New scheduled task" dialog** (`editingId === null`), never permanently on the task list view.
- Four built-in templates (`scheduled-task-templates.ts`):
  1. **Daily PR patrol** (`0 9 * * *`)
  2. **Dependency security audit** (`30 9 * * 1`)
  3. **Docs drift check** (`0 10 * * 3`)
  4. **Weekly progress digest** (`0 17 * * 5`)
- Clicking a template populates `name`, `prompt`, and schedule builder state; all fields remain freely editable before creation.

### 6.2 Webhook Configuration & Delivery Log Dialog

- Each task card exposes a compact `Webhook` icon button in the existing card action bar when `scheduled_task_webhooks` is advertised (no extra row added to cards).
- `ScheduledTaskWebhookDialog` uses `DialogShell` (`useWebShellPortalRoot()`), shared shadcn primitives (`Button`, `Input`, `Badge`, `Switch`), and a `React.forwardRef` `WebhookCopyButton` for copy actions.
- Two tabs: **Configuration** (enable switch, trigger URL copy, auth mode selector, one-time secret + cURL copy banner, confirmed secret rotation, event-type list + payload condition builder, confirmed removal) and **Deliveries** (refreshable list of up to 50 recent deliveries with status badges, collapsible redacted payload/header preview, and "Open session" shortcut).
- Save, rotate, and remove share one in-flight submission lock (mutually exclusive, buttons disabled, and dialog dismissal — Escape, backdrop, close button — disabled while in flight so a one-time rotation secret cannot be lost); rotation only updates secret metadata and save responses only backfill fields not edited while the request was pending, preserving unsaved draft edits. One-shot tasks show the recurring-only limitation and cannot save. Event type names loaded from the server round-trip unchanged when the field is not edited (comma-containing names keep their original array). Config loading clears as soon as the config request settles; the initial delivery fetch runs independently, and delivery list fetches (initial fetch and tab/refresh reloads) carry a request sequence so an older response cannot overwrite newer results or clear the loading state early, while a config retry invalidates delivery loads started before the reset.
- Localized via dedicated `scheduled-task-webhook-messages.ts` across all 5 Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with a `.transcript-stub.ts` entry in `vite.lib.config.ts`.

While a write is pending, the Deliveries tab is disabled to prevent navigation away from a one-time result. The filter controls wrap on narrow screens.

## 7. Acceptance Criteria

1. Creating a task from a starter template pre-fills name, prompt, and schedule inside the create modal without adding permanent UI to the main list, and edits before save are preserved.
2. Enabling or rotating a webhook returns the plaintext secret exactly once; `GET /scheduled-tasks`, `GET .../webhook`, and delivery logs never expose plaintext secrets or sensitive headers.
3. Both Bearer and HMAC-SHA256 triggers authenticate in constant time without the daemon operator token, evaluate event/payload filters accurately, reject prototype-pollution paths, enforce per-task rate/concurrency/body-size limits, and dispatch both `per_run` and `persistent` tasks.
4. Workspace-scoped webhook routes remain strictly inside the resolved trusted runtime and fail closed on unknown, untrusted, or draining workspaces without falling back to the primary runtime.
5. Deleting a scheduled task cascades deletion of its webhook configuration and delivery history.
6. All affected unit, i18n, capability-registry, parity, and execution-sandbox tests pass alongside typecheck and lint.
