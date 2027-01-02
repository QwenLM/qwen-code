# `qwen serve` HTTP protocol reference

Stage 1 of the [qwen-code daemon design](https://github.com/QwenLM/qwen-code/issues/3803). All routes live under the daemon's base URL (default `http://127.0.0.1:4170`).

This reference describes HTTP routes and SSE framing. Read it together with
the [typed event schema](./daemon/09-event-schema.md) for payload contracts,
resync reasons, and history anchors, the
[event bus and replay guide](./daemon/10-event-bus.md) for delivery and
backpressure, and [capabilities and versioning](./daemon/11-capabilities-versioning.md)
for the existing `v1` protocol and compatibility rules. The
[daemon documentation index](./daemon/00-index.md) links the full contract set.

## Authentication

When the daemon was started with `--token` or `QWEN_SERVER_TOKEN` — or bound non-loopback with neither, which generates an ephemeral bearer and prints it once at startup — **every normal API route except `/health` on ordinary loopback binds** must carry:

```
Authorization: Bearer <token>
```

Without a configured token on the loopback default, the header is optional and requests arriving through the primary listener have full operator API authority. Workspace trust, session ownership, `X-Qwen-Client-Id`, permission, feature, validation, and resource checks still apply. Token comparison is constant-time. 401 responses are uniform across `missing header` / `wrong scheme` / `wrong token`.

**`--open-with-auth`.** This default-off CLI mode requires a loopback bind and an available Web Shell. It reuses the normal `--token`-over-`QWEN_SERVER_TOKEN` selection, or generates 32 random bytes encoded as base64url before daemon startup when that selection is empty. The browser receives the selected bearer through `#token=` and stores it per tab; the protocol and middleware see an ordinary configured token. Fragment delivery keys on the resolved token, not on this flag: any `--open` launch attaches the resolved bearer — configured or generated — to the launched URL's `#token=` fragment (visible to local users via `ps` / `/proc`, as the launcher warns), so a non-loopback bind with bare `--open` hands its generated bearer to the browser the same way; this flag's distinct contributions are token _generation_ on loopback and the browser-ineligible manual-URL fallback. Only direct embedded callers that ignore `RunHandle.resolvedToken`, and clients that never launch a browser, receive no automatic credential. Browser-ineligible environments print the secret-bearing fragment URL for manual opening. Loopback `/health` and static Web Shell assets retain the exemptions described below; `--require-auth` still gates `/health`.

Channel webhook ingress (`POST /channels/:channelName/webhooks/:source`) is separate from this bearer contract in every mode. When mounted, it is registered before `bearerAuth` and authenticates with its configured `x-qwen-webhook-secret`; rotating the daemon bearer does not rotate webhook source secrets.

**`/health` exemption** (Bctum): on loopback binds (`127.0.0.0/8` / `localhost` / `::1` / `[::1]`) `/health` is registered BEFORE the bearer middleware, so liveness probes inside the pod don't need to carry the token even when the daemon was started with `--token`. Non-loopback binds (`--hostname 0.0.0.0` etc.) gate `/health` with the other normal API routes — see the [`GET /health`](#get-health) section for the rationale.

**`--require-auth` (#4175 PR 15).** Pass this flag at boot to extend the "must have a token" rule to loopback as well. Boot fails when no token source resolves — on loopback that means `--token`, `QWEN_SERVER_TOKEN`, or `--open-with-auth` (which installs its own generated token before boot, so `--require-auth --open-with-auth` starts). The fail-fast is loopback-only: a non-loopback bind resolves the ephemeral bearer it generates when neither configured source is present, and that satisfies the flag. The `/health` exemption is dropped either way, so `/health` also requires `Authorization: Bearer …`.

When the flag is on, the global `bearerAuth` middleware gates **every normal API route** — including `/health` and `/capabilities`. Channel webhook ingress remains independently shared-secret-authenticated, and Web Shell document and asset routes remain pre-auth. An **unauthenticated** client therefore cannot pre-flight `caps.features` to discover that auth is required: the discovery surface for that case is the **401 response body** itself (uniform across bearer-gated routes per the [Authentication](#authentication) section). The `require_auth` capability tag is a **post-authentication confirmation** — once a client successfully authenticates and reads `/capabilities`, the tag's presence confirms the daemon was started with `--require-auth` (useful for audit / compliance UIs and for SDK clients to surface "this deployment is hardened" in a settings panel). Strict mutation routes accept trusted-loopback primary-listener requests, bearer-authenticated requests, or paired Local Control requests. Non-trusted token-less embeds still receive `401 { code: "token_required", error: "…" }`; with `--require-auth`, global bearer middleware rejects first with the legacy `Unauthorized` body.

**`--allow-origin <pattern>` (T2.4 [#4514](https://github.com/QwenLM/qwen-code/issues/4514)).** Browser clients hitting the daemon cross-origin are blocked by default — the runtime `allowOriginCors` wall is installed unconditionally, so with no `--allow-origin` (an empty allowlist) a request carrying an `Origin` header still receives the readable `403 {"error":"Request denied by CORS policy","code":"cors_origin_denied"}` with the rejected origin echoed in `Access-Control-Allow-Origin` and `Vary: Origin` (see below) so the Web Shell can classify the denial, because CLI/SDK clients never send `Origin` and the daemon treats its presence as a sign the request came from a browser context the operator has not opted into. The pre-runtime bootstrap `denyBrowserOriginCors` wall and `Origin: null` under either wall return the bare `403 {"error":"Request denied by CORS policy"}` without `code` or `Access-Control-*` headers (`Vary: Origin` is still set). One exception precedes the wall on a non-loopback bind with a token: a same-origin request (`Origin` equal to the direct socket scheme plus the normalized `Host` authority) is bearer-authenticated and its `Origin` stripped **on the primary listener** — with a valid bearer the route's own status follows, with a missing or invalid bearer a `401`, **except the pre-auth Web Shell document, `/assets/*`, `/manifest.webmanifest`, `/sw.js`, and `/mcp-app-sandbox` routes, which are served without a credential as in every other mode** — and only cross-origin or non-matching `Origin` values keep the `403` envelope. Pass `--allow-origin <pattern>` (repeatable) at boot to seed the allowlist. Each pattern is either:

- The literal `*` — admit any origin. **Risky**: boot refuses when `*` is configured but no bearer token resolves. The guard reads the _resolved_ token — `--token`, `QWEN_SERVER_TOKEN`, `--open-with-auth`'s generated loopback token, or the ephemeral bearer a non-loopback bind generates when neither configured source is present — so this refusal is loopback-only. The boot breadcrumb emits a stderr warning when `*` is in the list. **Recommendation**: pair with `--require-auth` on loopback binds so `/health` is also gated by the bearer — it's registered before the bearer middleware on loopback by default (so k8s/Compose probes can reach it without a token), and a `*` allowlist makes it reachable from any cross-origin browser. `--require-auth` still leaves the Web Shell static assets (`/`, `/assets/*`, `/manifest.webmanifest`, `/sw.js`, and `/session/:id`, `/plugins`, `/channels`, `/channel-events`, `/live`, `/scheduled-tasks`, `/pr-watches`, `/goals`, `/artifacts`, and `/settings` document navigations) pre-auth on loopback by design — they are mounted before the bearer middleware — so under a `*` allowlist they remain readable from any cross-origin browser; `--no-web` removes that surface. On non-loopback binds the bearer is already mandatory at boot and `/health` is registered behind it. Normal API routes are bearer-gated, channel webhook ingress retains its own shared-secret gate, and Web Shell static assets (`/`, `/assets/*`, `/manifest.webmanifest`, `/sw.js`, and `/session/:id`, `/plugins`, `/channels`, `/channel-events`, `/live`, `/scheduled-tasks`, `/pr-watches`, `/goals`, `/artifacts`, and `/settings` document navigations) remain pre-auth unless `--no-web` removes them.
- A canonical URL origin — `<scheme>://<host>[:<port>]`. **No trailing slash, no path, no userinfo, no query.** Boot refuses with `InvalidAllowOriginPatternError` if the entry fails the round-trip `new URL(pattern).origin === pattern`; the error message names the bad pattern and the canonical form. Strict-by-intent: silent normalization (e.g. trimming a trailing `/`) would let typos slip through and accept ambiguous input. Without a resolved token — which after generation means a loopback bind — HTTP(S) entries are limited to loopback hosts; a non-loopback browser origin requires a token because it can otherwise drive the full operator API, including code execution as the daemon user. Explicit browser-extension origins keep their existing tokenless local-automation path. Startup logs the authority granted to any tokenless allowed browser origin.

Matched origins receive the standard CORS response headers on every request:

```
Access-Control-Allow-Origin: <echoed origin>
Vary: Origin
Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS
Access-Control-Allow-Headers: Authorization, Content-Type, Cache-Control, X-Qwen-Client-Id, Last-Event-ID, X-Qwen-Event-Epoch, X-Qwen-Mux-Stream-Token, If-None-Match
Access-Control-Max-Age: 86400
Access-Control-Expose-Headers: Retry-After, ETag, X-Qwen-Event-Epoch, X-Qwen-SSE-Stream-Id, X-Qwen-Mux-Stream-Token
```

`Access-Control-Allow-Origin` echoes the request's origin verbatim (lowercase / uppercase as the browser sent it) rather than the literal `*`, even under the `*` pattern — browser caches key responses on it paired with `Vary: Origin`, and echoing leaves room to add `Access-Control-Allow-Credentials` in a later release without a schema change. The exposed headers let browser clients honor retry hints, read the `ETag` validator needed for conditional GET revalidation (see below), retain the SSE epoch, and correlate accepted physical streams. On remote-access listeners and managed-web gateways (`includeAcpHeaders: true`), the same middleware appends `Acp-Connection-Id` to the exposed list (and `Acp-Connection-Id, Acp-Session-Id` to the allowed request headers), so a gateway must preserve both the base list above and that augmented variant. `Access-Control-Allow-Credentials` is **NOT** sent today: configured daemon credentials use bearer-in-`Authorization`, which works cross-origin without `credentials: 'include'`; trusted-loopback authority needs no browser credential.

### Conditional GET revalidation (ETag / If-None-Match / 304)

Read-only catalog surfaces publish a validator so clients can revalidate instead of re-downloading an unchanged payload:

- `GET /capabilities` returns `ETag` with `Cache-Control: no-cache`.
- `GET /workspace/:id/sessions` and `GET /workspaces/:workspace/sessions` return a weak `ETag` (`W/"sl-…"`) with `Cache-Control: private, no-cache` on both the `200` and the `304` response.

A client that retained a payload and its validator sends `If-None-Match: <etag>` on the next read. When the validator still matches, the daemon answers `304 Not Modified` with an empty body and the same `Cache-Control` directive; the client must reuse its retained payload rather than treat the empty body as an empty catalog. When the catalog changed, the daemon answers `200` with a fresh body and a new validator. `private, no-cache` means a shared cache must not store the response and any cache must revalidate before reuse — it does not forbid the client from keeping its own copy for `If-None-Match`.

`ETag` is exposed through CORS (above) and `If-None-Match` is an allowed request header, so cross-origin browser clients can implement this contract. A gateway that strips `ETag` from `Access-Control-Expose-Headers` makes `response.headers.get('etag')` return `null` in the browser: the client then cannot retain a validator, every read stays a full `200`, and conditional revalidation silently never happens. Gateways must therefore forward the exposed-header list verbatim, including the ACP-augmented variant.

OPTIONS preflight requests (OPTIONS with `Access-Control-Request-Method` or `Access-Control-Request-Headers`) short-circuit with `204 No Content` plus the headers above. This is the conventional CORS pattern and is safe — the preflight only confirms which methods/headers the daemon will accept; the actual subsequent request still runs the Host gate and then either bearer/listener authority or the channel webhook shared-secret gate before any state is read or mutated. Plain OPTIONS requests from matched origins keep flowing downstream with CORS headers attached.

Origins that don't match the allowlist get `403 {"error":"Request denied by CORS policy","code":"cors_origin_denied"}` — the same `error` message as the default wall, so clients that already parsed the wall's response don't have to special-case allowlist-deployed daemons. The runtime wall also echoes `Access-Control-Allow-Origin: <rejected origin>` (with `Vary: Origin`) on this constant pre-auth body so a page making a simple, non-preflighted cross-origin request can read the denial and show an actionable message instead of an opaque network error. The body carries no credentials or allowlist detail, so the echo only tells the rejected origin that it was rejected. `Origin: null` and the bootstrap `denyBrowserOriginCors` wall keep the bare `403 {"error":"Request denied by CORS policy"}` without any `Access-Control-*` headers. Preflighted requests still fail opaquely in the browser (a non-2xx preflight is never readable from script), which is why diagnostic clients first send a simple GET.

The configured pattern list is intentionally NOT echoed in `/capabilities` — a browser client already knows its own origin (it called the daemon, after all), and surfacing the list would let an unauthenticated reader of `/capabilities` enumerate every trusted origin (useful recon for a misconfigured deployment). SDK clients gate on the `caps.features.allow_origin` tag for "this daemon honors cross-origin browser hits" without needing to know which specific origins.

Loopback self-origin requests (e.g. the Web Shell calling the daemon at the same `127.0.0.1:port`) are handled by a **separate** Origin-strip shim that runs BEFORE the CORS middleware and removes the `Origin` header for `127.0.0.1:port` / `localhost:port` / `[::1]:port` / `host.docker.internal:port` or the exact bound loopback address and port. It also accepts the scheme-matched port-less forms that browsers send for default ports: `http://host` on port 80 and `https://host` on port 443. These requests pass through regardless of `--allow-origin` configuration — operators don't need to list the daemon's own port to make the Web Shell work.

## Common error shape

5xx responses carry the original error's `code` and `data` when present (JSON-RPC style — the ACP SDK forwards `{code, message, data}` from the agent):

```json
{
  "error": "Internal error",
  "code": -32000,
  "data": { "reason": "model quota exceeded" }
}
```

Malformed JSON in a request body returns:

```json
{ "error": "Invalid JSON in request body" }
```

with status `400`.

`SessionNotFoundError` for an unknown session id returns:

```json
{
  "error": "No session with id \"<sid>\"",
  "sessionId": "<sid>",
  "code": "session_not_found"
}
```

with status `404`. A concurrent close uses `code: "session_closing"`.

`WorkspaceMismatchError` for a `POST /session` whose `cwd` doesn't canonicalize to a registered workspace returns `400` with:

```json
{
  "error": "Workspace mismatch: daemon is bound to \"…\"",
  "code": "workspace_mismatch",
  "boundWorkspace": "/path/the/daemon/uses/as-primary",
  "requestedWorkspace": "/path/in/the/request"
}
```

Use this to detect mismatch pre-flight: read `workspaceCwd` off `/capabilities` and omit `cwd` from `POST /session` (it falls back to the primary workspace), or when `multi_workspace_sessions` is advertised choose one of `workspaces[].cwd`.

`POST /session` past the daemon's `--max-sessions` cap returns `503` with a `Retry-After: 5` header and:

```json
{
  "error": "Session limit reached (20)",
  "code": "session_limit_exceeded",
  "limit": 20,
  "scope": "workspace"
}
```

When the effective daemon-wide total cap rejects a fresh session — `--max-total-sessions`, or the default described under `limits.maxTotalSessions` — the same response shape is returned with `"scope": "total"`.

Attaches to existing sessions are NOT counted toward the cap, so an idle daemon's reconnects keep working even when at-capacity.

If the ACP channel initialization budget expires before `newSession` is dispatched, `POST /session` returns `504` with `Retry-After: 5` and:

```json
{
  "error": "AcpSessionBridge initialize timed out after 10000ms",
  "code": "init_timeout",
  "errorKind": "init_timeout",
  "retryable": true,
  "sideEffectPossible": false,
  "phase": "channel.initialize",
  "timeoutMs": 10000
}
```

`timeoutMs` — and the numeric suffix of `error` — reflect the daemon's configured `--initialize-timeout-ms` budget (the values above are the default). The full safe-retry shape above is emitted only for plain session creation, where channel initialization strictly precedes every durable mutation: on that path the `sideEffectPossible: false` field is authoritative because initialization precedes the ACP `newSession` request, and a client that understands this structured contract may retry after the advertised delay without risking a duplicate Session.

Requests carrying `branch` or `worktree`, and initialize timeouts surfaced by mutation-bearing routes other than plain creation (for example `POST /session/:id/branch` and `POST /session/:id/side-task`, where a committed fork can outlive the failed handshake), return the same `504` with `code: "init_timeout"`, `phase`, and `timeoutMs` — but WITHOUT `Retry-After`, `retryable`, or `sideEffectPossible`. For those the mutation outcome is unknown: branch and worktree preparation mutates git before the channel initializes, and the rollback attempted on failure is best-effort (a failed checkout rollback leaves the workspace on the new branch, and a retry may surface a branch-already-exists conflict). Clients that classify all 5xx mutation responses as ambiguous remain conservatively fail-closed, and should apply the same policy to the reduced shape. `POST /session/:id/load` and `POST /session/:id/resume` surface the same reduced `init_timeout` `504` when channel initialization times out before the restore request is dispatched (the `ensureChannel` stage); unlike the `session_restore_timeout` `504` documented in their Errors lists, this shape carries no `Retry-After`, no `retryable`, and installs no fence because the restore was never dispatched. The `newSession` dispatch timeout on `POST /session` is an exception: it returns `504` with `code: "init_timeout"`, `retryable: true`, and a budget-derived `Retry-After`, but without `phase` or `sideEffectPossible`, because the creation outcome is ambiguous. All other timeout labels keep the generic mapping.

`RestoreInProgressError` — emitted by `POST /session/:id/load`, `POST /session/:id/resume`, or a caller-supplied-id `POST /session` when another registration already owns that id — returns `409` and:

```json
{
  "error": "Session \"<sid>\" is already being restored via session/<resume|load>; retry session/<load|resume> after it completes",
  "code": "restore_in_progress",
  "reason": "restore_in_progress",
  "retryable": true,
  "sessionId": "<sid>",
  "activeAction": "load",
  "requestedAction": "resume"
}
```

Fired when a `session/load` is issued for an id that already has a `session/resume` in flight (or vice versa), or when a caller-supplied-id spawn races either restore direction. Wait at least `Retry-After` seconds and retry. Same-action races (`load` vs `load`, `resume` vs `resume`) coalesce instead of erroring while the restore is active.

`reason` distinguishes two fences that share this code, and the `Retry-After` header tracks it:

| `reason`                     | Meaning                                                                                                                                                                              | `Retry-After`                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `restore_in_progress`        | An ordinary restore is running.                                                                                                                                                      | `5` (matching `session_limit_exceeded`)                                                                                        |
| `awaiting_abandoned_cleanup` | The public caller already got a timeout (`504` for restore, or `init_timeout` for session initialization) and the non-cancellable ACP request plus its cleanup have not settled yet. | the timed-out operation's budget in seconds — restore, or initialization for a caller-supplied-id spawn — clamped to `5`–`120` |

The public restore request is governed by `limits.sessionRestoreTimeoutMs` (default 60s). After a `504` the id stays fenced until the late ACP request and cleanup settle, so a client that keeps retrying at the ordinary 5-second cadence would spin against a 409 it cannot clear — honor the budget-derived hint that comes with `awaiting_abandoned_cleanup`.

`SessionWorkspaceConflictError` — emitted by `POST /session/:id/load` and `POST /session/:id/resume` when the requested `cwd` targets one registered workspace but the same session id is already live or being restored by another runtime — returns `409` with:

```json
{
  "error": "Session \"<sid>\" is already live or restoring in another workspace runtime.",
  "code": "session_workspace_conflict",
  "sessionId": "<sid>",
  "workspaceCwd": "/requested/workspace",
  "workspaceId": "requested-workspace-id",
  "liveWorkspaceCwd": "/live/owner/workspace",
  "liveWorkspaceId": "live-owner-workspace-id"
}
```

Clients should retry with the owning workspace or wait for the in-flight restore to finish before restoring the id into a different workspace. Same-workspace restore races continue to use the bridge's `restore_in_progress` / coalescing behavior.

`SessionArchivedError` is emitted when a caller tries to load or resume a session whose JSONL is under `chats/archive/`:

```json
{
  "error": "Session \"<sid>\" is archived. Unarchive it before loading.",
  "code": "session_archived",
  "sessionId": "<sid>"
}
```

with status `409`.

`SessionArchivingError` is emitted when a session archive or unarchive transition is already in flight for the same id:

```json
{
  "error": "Session \"<sid>\" is being archived or unarchived; retry later.",
  "code": "session_archiving",
  "sessionId": "<sid>"
}
```

with status `409` and `Retry-After: 5`.

## Capabilities

The daemon advertises its supported feature tags from the serve capability
registry. Clients **must** gate UI off `features`, not off `mode` (per design
§10).

```
['health', 'capabilities', 'session_create', 'session_startup_config', 'session_id_override', 'session_scope_override',
 'session_load', 'session_resume', 'session_transcript',
 'unstable_session_resume',
 'session_list', 'session_last_user_prompt_sort', 'session_recency_sort', 'session_parent_activity_sort', 'session_created_at_sort', 'session_archived_at_sort', 'session_catalog_batch', 'session_info', 'session_prompt', 'session_mid_turn_message_mutation',
 'session_mid_turn_send_now', 'session_mid_turn_reorder',
 'session_async_user_questions',
 'session_cancel', 'session_events', 'session_events_multiplex',
 'slow_client_warning', 'typed_event_schema',
 'session_set_model', 'client_identity', 'client_heartbeat',
 'session_permission_vote', 'permission_vote', 'workspace_mcp', 'workspace_skills',
 'workspace_skills_config_runtime',
 'workspace_providers', 'workspace_acp_preheat', 'workspace_acp_status',
 'auth_provider_install', 'workspace_memory',
 'workspace_agents', 'workspace_agent_generate', 'workspace_env',
 'workspace_preflight', 'session_context', 'session_context_usage',
 'session_supported_commands', 'session_tasks', 'scheduled_task_owner_selection', 'scheduled_task_gate', 'autofix_pr_watches', 'autofix_pr_watches_batch', 'session_monitor_tool_correlation', 'session_stats',
 'session_lsp', 'session_resources', 'session_status',
 'session_close', 'session_metadata', 'session_organization',
 'session_archive', 'mcp_guardrails',
 'workspace_mcp_manage', 'mcp_guardrail_events',
 'mcp_server_runtime_mutation',
 'workspace_file_read', 'workspace_file_bytes', 'workspace_file_write',
 'workspace_file_upload', 'session_transcript_compact', 'workspace_file_delete', 'workspace_directory_create', 'workspace_directory_delete',
 'session_approval_mode_control', 'workspace_tool_toggle',
 'workspace_skill_settings_toggle', 'workspace_skill_settings_batch_toggle',
 'workspace_session_refresh',
 'extension_batch_activation_v2', 'extension_activation_explicit_refresh',
 'extension_state',
 'workspace_settings', 'workspace_init', 'workspace_mcp_restart',
 'session_recap', 'session_recap_cached', 'session_mod_rows', 'session_generation', 'session_btw', 'session_btw_stream', 'session_shell_command',
 'standalone_sessions_v1', 'standalone_session_options_v1',
 'mcp_workspace_pool', 'mcp_pool_restart',
 'require_auth', 'allow_origin', 'auth_device_flow',
 'permission_mediation', 'prompt_absolute_deadline', 'writer_idle_timeout',
 'non_blocking_prompt', 'caller_prompt_id', 'session_language', 'user_language_sync', 'session_message_deletion', 'session_rewind',
 'workspace_hooks', 'session_hooks', 'workspace_extensions',
 'session_branch', 'rate_limit', 'workspace_reload', 'workspace_model_reload', 'channel_delivery',
 'scheduled_task_multi_delivery',
 'multi_workspace_sessions', 'multi_workspace_session_rewind',
 'multi_workspace_session_shell', 'persistent_workspace_registration',
 'workspace_display_name', 'workspace_runtime_removal', 'workspace_runtime',
 'workspace_qualified_rest_core', 'workspace_qualified_voice',
 'workspace_qualified_memory', 'extension_management_v2', 'extension_git_credentials',
 'extension_local_path_install', 'versioned_workspace_extensions',
 'workspace_persisted_transcript',
 'workspace_session_export', 'workspace_archived_session_export',
 'workspace_session_live_state', 'workspace_session_live_state_batch',
 'restart_recovery', 'restart_recovery_dismiss',
 'client_mcp_over_ws', 'cdp_tunnel_over_ws', 'browser_automation_mcp']
```

> Conditional tags appear only when their deployment or runtime availability condition is met (see the table below). F3's `permission_mediation` tag is always-on and carries `modes: ['first-responder', 'designated', 'consensus', 'local-only']` so SDK clients can introspect the build-supported set; the runtime-active strategy is at `body.policy.permission`.

`session_startup_config` advertises optional `startupConfig: { modelServiceId, reasoningEffort? }` on ordinary and standalone creation. Always preflight this tag: older ordinary-create routes may silently ignore the object. `modelServiceId` is required (1–256 characters); `reasoningEffort` accepts `none`, `default`, `low`, `medium`, `high`, `xhigh`, or `max` when supported by the selected model. Omission applies only the model, without a reasoning setter or implicit `default`. The object cannot be combined with the legacy top-level `modelServiceId` or explicit single scope and implies a new thread. Startup never saves shared defaults; later session behavior is unchanged.

Success includes `modelApplied: true` and `startupConfigApplied: { modelServiceId, reasoningEffort?, effectiveReasoning? }`. The model selector is canonical. Only explicit reasoning requests include the two reasoning fields; effective state is `{ state: 'disabled' }`, `{ state: 'provider-default' }`, or `{ state: 'enabled', effort? }` (toggle-only reasoning has no effort). Invalid structure is `400 invalid_startup_config`; a rejected or unconfirmed selection is `422 startup_config_rejected`. Definite standalone rejection rolls back its owned recording and attempts to discard the empty output directory before returning; a recording rollback whose removal cannot be confirmed and transient startup failures retain `standalone_creation_outcome_unknown`, while a failed directory discard is only logged and the definite rejection is still returned. A success-body confirmation failure in the SDK is a protocol error, not an instruction to adopt a recovered session.

`session_scope_override` is the negotiation handle for the per-request `sessionScope` field on `POST /session` (see below). Older daemons silently ignore the field, so SDK clients should pre-flight `caps.features` for this tag before sending it.

`session_id_override` is the negotiation handle for the optional caller-supplied `sessionId` on `POST /session` and ACP `session/new` metadata. Clients must confirm that `caps.features` contains this tag before sending the field because older daemons may silently ignore it.

`persistent_workspace_registration` advertises durable registration for workspaces added at runtime. `POST /workspaces` accepts `{ "cwd": "/absolute/path", "persist": true }`; success includes `persisted: true`. Registrations are scoped to the daemon's canonical primary workspace under the user's Qwen home and are restored on the next daemon start. Omitting `persist` preserves process-local registration. `GET /workspace-registrations` lists the stored desired set, and `DELETE /workspace-registrations/:id` forgets an entry for the next restart without hot-removing an active runtime.

`workspace_display_name` advertises optional `displayName` input on `POST /workspaces`, workspace metadata updates through `PATCH /workspaces/:workspace`, and optional display-name fields in workspace projections. Names do not participate in lookup or routing: `id` and canonical `cwd` remain the only selectors, and duplicate names are allowed.

`workspace_github_prs_refresh` advertises that `GET /workspaces/:workspace/github/prs` accepts `?refresh=1` (or `?refresh=true`) to bypass a warm TTL cache while preserving single-flight coalescing across concurrent requests, and that `ok` responses include `fetchedAt` (epoch milliseconds of the fetched snapshot). Clients pre-flight this tag before sending the refresh parameter or offering a refresh affordance whose plain refetch would hit the same cache; older daemons ignore the query parameter and omit `fetchedAt`.

`workspace_runtime_removal` advertises synchronous hot removal through `DELETE /workspaces/:workspace`. Capability workspace entries add optional `removable` and `startup`; only rows with `removable: true` may be removed, and `startup: true` marks membership in the daemon's startup set — always the primary, plus every `--workspace` secondary — so on a `removable: true` row it means a restart re-registers that path — from an external launch command that passes the flag, or from the recorded startup set `qwen daemon restart` replays. Removal also forgets every persistent registration alias for the runtime, but never deletes files, settings, transcripts, or archives.

`workspace_runtime` advertises `GET /workspace/runtime/status`, `POST /workspace/runtime/ensure`, and their `/workspaces/:workspace/runtime/...` equivalents. `ensure` accepts no capability selection: it starts or reuses the selected trusted workspace's ACP runtime and returns its lifecycle state and monotonic runtime epoch. The primary routes are owned only by the primary runtime; qualified routes resolve only the selected registered runtime and never fall back. A successful ensure renews the runtime's ten-minute keepalive window. Status is read-only and never starts the child. Concurrent ensures share one physical startup. Startup in progress or failure returns retryable `503 runtime_still_starting` or `503 runtime_initialization_failed`. Capability preparation may continue after the ensure observation budget expires; in that case ensure still returns the live runtime with a non-ready capability state for status polling. The capability is advertised only when all active runtime bridges provide the authoritative lifecycle snapshot; a selected legacy injected bridge returns `501 workspace_runtime_not_supported` instead of a guessed state or epoch.

`workspace_runtime_stop` independently advertises user-confirmed runtime stopping. `GET /workspaces/runtime-stop-options` is a read-only, process-global preview: it includes committed child count, modeled child ceiling, and each visible workspace's sessions, blocked reasons, channel ID, epoch, current stop token and latest receipt. Ordinary loaded sessions may be explicitly stopped; independent ACP clients, enabled schedules, pending scheduler/management/start work, memory tasks, workers, voice and special-purpose runtimes are blocked. `POST /workspaces/:workspace/runtime/stop` uses the strict mutation gate and only the selected trusted runtime. Send `confirmInterruptions: true`, `expectedChannelId`, `expectedRuntimeEpoch`, `expectedStopToken` and the exact `expectedSessionIds` from the preview. Never fall back to the primary runtime. The preview and every receipt list the runtime's live ACP channels as `channels` (`channelId`, `runtimeEpoch`, optional `executionEngine`); a runtime can have one channel per execution engine, and a stop covers all of them. `channelId` names the first listed channel and `runtimeEpoch` is the newest listed epoch, so a channel started after the preview makes the confirmation stale.

A successful response has `state: "stopped"`, `stopped: true` and `released: true`, after acknowledged session closes and the process-registry release of every listed child. Registration, files and saved history remain. Responses include affected, interrupted, closed and remaining session IDs. Stale or blocked confirmation is HTTP 409 (`workspace_runtime_stop_stale` / `workspace_runtime_stop_blocked`); partial close is 409 `workspace_runtime_stop_incomplete`; ongoing teardown or failed teardown without proven release is 503 `workspace_runtime_stop_in_progress` / `workspace_runtime_stop_failed`; unsupported management is 501 `workspace_runtime_stop_not_supported`. An unclean teardown that later proves registry release may return 200 with an error warning; unconfirmed session flush still returns a partial/error result. The total observation/close budget is 60 seconds. If it expires while a session close is still in flight, the response settles with `state: "failed"` and `503 workspace_runtime_stop_failed`; cleanup continues separately. The selected workspace stays isolated and its child remains counted until actual cleanup completion, even though the caller has received a failure. Read-only options can later report `stopped` after acknowledged closes and proven release, or `incomplete` when persistence was unconfirmed; the already returned failure snapshot does not change. If the budget is instead exhausted between session closes, the response settles with `state: "incomplete"` and `409 workspace_runtime_stop_incomplete`: no further close or forced kill is started, the stop's admission guard is released (the surviving child remains counted as usual), and stopping the remaining sessions requires a fresh preview and confirmation. A flush refusal is not bypassed by force-killing the remaining sessions. Root exit or a fall in the global process count alone does not establish release of the selected child. On Windows, where the registry does not track descendant process groups, the root's settled exit is the release evidence, so `released: true` does not prove the process tree is gone there.

Repeated confirmation of the latest consumed token observes the same operation. A fresh confirmation can retry an incomplete stop, rotating the token; older consumed tokens then become stale. If a response is lost, read options and match the latest receipt by workspace and stop token instead of stopping another target. Receipts may be unavailable after removal, trust changes, or daemon/bridge recreation; absence leaves the result unknown and never authorizes continuation. SDK `runtimeStopOptions()` and `workspaceById(id).stopRuntime(confirmation)` use REST even with an ACP transport and never automatically repeat the POST. Session subscribers receive `session_closed` with `reason: "client_close"` and `cause: "workspace_runtime_stop"`; fatal stop-associated exits additionally mark `persistenceUnconfirmed: true`. Updated Web Shell clients retain the saved selection/transcript and wait for explicit Resume. This is a one-time stop, not persistent suspension; a client that missed the event may compete for capacity again.

Runtime status and ensure responses use this shape:

```json
{
  "v": 1,
  "workspaceCwd": "/work/project",
  "state": "active",
  "runtimeLive": true,
  "runtimeEpoch": 4,
  "capabilities": {
    "skills": {
      "state": "ready",
      "revision": 2,
      "runtimeEpoch": 4
    }
  }
}
```

When a workspace runtime has more than one execution engine, `runtimeLive` and `runtimeEpoch` describe the channel that serves workspace control (MCP and Skills): while that channel is live, another engine starting or exiting does not change them. `state` reports that channel as `cold`, `starting` or `stopping` while it is not live; `active` and `idle` count work on every engine.

`capabilities.skills.state` is `not_started`, `starting`, `ready`, `stale`, or `error`; failures include `{code, message}` in `capabilities.skills.error`. A Skills catalog is current only when the top-level and capability `runtimeEpoch` values match. `revision` orders Skills preparation within one runtime epoch and must not be compared across epochs.

`workspace_skills_config_runtime` advertises the split Skills reads and configuration mutations under `/workspace/{config,runtime}/skills` and `/workspaces/:workspace/{config,runtime}/skills`. The Web Shell uses these routes for Skills management and, while composing a new session, to populate slash commands from config immediately before replacing them with a matching-epoch runtime catalog. When the feature is absent, clients must keep using the legacy Skills routes and must not call runtime ensure solely for Skills.

`session_load` and `session_resume` advertise the explicit-restore routes (`POST /session/:id/load` and `POST /session/:id/resume`). Older daemons return `404` for these paths, so SDK clients should pre-flight `caps.features` before calling. `unstable_session_resume` is still advertised as a deprecated alias for compatibility with SDKs that shipped while the underlying ACP method was named `connection.unstable_resumeSession`; new clients should gate on `session_resume`.

`limits.sessionRestoreTimeoutMs`, when present, is the daemon's wall-clock budget for the underlying ACP `loadSession` / `unstable_resumeSession` request. It is an additive v1 field. The TypeScript SDK gives the daemon 10 seconds of client headroom, and the Web Shell watchdog gives it 15 seconds; clients talking to an older daemon should use 70 seconds and 75 seconds respectively.

`session_transcript` advertises `GET /session/:id/transcript`, a read-only paged replay view over the persisted active-session JSONL. It is separate from `/load`: it does not attach a client, seed the live EventBus, create a live session, or change the live replay window. Clients should use it when they need the complete on-disk transcript for a long session, and continue using `/load` only for bounded live replay during cold UI restore.

`workspace_persisted_transcript` advertises `GET /workspaces/:workspace/session/:id/transcript`, a daemon-local persisted-only pager that may synchronously read the bridge's in-memory session summary to check liveness on each page, without contacting the ACP child. It does not start ACP, load settings, discover project capabilities, or create the legacy persisted cursor key. On a live backward first page, its only child RPC is flushing the already-live recorder; other pages do not issue a child RPC. The tag is unconditional because trusted single-workspace primaries can use the plural route; per-workspace trust authorization is still evaluated on every request. Registered untrusted secondary workspaces may read, while an untrusted primary remains rejected.

`workspace_session_export` advertises `GET /workspaces/:workspace/session/:id/export`, a trusted-only full export of the selected workspace's active persisted session. It is independent of `session_export` and `workspace_qualified_rest_core`: released daemons can advertise both older tags without implementing the plural route, so clients must pre-flight this tag directly. The tag is unconditional because a trusted single-workspace primary can use the route by id or cwd. The export does not resolve a live owner, start ACP, attach a client, or fall back to another workspace.

`workspace_archived_session_export` advertises `GET /workspaces/:workspace/session/:id/archive/export`, a trusted-only full export from the selected workspace's archived persisted storage. It is independent of `workspace_session_export` and `workspace_qualified_rest_core`; clients must pre-flight this tag directly. A distinct route prevents an older daemon from ignoring archive intent and returning an active transcript with the same id.

`workspace_session_live_state` advertises `GET /workspaces/:workspace/sessions/live-state`, a trusted-only, memory-only snapshot of the selected workspace runtime's live sessions plus an in-memory catalog version that tells clients when a full persisted-catalog reload is warranted. It is independent of `workspace_qualified_rest_core`: released daemons can advertise the broader workspace REST capability without implementing this route, so clients must pre-flight this tag directly. The tag is unconditional because a trusted single-workspace primary can use the route by id or cwd; per-workspace trust checks still apply on every request, and the route does not extend the permissive untrusted-secondary persisted-catalog read policy to live bridge state. The tag means the endpoint exists; it does not promise that every live item carries the optional `updatedAt` activity watermark, which is lifecycle-dependent.

`workspace_session_live_state_batch` advertises `POST /sessions/live-state`. Clients pre-flight it once before batching polls and retain the single-workspace route for older daemons. The batch uses the same trusted, memory-only snapshot and catalog-version semantics as the single-workspace route.

`restart_recovery` advertises `POST /sessions/recovery` and `POST /sessions/recovery/continue`. The scan reads the bounded tail of recent prompt ledgers, then bounded transcript metadata on interrupted candidates for project membership and the hidden `agent` / `agent-host` source rule; it never loads a session or replays its history. The continuation cold-loads each selected session through the ordinary restore path, resolves runtime only from the request's workspace selector, applies workspace trust, source, runtime-generation, and archive-coordination guards without resolving ownership from the session id or falling back to the primary runtime, and returns one result per session. For a request whose ledger still identifies a restart interruption, naming a hidden session returns `not_continuable` with `code: 'hidden_session'`. Missing and settled ledgers retain their `no_evidence` and `already_moved` results. The bridge checks the actual interruption classification and the selected generation after its asynchronous pre-check; the generation assertion also runs before the queued ACP write. A batch continuation of an `interrupted_turn` requires `confirmToolTurn: true`; `degraded_history` is never continued.

`restart_recovery_dismiss` independently advertises `POST /sessions/recovery/dismiss`, which appends a non-terminal `recovery_dismissed` watermark to each selected session's existing prompt ledger without loading the transcript or forging a prompt outcome. Released daemons can advertise `restart_recovery` without implementing dismissal, so clients must pre-flight `restart_recovery_dismiss` before offering persistent dismiss controls.

The optional top-level `/capabilities` field `sessionCloseRequireIdle` is `true` when single-session `DELETE /session/:id?requireIdle=true` and ACP `session/close { requireIdle: true }` enforce an idle check before closing. Older daemons omit it and ignore the option; SDK conditional close and clients that require conditional close refuse the action before sending the request when this field is absent. REST rejects repeated or non-`true`/`false` values with 400, ACP rejects non-boolean values as invalid params before removing ownership, and ACP maps a busy refusal to HTTP-equivalent 409 `session_busy` and a successful close to 204.

The optional top-level `/capabilities` field `sessionLiveStatePollIntervalMs` advertises the daemon-wide live-state polling interval in milliseconds. It is resolved once from the startup environment variable `QWEN_SESSION_LIVE_STATE_POLL_INTERVAL_MS`, independently of workspace environment overlays. Integer values from `1000` to `2147483647` are accepted; missing or invalid values use `5000`. Web Shell consumes this hint for all workspace live-state polling and also falls back to `5000` for an absent or invalid field from an older or incompatible daemon. This field does not change the route's snapshot semantics, immediate local/visibility refreshes, or full-catalog polling. SDK clients remain responsible for their own timers.

The optional top-level `/capabilities` field `shell` reports the host shell the daemon executes shell commands with: `bash`, `powershell`, or `cmd`. It is additive to `v=1`; older daemons omit it, and clients must not assume a shell-specific quoting contract when it is absent. Web Shell keeps shell-mode `@` path completion closed when the field is missing rather than guessing POSIX quoting, and uses it to choose shell-specific quoting for inserted paths when present. `cmd` paths containing paired `%VAR%` references are treated as unsafe and not inserted, because `cmd.exe` expands variables even inside double quotes (the core `escapeShellArg` cmd contract; the client refuses those paths instead of promising neutralization).

`slow_client_warning` covers SSE backpressure behavior: (a) the daemon emits a `slow_client_warning` synthetic event-stream frame when a subscriber's live frame backlog or live serialized-byte backlog crosses 75% full, once per overflow episode (rearmed after both measurements drain below 37.5%); (b) `GET /session/:id/events` accepts a `?maxQueued=N` query param (range `[16, 2048]`) to pre-size the per-subscriber frame backlog for cold reconnects against a large replay ring. The serialized-byte cap is daemon-owned (default **2 MiB** per subscriber), live-only, and intentionally has no query parameter. The per-session ring is bounded by `--event-ring-size` (default **8000**, per #3803 §02) and `--event-ring-max-bytes` (default **8 MiB**, including the latest full command snapshot), except that the newest ring event survives an oversized event or snapshot. Old daemons silently lack the warning/query behavior — pre-flight this tag before opting in.

`typed_event_schema` advertises daemon event payloads that match the SDK's `KnownDaemonEvent` schema. Older daemons may still stream compatible frames, but SDK clients should pre-flight this tag before assuming typed event coverage.

`client_heartbeat` advertises `POST /session/:id/heartbeat`. Older daemons return `404`; pre-flight this tag before issuing periodic heartbeats.

`session_close` and `session_metadata` advertise `DELETE /session/:id` and `PATCH /session/:id/metadata`. Older daemons return `404`; pre-flight these tags before exposing close or rename affordances.

`session_organization` advertises custom session groups and pinning. It adds `GET/POST/PATCH/DELETE /workspace/:id/session-groups`, `PATCH /session/:id/organization`, and the opt-in organized list view `GET /workspace/:id/sessions?view=organized`. When both `session_organization` and `workspace_qualified_rest_core` are advertised, the workspace-qualified organization mutation `PATCH /workspaces/:workspace/session/:id/organization` is also available. The legacy mutation remains primary-workspace-only. Older daemons return `404` for the mutation/group routes and ignore the organized view contract, so WebShell/SDK clients must pre-flight these tags before showing the matching grouping or pinning UI.

`session_archive` advertises the v1 directory-state archive API: `POST /sessions/archive`, `POST /sessions/unarchive`, and `GET /workspace/:id/sessions?archiveState=active|archived`. Archived sessions cannot be loaded or resumed until they are unarchived. `session_archive_idle_guard` advertises the additive `requireIdle` archive option: the owning runtime checks that active work is confirmed idle immediately before it begins the close, and leaves the active transcript in place otherwise. `session_delete_idle_guard` advertises the matching `requireIdle` option on `POST /sessions/delete`, `POST /workspaces/:workspace/sessions/delete`, and `_qwen/sessions/delete`: when `requireIdle: true` is passed, the owning runtime refuses to close or delete any live session whose active work is not confirmed idle. `session_delete_include_children` advertises the additive `includeChildren` option on the same three delete routes: when `includeChildren: true` is passed, the owning runtime also expands same-workspace descendant sessions (active, archived, and live) and deletes idle descendants while reporting active, transitioning, or Live Voice descendants in `errors`. `session_storage_conflict_repair` advertises the additive `resolveConflicts` request option and `resolvedConflicts` response bucket described below.

`workspace_qualified_rest_core` advertises plural core REST routes under `/workspaces/:workspace/...`. The selector resolves as exact workspace id first, then as a URL-encoded absolute cwd after canonicalization. Newer single-workspace daemons include the primary runtime in `workspaces[]` even when `multi_workspace_sessions` is absent, allowing clients to discover the id required by workspace-qualified routes; clients should fall back to `capabilities.workspaceCwd` for older daemons that omit the array. Trust status and trust request routes are available for registered untrusted workspaces; the qualified hooks status read (`GET /workspaces/:workspace/hooks`) is also served for registered untrusted workspaces because it reports the pending project-hooks trust decision, matching the qualified approve mutation; file read routes follow the existing filesystem read policy. Registered untrusted secondary workspaces also expose persisted-only session and session-group catalogs: these reads do not attach to a session, start ACP, or merge live bridge state. File writes, catalog mutations, and other plural core routes require a trusted workspace unless a separate capability documents a narrower policy: `workspace_persisted_transcript` (read-only), or the trust grant mutation, which is accepted for a registered untrusted workspace whether or not `workspace_trust_grant` is advertised — that tag reports only whether trust hot-reload is wired, so a recorded decision can reach the running runtime without a daemon restart; it never reports whether the route is served. An untrusted primary continues to receive `403 { code: "untrusted_workspace" }` from the plural catalog and transcript routes; legacy singular primary routes keep their existing compatibility behavior. This tag covers the core file, status, settings, permissions, trust, lifecycle, MCP control, tool and skill toggles, memory, workspace agent CRUD, and session storage surfaces. It does not cover auth, voice, extensions, ACP/WebSocket transport, channel-worker routing, or workspace-qualified session export; pre-flight `workspace_session_export` or `workspace_archived_session_export` separately. Workspace trust is not an ACL: a client holding the daemon token can read every registered workspace surface allowed by this policy.

`workspace_qualified_voice` advertises Voice routes selected by a trusted workspace runtime: `GET` and `POST /workspaces/:workspace/voice`, `POST /workspaces/:workspace/voice/transcribe`, and `WS /workspaces/:workspace/voice/stream`. It is advertised only when multi-workspace runtimes and the shared ACP/Voice WebSocket listener are both enabled. The selector follows the same id-or-encoded-absolute-cwd rules as other plural routes. For REST, an unknown selector returns `400 { code: "workspace_mismatch" }` and an untrusted selector returns `403 { code: "untrusted_workspace" }`; WebSocket upgrade rejection exposes the corresponding HTTP 400/403 status without a structured JSON envelope. Neither transport falls back to primary. Legacy `/workspace/voice`, `/workspace/voice/transcribe`, and `/voice/stream` remain primary-only. Clients use `workspace_qualified_voice` for all qualified Voice modalities and let the selected runtime report configuration-specific errors. The legacy `workspace_voice`, `workspace_voice_transcription`, and `voice_transcribe` tags describe only the primary-bound routes and must not hide a qualified secondary configuration.

`workspace_qualified_memory` advertises the workspace-qualified managed-memory routes: `POST /workspaces/:workspace/memory/{remember,forget,dream}` enqueue tasks and `GET /workspaces/:workspace/memory/{remember,forget,dream}/:taskId` reads them back. It is advertised only when ACP HTTP and multi-workspace runtimes are both enabled. The selector follows the same id-or-encoded-absolute-cwd rules as other plural routes. Each registered workspace gets its own task lane; the primary's qualified lane is the same instance as the singular `/workspace/memory` surface, so a task enqueued on one is readable on the other. Resolution is strictly per selected runtime with no primary fallback: an unknown selector returns `400 { code: "workspace_mismatch" }`, an untrusted selector returns `403 { code: "untrusted_workspace" }`, and an inactive or draining runtime returns `503 { code: "workspace_runtime_unavailable" }`. Reads never allocate a lane, so polling a workspace that has no tasks returns `404 { code: "<kind>_task_not_found" }`. Task ids are scoped to their lane and do not survive a workspace reconfiguration or runtime replacement; a stale id returns `404`, not a data-loss condition. When ACP HTTP is disabled the tag is not advertised and a non-primary qualified request returns a non-retryable `501 { code: "workspace_memory_unavailable" }`, while the primary qualified route keeps working through the locally-owned lane.

`session_lsp` advertises `GET /session/:id/lsp`, the read-only structured LSP status snapshot for daemon clients. Older daemons return `404`; pre-flight this tag before exposing remote LSP status.

`session_resources` advertises `GET /session/:id/resources`, a read-only pair of sanitized Skill and MCP snapshots built from the selected live session's Config. The route is live-session-owner scoped: it never falls back to the primary runtime and does not infer the session's resources from workspace status. The nested `skills` and `mcp` objects reuse the corresponding workspace status payloads, but omit MCP authentication, pool, workspace-budget, and workspace discovery-error enrichments. Status, discovery, and accounting reported by the selected session's MCP manager remain present. Older daemons return `404`; pre-flight this tag before showing a session resource catalog.

`session_status` advertises `GET /session/:id/status`, the live bridge summary for a single session by id. In addition to `clientCount` and `hasActivePrompt`, live sessions expose `hasActiveSideRequest` (present only while a shell or other side request is running), `isWaitingForPermission`, `isWaitingForUserQuestion`, `pendingInteractionCount`, and a retained `turnError` after a failed turn. The error clears when the next prompt actually starts. A live session that has settled a running turn other than an unanswered question-restoration turn in the current bridge also carries `updatedAt`, the same activity watermark documented under the live-state route. This route does not merge activity timestamps with the persisted transcript mtime, so its activity value may be earlier than the one a session list reports. Both the single-session status response and workspace session lists include `turnError` and `pendingInteractions`: render-ready permission actions or `ask_user_question` questions plus the `requestId` and selectable options required by the existing permission vote routes. Each user question has an `answerKey`; vote with `answers`, for example `{ "0": "Polling" }`, keyed by that value. Persisted-only sessions omit runtime state because no runtime exists. Older daemons return `404`; pre-flight this tag before polling a single session's status instead of scanning the full session list.

`session_info` advertises `GET /workspace/:id/session-info` and its `/workspaces/:workspace/session-info` twin. The response aggregates persisted active and archived session counts without hydrating list metadata. It is an explicit O(n) disk scan and must not be polled; clients should treat `truncated: true` as a lower-bound result.

`session_approval_mode_control`, `workspace_tool_toggle`, `workspace_skill_settings_toggle`, `workspace_skill_settings_batch_toggle`, `extension_batch_activation_v2`, `workspace_init`, and `workspace_mcp_restart` advertise the mutation control routes documented below. Approval-mode control retains its non-strict compatibility gate. The other controls are strict-gated by operator authority: trusted-loopback primary, bearer-authenticated, or paired Local Control requests pass. A token-less primary request that reaches the strict gate without trusted-loopback authority returns 401 `token_required`; missing or invalid configured credentials and unpaired Local Control credentials are rejected earlier by bearer middleware with plain `401 Unauthorized`. Daemons that lack one of these routes return `404`. The settings-specific Skill tags are different: daemons from the retired-tag generation advertise `workspace_skill_toggle` and `workspace_skill_batch_toggle` and serve their catalog-validated contract at the same paths. The retired single-target route can return HTTP `404 skill_not_found` or `409 skill_not_toggleable`; the retired batch route returns HTTP 200 and places catalog-derived failures in `errors[]`. Pre-flight each tag before exposing its affordance, and do not infer the settings-specific Skill contract by probing route reachability. The route paths and request bodies did not change.

`mcp_guardrails` (issue [#4175](https://github.com/QwenLM/qwen-code/issues/4175) PR 14) covers the MCP budget surface: the `clientCount` / `clientBudget` / `budgetMode` / `budgets[]` fields on `GET /workspace/mcp`, the `disabledReason` field on per-server cells, and the `--mcp-client-budget` / `--mcp-budget-mode` CLI flags. Older daemons omit the new fields entirely; SDK clients pre-flight this tag before relying on `budgets[]` semantics. The registry descriptor also carries `modes: ['warn', 'enforce']` for future feature-modes exposure — for now, clients infer mode from the snapshot's `budgetMode` field. Server refusal under `enforce` mode is deterministic by `Object.entries(mcpServers)` declaration order; a future scope-precedence layer (if qwen-code adopts one) would shift this to "lowest-precedence first" to mirror claude-code's `plugin < user < project < local` convention.

> **Scope is capability-driven.** With `mcp_workspace_pool`, sessions inside one workspace runtime share a transport pool and `WorkspaceMcpBudget`, and the snapshot emits `budgets[0].scope: 'workspace'`. Different workspace runtimes own independent pools. Without the tag, each ACP session uses its legacy `McpClientManager`, the snapshot emits `scope: 'session'`, and N sessions may each consume the configured cap.

`workspace_file_read` covers the text/list/stat/glob workspace file routes
(`GET /file`, `GET /list`, `GET /glob`, `GET /stat`). `workspace_file_bytes`
covers `GET /file/bytes`, which was added later so clients can pre-flight raw
byte-window support against PR19-era daemons. `workspace_file_write` covers
the hash-aware text mutation routes (`POST /file/write`, `POST /file/edit`).
The write tag means the route contract exists; it does not mean the current
deployment is open for anonymous mutation. Write/edit are strict mutation
routes and require operator authority; token-less trusted loopback qualifies.
`workspace_file_upload` covers `POST /file/upload`, the binary ingress route:
an `application/octet-stream` body capped at `MAX_UPLOAD_BYTES` (50 MiB) is
written into the workspace without ever overwriting — an occupied name is
auto-numbered (`name (1).ext`, `name (2).ext`, ...). It is also a strict
mutation route.

`workspace_file_delete` covers only `POST /workspaces/:workspace/file/delete`; no legacy-primary `/file/delete` route exists. The JSON body is `{ "path": "relative/file.txt" }`, and success returns `{ "kind": "file_delete", "path": "relative/file.txt" }`. This strict mutation route permanently removes one regular file from the selected trusted local workspace. Directories and symlinks are rejected; unsupported factories (including SSH) return 422. The capability describes protocol support, not permission to delete in every workspace. Clients must also preflight `workspace_qualified_rest_core`.

When `workspace_qualified_rest_core` is advertised, the same file surface is also available at `/workspaces/:workspace/file`, `/workspaces/:workspace/file/bytes`, `/workspaces/:workspace/stat`, `/workspaces/:workspace/list`, `/workspaces/:workspace/glob`, `/workspaces/:workspace/file/write`, `/workspaces/:workspace/file/edit`, `/workspaces/:workspace/file/upload`, and `/workspaces/:workspace/file/delete` (the last route additionally requires `workspace_file_delete`).

For a trusted local workspace, the read routes — qualified (`/workspaces/:workspace/file`, `file/bytes`, `stat`, `list`, `glob`), legacy primary (`/file`, `/file/bytes`, `/stat`, `/list`, `/glob`), and the session file-scope routes when the scope is the primary workspace — also accept absolute paths inside the extra directories from the merged `context.includeDirectories` settings (system defaults, user, workspace, and system scope — the same value agent tools use; `--include-directories` session arguments are not visible to the daemon and are not covered). Only entries that exist as directories take effect; stale or non-directory entries are skipped and logged, an entry inside the primary root is already covered by it, and an entry containing the primary root is admitted as an extra root, while `GET /workspaces/:workspace/directories` still lists the persisted workspace-scope entries unchanged. Responses for extra-directory paths carry the absolute canonical path (POSIX separators) instead of a workspace-relative one, so clients can pass it back unchanged; primary paths keep workspace-relative responses, including under an extra root that contains the primary root. `glob` patterns stay workspace-relative — name an extra directory through `cwd`, and matches outside the primary workspace return absolute paths, while matches inside the primary stay workspace-relative even under an extra root that contains it. Paths outside the primary root and every effective extra directory are still rejected, symlink escapes included, checkout metadata (`.git`, `.qwen-session`) stays off-limits under extra roots — an entry that is itself, or sits inside, a checkout-metadata directory is skipped and logged like a stale entry — untrusted and SSH workspaces get no extension, worktree file scopes are unchanged, and the write routes stay primary-only.

`workspace_directory_create` and `workspace_directory_delete` independently advertise `POST /workspaces/:workspace/directory/create` and `POST /workspaces/:workspace/directory/delete`. Preflight the operation's tag alongside `workspace_qualified_rest_core`; older qualified daemons may lack these routes. Both are strict mutations owned by the trusted active selected local runtime, with no primary fallback or legacy-primary counterpart. Creation is exclusive under an existing parent; deletion is permanent and recursive.

The same tag also exposes workspace-qualified project-agent CRUD at `/workspaces/:workspace/agents` and `/workspaces/:workspace/agents/:agentType`. These plural routes only read or mutate project-level agents for the selected workspace; `global` and `user` scope requests return `400 { code: "global_scope_not_supported_for_workspace_route" }`. Workspace-less `/workspace/agents` routes retain their existing primary-workspace behavior and remain the only REST surface for user-level agent scope.

`extension_management_v2` advertises a user-level extension catalog and mutation surface at `/extensions/*`, plus workspace activation projections at `/workspaces/:workspace/extensions/*`. Artifacts are global; workspace routes expose only projection reads, exact activation overrides, and runtime refresh. Reads may target an untrusted registered workspace, while activation, refresh, and workspace-scoped install require a trusted target. Slow mutations use daemon-local operations at `/extensions/operations/:operationId`; store generation, not operation history, is authoritative across restart and across daemons. The published `workspace_extensions` capability and `/workspace/extensions/*` routes remain a primary-workspace compatibility adapter. Clients must preflight `extension_management_v2` and must not infer it from daemon mode or `workspace_qualified_rest_core`.

`extension_git_credentials` advertises authenticated HTTPS Git installs on both `POST /workspace/extensions/install` and `POST /extensions/install`. Clients must preflight this tag before sending URL userinfo or `credentialPersistence`; older daemons reject URL credentials. The tag describes backend protocol support, not the availability of a keychain: stored mode reports the selected backend in the terminal operation result.

`extension_local_path_install` advertises daemon-local Extension sources on both `POST /workspace/extensions/install` and `POST /extensions/install`. The `source` must be an absolute path that exists on the daemon host. Relative paths remain unsupported so daemon process cwd cannot change source identity or shadow a GitHub `owner/repo` shorthand. The existing install operation copies the Extension into managed storage; it does not link the source. Clients must preflight this tag because older daemons reject local sources.

`extension_batch_activation_v2` adds `PUT /extensions/activation` and `PUT /workspaces/:workspace/extensions/activation`. Both accept 1–100 names in `extensionNames`, deduplicate them case-insensitively while preserving first-seen order, persist changed targets in one generation, and return one `202` operation handle. A target does not need to be installed when setting `enabled` or `disabled`: its name creates a desired-state declaration that is preserved when an Extension with that name is installed. The global route accepts `state: "enabled" | "disabled"` and writes V2 `defaultActivation`; the workspace route also accepts `"inherit"` and applies or clears exact overrides for the selected trusted runtime. `inherit` does not declare an unknown name, and an all-unknown clear reports `updated: false`.

`extension_activation_explicit_refresh` means singular and batch activation operations finish after the durable policy commit without directly refreshing active sessions. Callers that need immediate application should wait for activation success and then submit either the synchronous primary-workspace `POST /workspace/extensions/refresh`, which returns refresh counts directly, or the selected workspace's asynchronous `POST /workspaces/:workspace/extensions/refresh`, which returns a separate operation handle. The two forms are not interchangeable: the asynchronous operation records the applied generation when its full runtime reconciliation completes, while the synchronous route records nothing, so the generation reconciler still treats that workspace as pending and refreshes its sessions again on its next pass. Callers that can address a specific workspace should prefer the asynchronous form. A refresh failure does not roll back or downgrade the activation result. Daemons without this capability already include runtime refresh in activation, so compatibility clients must not submit a second refresh. The independent 30-second generation reconciler remains enabled and normally applies the committed policy by its next pass; failed reconciliation is retried by later passes.

`versioned_workspace_extensions` advertises the complete versioned workspace extension HTTP contract: `POST /extensions/install` with `activation.versioned: true`, optional opaque `sourceDigest` persistence and echoing on `GET /workspaces/:workspace/extensions` alongside `versionKey` and `versionSlot`, workspace-scoped turn-reader isolation for `PUT /workspaces/:workspace/extensions/activation`, optional `suppressGlobalFallback` on workspace unbind (`DELETE /workspaces/:workspace/extensions/:extensionId/activation` and batch `state: "inherit"`), and `POST /extensions/prune`. Clients running across mixed daemon versions must preflight this tag before sending `activation.versioned: true`, `sourceDigest`, `suppressGlobalFallback`, or `POST /extensions/prune`.

### Extension Management V2 wire contract

All routes use the daemon bearer authentication rules above. `X-Qwen-Client-Id` is optional for the V2 mutation routes; when supplied, it must identify a client registered with one of the mutation's target workspace runtimes. `:extensionId` is the lowercase 64-hex extension identity. `:workspace` resolves as an exact workspace id first and otherwise as a URL-encoded absolute cwd after canonicalization.

| Method and path                                                    | Success                                                                                      |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `GET /extensions`                                                  | `200` global artifact catalog                                                                |
| `PUT /extensions/activation`                                       | `202` global default-activation batch operation                                              |
| `PUT /extensions/:extensionId/activation`                          | `202` global default-activation operation                                                    |
| `POST /extensions/install`                                         | `202` install operation                                                                      |
| `POST /extensions/prune`                                           | `202` prune unreferenced versioned slots operation (`versioned_workspace_extensions`)        |
| `POST /extensions/check-updates`                                   | `202` update-check operation                                                                 |
| `POST /extensions/:extensionId/update-local`                       | `202` update from a verified local ZIP when `local_extension_atomic_update_v1` is advertised |
| `POST /extensions/:extensionId/update`                             | `202` update operation                                                                       |
| `DELETE /extensions/:extensionId`                                  | `202` uninstall operation, or idempotent `204` when the extension is absent                  |
| `GET /extensions/operations/:operationId`                          | `200` operation snapshot                                                                     |
| `GET /workspaces/:workspace/extensions`                            | `200` workspace activation projection                                                        |
| `GET /workspaces/:workspace/extensions/:extensionId/state`         | `200` workspace resource state (`extension_state`)                                           |
| `PUT /workspaces/:workspace/extensions/:extensionId/state`         | `202` workspace resource-state operation (`extension_state`)                                 |
| `PUT /workspaces/:workspace/extensions/activation`                 | `202` exact workspace-activation batch operation                                             |
| `PUT /workspaces/:workspace/extensions/:extensionId/activation`    | `202` exact workspace-activation operation                                                   |
| `DELETE /workspaces/:workspace/extensions/:extensionId/activation` | `202` clear-override operation                                                               |
| `POST /workspaces/:workspace/extensions/refresh`                   | `202` runtime-refresh operation                                                              |

#### Explicit Extension refresh

Capability tag: `workspace_session_refresh` for the optional session selection. Both `POST /workspace/extensions/refresh` (primary runtime) and `POST /workspaces/:workspace/extensions/refresh` (selected runtime) accept:

```json
{ "sessionIds": ["session-1", "session-2"] }
```

Omitting `sessionIds` preserves full runtime refresh. A supplied array is deduplicated in request order, and `[]` refreshes no sessions or bootstrap caches. IDs must be non-empty strings. Invalid request shapes return HTTP 400; unknown IDs, including sessions owned by another workspace, return HTTP 404 before work starts. Session ownership is checked only inside the resolved runtime, with no primary-runtime fallback. Existing authentication, strict mutation, workspace trust and client identity gates apply.

The primary route still returns HTTP 200 with `{ refreshed, failed }`; the qualified route still returns HTTP 202 with an operation handle. Counts describe the selected sessions. A refresh with `sessionIds` does not advance the workspace-wide applied generation, even if the selection covers every current session. Automatic full reconciliation remains unchanged and may refresh other sessions later. Selection does not create session-scoped activation policy: shared runtime caches can change, and workspace events remain workspace-wide.

Clients must preflight `workspace_session_refresh` before supplying the field, including an empty array; older daemons can silently ignore it. Existing calls without the field need no new capability check.

#### Workspace resource state

Preflight `extension_state` independently. It supports Skills only; it does not imply MCP resource management. Both routes select the registered workspace runtime and never fall back to primary. GET follows the existing read-only trust rules; PUT requires a trusted workspace.

```json
{
  "skills": [
    { "name": "review", "state": "enabled" },
    { "name": "deploy", "state": "disabled" }
  ]
}
```

PUT accepts 1–100 entries, including a single-element batch. It rejects malformed entries, case-insensitive duplicate names and unsupported groups before queuing. All names must belong to the installed target Extension, including currently disabled Skills; an invalid target fails the operation without partial writes. One locked store commit merges the listed overrides for the exact canonical workspace. Unlisted Skills and other workspaces are preserved. There is no settings write, future-name declaration or implicit activation of the parent Extension.

GET returns `v: 1`, `workspaceId`, `workspaceCwd`, `extensionId`, `name` and `skills`. Each Skill has `name`, `defaultEnabled`, nullable `workspaceEnabled`, `effectiveEnabled`, and optional `disabledReason`/`lockedScope`. The manifest's optional `skillStates` supplies defaults; missing values default to enabled. For an active parent, precedence is settings hard disable, settings explicit enable, settings default disable, workspace internal override, manifest default. Internal disablement uses `disabledReason: "default"` and never locks settings. A disabled or removed parent cannot be revived by a Skill override.

The `set_extension_state` operation returns `status: "updated"` with ordered `result.resourceStates.skills`; `result.states` retains its update-check meaning. Persisted state is not proof that every session refreshed. The daemon refreshes only Skills and their commands/model context for the target runtime, including bootstrap and live sessions, without restarting unrelated MCP/LSP/hooks. Post-commit refresh failures produce warnings without rolling back state. Overrides survive restart and Extension updates and are removed on uninstall. Clients must not fall back to the Skill settings API, which writes a higher-priority setting.

#### Global catalog

The global catalog response is:

```json
{
  "v": 1,
  "generation": 12,
  "extensions": [
    {
      "id": "<64 lowercase hex characters>",
      "name": "demo",
      "version": "1.2.3",
      "installType": "npm",
      "defaultActivation": "enabled",
      "workspaceOverrideCount": 1
    }
  ]
}
```

`installType` is omitted when no install metadata is available. `defaultActivation` is `enabled` or `disabled`. `workspaceOverrideCount` excludes stored `inherit` entries.

The workspace projection response is:

```json
{
  "v": 1,
  "workspaceId": "workspace-id",
  "workspaceCwd": "/absolute/workspace",
  "trusted": true,
  "desiredGeneration": 12,
  "appliedGeneration": 11,
  "desiredManifestRevision": "0123456789abcdef",
  "appliedManifestRevision": "0123456789abcdef",
  "extensions": [
    {
      "extensionId": "<64 lowercase hex characters>",
      "name": "demo",
      "version": "1.2.3",
      "versionKey": "content:demo:<sha256>",
      "versionSlot": "1.2.3-a1b2c3d4",
      "sourceDigest": "sha256:<opaque-caller-digest>",
      "defaultActivation": "enabled",
      "workspaceActivation": "disabled",
      "effectiveActivation": "disabled",
      "activationSource": "workspace_override"
    }
  ]
}
```

`versionKey` and `versionSlot` are included when the selected extension is a versioned slot (and `versionKey` whenever install metadata carries one). `sourceDigest` is echoed when supplied by the caller on `POST /extensions/install` for that workspace binding (or global install for non-versioned entries). `workspaceActivation` is `enabled`, `disabled`, or `null` for inheritance. `activationSource` is `default`, `workspace_override`, `legacy_path_rule`, or `cli_override`. `desiredGeneration` is the durable store generation advanced by a per-workspace revision-bump offset that lives in the daemon process and resets on restart, so clients should compare generations for equality rather than assume monotonic growth. `appliedGeneration` is the latest generation the controller recorded as applied to that workspace runtime and can temporarily lag. `desiredManifestRevision` is a 16-hex token derived from the trusted workspace's `.qwen/extensions.json`: its SHA-256 prefix when the file is confined and readable, and a digest of an `invalid:` error otherwise. `appliedManifestRevision` is the revision the runtime last applied, `null` before its first reconciliation and lagging a manifest edit until the next refresh. Both revision fields are `null` when the manifest is absent or the workspace is untrusted; when the manifest is removed, `desiredManifestRevision` becomes `null` immediately while `appliedManifestRevision` keeps its prior value until the next successful refresh.

Install requires explicit consent and an initial activation:

```json
{
  "source": "@scope/demo",
  "consent": true,
  "activation": { "scope": "user" },
  "ref": "optional-git-ref",
  "autoUpdate": true,
  "allowPreRelease": false,
  "registry": "https://registry.npmjs.org",
  "sourceDigest": "sha256:optional-opaque-caller-digest"
}
```

For workspace-only initial activation use `{ "scope": "workspace", "workspaceId": "target-workspace-id" }`; the target must exist and be trusted. To install or bind an isolated versioned slot for a single trusted workspace without disturbing other workspaces' active turns, pass `{ "scope": "workspace", "workspaceId": "target-workspace-id", "versioned": true, "declarationOwned": true }` (`declarationOwned` defaults to `true` when `versioned: true`; passing `versioned` or `declarationOwned` with `scope: "user"`, passing `declarationOwned` without `versioned: true`, or a declaration-owned install — `declarationOwned` omitted or `true` — from a credentialed Git source returns `400`; `declarationOwned: false` is the supported form for a credentialed Git source). Versioned installs target local workspaces; SSH workspace targets return `501`. The install scopes shared-artifact commit and declaration ownership leases to the target workspace, requests an immediate refresh only for that runtime, and returns the resolved identity fields (`extensionId`, `name`, `version`, and when present `versionKey`, `versionSlot`, and `sourceDigest`) in the terminal operation result. Optional `sourceDigest` accepts an opaque non-empty string (up to 256 UTF-8 bytes, no control characters) persisted per workspace binding for workspace installs (including idempotent slot reuse; omitting `sourceDigest` on a subsequent install or idempotent reuse for that workspace clears its previously stored digest) and echoed on `GET /workspaces/:workspace/extensions`. Other runtimes can still reconcile the shared store generation in the background. Requests without `versioned: true` keep the legacy shared-slot and all-runtime refresh behavior. Daemon installs accept GitHub, Git, and npm sources. When `extension_local_path_install` is advertised, they also accept an absolute path that exists on the daemon host. `ref` does not apply to npm, `ref` and `autoUpdate` do not apply to local sources, and `registry` applies only to npm. `ref`, `autoUpdate`, `allowPreRelease`, `registry`, and `sourceDigest` are optional.

When `local_extension_atomic_update_v1` is advertised, replace an installed `local` extension via `POST /extensions/:extensionId/update-local`. Get the installed ID and version from `GET /extensions` and the trusted workspace ID from `GET /capabilities`. Stage a ZIP of at most 100 MiB under the workspace, named after its lowercase SHA-256. Supply all five fields, replacing the example path and digest with the canonical absolute path on the daemon host:

```json
{
  "workspaceId": "target-workspace-id",
  "source": "/workspace/uploads/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.zip",
  "expectedVersion": "1.0.0",
  "version": "2.0.0",
  "consent": true
}
```

The operation changes the shared installation across workspaces. It preserves the original source, ID and activation overrides. The digest checks integrity only. Only send trusted code. Invalid arguments return HTTP 400, and an untrusted workspace returns 403. HTTP 202 acknowledges an operation. Poll `GET /extensions/operations/:operationId` until terminal, and keep the ZIP available until then. A mismatched installed version, candidate name, target version or digest fails before commit. The regular `waitForTurnDrainMs` behavior applies. After success, `GET /workspace/extensions/:name/details` reports the verified `archiveSha256`. Check any warnings for runtime refresh failures before relying on the new version.

When `extension_git_credentials` is advertised, an HTTPS Git source may include userinfo, for example `https://username:token@git.example.com/org/repository.git`. `credentialPersistence` is valid only with such a source. It is `stored` or `one_time` and defaults to `one_time` when omitted. Stored mode saves the credential through the daemon's hybrid secret storage and keeps only the clean repository URL in install metadata, so the extension remains updatable. One-time mode saves neither the repository URL nor the credential and creates a non-updatable `snapshot`; `autoUpdate: true` is rejected for this mode. Supplying the field without URL credentials, supplying invalid credentials, or using credentials with npm, archive, local, SSH, or non-Git sources returns `400`.

Credentialed install responses and operations expose `credentialPersistence` and may expose `credentialStorage` as `keychain` or `encrypted_file`. One-time operations omit `source`; stored operations may return the clean source. Snapshot catalog/status entries omit source, set `credentialPersistence` to `one_time`, and report `not updatable`. Update fails with `extension_not_updatable`; an unavailable stored secret fails before network access with `extension_credential_unavailable`.

Global and workspace activation `PUT` requests use the same body:

```json
{ "state": "enabled" }
```

`state` is `enabled` or `disabled`. Update, uninstall, check-updates, clear-activation, and refresh requests have no required body. Clear-activation (`DELETE /workspaces/:workspace/extensions/:extensionId/activation`) accepts an optional boolean `suppressGlobalFallback` (via query string `?suppressGlobalFallback=true` or JSON body): when `true` on a versioned workspace binding, clearing the versioned binding also records a workspace `disabled` override on any same-named non-versioned global extension in the same workspace-scoped store transaction so the global extension is not silently revived while the versioned slot becomes eligible for pruning.

Batch activation requests use Extension names:

```json
{
  "extensionNames": ["formatter", "review-tools"],
  "state": "disabled"
}
```

The workspace batch also accepts `"state": "inherit"` (and optional `"suppressGlobalFallback": true` when `state` is `"inherit"`), and scopes turn-reader checks to the target workspace so active turns in sibling workspaces do not block it. Terminal global results contain `name` and `defaultActivation`; workspace results contain `name`, `workspaceActivation` (`null` for inherit, or `"disabled"` when `suppressGlobalFallback` disables a same-named global extension), and `effectiveActivation`. Malformed names reject the request; conflicts with existing Store identities fail atomically without a partial commit. An unknown `inherit` target is not persisted, because clearing an override must not manufacture a default-activation declaration or replace later install consent.

When `versioned_workspace_extensions` is advertised, `POST /extensions/prune` reclaims unreferenced versioned slots under `<QWEN_HOME>/extension-versions/` (never primary global extensions under `<QWEN_HOME>/extensions/`). It accepts an optional JSON body:

```json
{
  "dryRun": false,
  "missingWorkspaces": true,
  "pruneDisabled": false
}
```

All three fields are optional booleans defaulting to `false`. `dryRun: true` previews reclaimable slots without modifying disk or store state. `missingWorkspaces: true` drops version bindings whose workspace directories no longer exist on disk before pruning. `pruneDisabled: true` detaches disabled-only versioned slots (slots with no enabled workspace reference), recording a workspace `disabled` override on any same-named non-versioned global extension so reclaiming a disabled slot never revives the global copy. Extensions declared in any registered trusted local workspace's `.qwen/extensions.json` are protected from pruning. The route returns `202` with a terminal result containing `status: "pruned"`, `dryRun`, `removedWorkspaceRefs`, and `pruned` (`[{ extensionId, name, versionSlot }]`), and honors `?waitForTurnDrainMs=...`.

Every accepted asynchronous mutation returns:

```http
HTTP/1.1 202 Accepted
Location: /extensions/operations/<operation-id>
Retry-After: 1
Content-Type: application/json

{"accepted":true,"operationId":"<operation-id>"}
```

Workspace-qualified mutations use the same global `/extensions/operations/:operationId` polling path. Operation history is process-local, keeps only a bounded number of terminal entries, and is lost on daemon restart; clients must re-read the catalog or workspace projection and compare generations when an operation id disappears.

An operation snapshot has this shape:

```json
{
  "v": 1,
  "operationId": "<operation-id>",
  "operation": "install",
  "status": "running",
  "phase": "preparing",
  "createdAt": 1750000000000,
  "updatedAt": 1750000000100,
  "source": "owner/repository",
  "name": "demo"
}
```

`status` transitions from `queued` to `running`, then to `succeeded`, `succeeded_with_warnings`, or `failed`. While running, `phase` is `preparing`, `committing`, or `reconciling`. Terminal success may include `result` with `status` equal to `installed`, `enabled`, `disabled`, `updated`, `uninstalled`, `checked`, or `refreshed`; reconciliation results can additionally contain `refreshed`, `failed`, and `error`, while batch activation results contain ordered `results`. Update checks return `result.states`, keyed by extension name, with values such as `checking for updates`, `update available`, `up to date`, `not updatable`, or `error`. Credentials and authorization headers are never operation fields.

A durable commit followed by incomplete cleanup or runtime reconciliation is not reported as a failed mutation. It returns `succeeded_with_warnings` and preserves the committed result:

```json
{
  "v": 1,
  "operationId": "<operation-id>",
  "operation": "uninstall",
  "status": "succeeded_with_warnings",
  "createdAt": 1750000000000,
  "updatedAt": 1750000000200,
  "result": {
    "status": "uninstalled",
    "name": "demo",
    "refreshed": 2,
    "failed": 0
  },
  "warnings": [
    {
      "workspaceId": "workspace-id",
      "workspaceCwd": "/absolute/workspace",
      "code": "reconcile_slow",
      "error": "Runtime reconciliation took 31000ms."
    }
  ]
}
```

Warning `workspaceId` and `code` are optional; `workspaceCwd` and `error` are always present. Clients should display warnings, refresh their catalog/projection, and must not retry the durable mutation blindly.

Validation and authorization failures are synchronous HTTP errors using `{ "error": "...", "code": "..." }` when a stable code exists. Important cases are `400 invalid_extension_id`, `400 invalid_extension_names`, `400 invalid_extension_name`, `400 invalid_extension_activation`, `400 workspace_mismatch`, `403 untrusted_workspace`, `404 extension_operation_not_found`, and `429 extension_queue_full`. Install validation also returns `400` for invalid source/ref/registry options, missing consent, or missing/invalid initial activation. A mutation that fails after `202` is represented, while retained in operation history, with `status: "failed"`, `error`, and an optional stable `code`; common codes include `extension_prepare_timeout` and `extension_conflict`. HTTP `404` for an operation does not imply rollback because operation history is not durable.

`daemon_status` advertises `GET /daemon/status`, the consolidated read-only
operator diagnostic snapshot documented below.

`daemon_status_lightweight` advertises lightweight polling options on
`GET /daemon/status`:

- `?detail=health` returns a compact health envelope with the exact same issue
  rollup as `detail=summary`. Top-level fields are `v`, `detail`, `generatedAt`,
  `status`, and `issues`; `daemon` is compacted to `pid`, `uptimeMs`, optional
  `qwenCodeVersion`, and optional `runId`. On the ready runtime, `runtime`
  carries `activity`, `memory.pressure`, `loadAdmission`, and `diskSpace` where
  available, with `diskSpace.mounts` filtered to non-`ok` alerting mounts. It
  omits `capabilities`, `limits`, `workspaces`, `security`, `full`, the other
  `daemon` fields (`mode`, `workspaceCwd`, `logMode`, `logHealth`, `logIssues`,
  `logDroppedRecords`, `logDroppedBytes`), all `runtime.memory` members except
  `pressure`, `runtime.loading`, `runtime.error`, and the `runtime` members
  `sessions`, `permissions`, `channel`, `channelWorker`, `channelWorkers`,
  `transport`, `rateLimit`, `nativeScanner`, `perf`, `metrics`, and `process`.
  Payload size is about 1 KB on a healthy
  host and grows with issues and alerting mounts (each alerting mount adds its
  full mount snapshot). The bootstrap app supports `detail=health` too, but its
  health envelope carries `runtime.loading`, optional `error`, `activity`, and
  optional `diskSpace` without `memory.pressure` or `loadAdmission`.
- On the ready runtime, `?metricsSince=<timestampMs>` (strict non-negative
  finite integer; invalid values return `400 invalid_metrics_since`) filters
  `runtime.metrics.series` to buckets with `t > metricsSince` while keeping
  `runtime.metrics` present so incremental pollers can merge new buckets into
  a local 180-bucket window. The bootstrap app has no metrics ring: it validates
  `metricsSince` but ignores it and never includes `runtime.metrics`.

`daemon_update` advertises the process-global `GET /daemon/update`,
`POST /daemon/update/prepare`, and `POST /daemon/update/restart` surface.

`scheduled_task_owner_selection` is an always-on tag advertising that scheduled-task item mutations `PATCH /scheduled-tasks/:id`, `DELETE /scheduled-tasks/:id`, and `POST /scheduled-tasks/:id/run` (including workspace-qualified forms) accept an optional `expectedSessionId` query parameter for same-workspace records. It asserts the bound owner of the selected task; it never rebinds a task. An empty value selects an unbound task. Omitting it preserves legacy behavior for a unique id, but an id with multiple matching records returns 409 `ambiguous_scheduled_task_id` without mutating any record. New clients require this feature before an owner-selected mutation; unqualified legacy calls retain their existing behavior, and an omitted owner selects the then-current unique record rather than asserting an older snapshot's identity (the capability preflight is not a transaction across replacing the backend before mutation). A supplied owner with no matching record returns 404; multiple matching records return 409. Bound-owner pending deletion records a `[sessionId, taskId]` intent, so returning 404 for an already consumed one-shot still vetoes its later restoration, without vetoing another owner's restoration. Rejected owner selections and ambiguous ids acquire no incumbent owner's veto. Repeated or non-scalar selectors return 400 `invalid_expected_session_id`. Creation refuses a generated id collision with 409 `scheduled_task_id_conflict` rather than appending a duplicate. Per-run dispatch outcomes use the selected owner and an exact in-flight run identifier, including when same-owner manual runs share a timestamp; natural dispatch likewise constrains its annotation to the fired task owner rather than every row with that ID. Natural one-shot consumption and failure restoration also preserve owner-scoped siblings and observe both the legacy bare ID and fired-owner deletion generations.

`scheduled_task_gate` advertises the optional `gate` on `POST` and
`PATCH /scheduled-tasks`, and `gate` and `gateStatus` on task views. A gate is
a shell command the owning session runs at each fire, outside the model:
exit 0 with output delivers the fire with that output attached, exit 0 with
nothing on stdout skips it, and a non-zero exit is reported when the gate
starts failing, not at every fire.
`gateStatus.lastOutcome` is `quiet`, `delivered`, `failed` or `blocked`.

- A gate needs a recurring task: `POST` with `recurring: false`, or a `PATCH`
  that sets a gate on a one-shot or turns a gated task one-shot, answers 400
  `gate_requires_recurring`; a task already in that state keeps its other
  edits. A malformed gate (empty on `POST`, only a comment, over 2048
  characters, a NUL character or an unpaired UTF-16 surrogate, a shell wrapper
  such as `bash -c '…'`, or
  any part backgrounded with `&`) answers 400 `invalid_gate`.
  The `&` check is lexical and best-effort; where unsure it refuses (an `&` in
  a comment, a heredoc body or `(( … ))`), and a gate that gets past it is
  reported `failed` when it exits with nothing on stdout while a background
  part still holds its stdout (outside the bwrap shell sandbox, whose PID
  namespace ends that part with the command).
  On `PATCH`, `gate: null` or `gate: ""` clears the gate and its `condition`.
- A legacy task guarded by a `condition` refuses any `gate` key in a `PATCH`
  with 409 `task_legacy_unsupported`, so a client sends `gate` only when it
  changes it.
- A gate written through these routes carries no confirmation from the
  session. It runs unattended only where a `monitor` call of the same command
  would run without asking: under a saved `Monitor(...)` or `Bash(...)` allow
  rule, as a read-only command, or in an auto or yolo session. A deny rule
  blocks it in every mode and plan mode blocks it; a blocked fire settles
  `blocked`.
- Clients must not send `gate` to a daemon without this tag: such a daemon
  drops it on `POST` and answers a gate-only `PATCH` with 400 `empty_patch`.

`autofix_pr_watches` advertises `GET /autofix-pr/watches` (the primary
workspace) and `GET /workspaces/:workspace/autofix-pr/watches` (a registered,
trusted one). Each answers the `/autofix-pr` watches of the workspace's clone
as `qwen autofix-pr status` lists them, read from the watches' files under
the clone's main worktree (`.qwen/tmp`), each opened without following a link
and without blocking. No lock is taken, GitHub is not asked, and no git
command runs but `git worktree list`, which finds the clone. The answer is
`{ v: 1, available, reason?, root?, now?, watches, unreadable? }`: `available` is false,
with no watches, when no git repository is found for the workspace (or git
cannot run there); `reason: 'not-a-repository'` is present only when filesystem
discovery confirmed no repository covers the workspace (a broken repository or
enumeration failure omits it), and `root` is the clone's main worktree, the same for two
workspaces of one clone. A watch carries the fields of `status` (Section 6.10
of the `/autofix-pr` design) but `thisSession`, `worktreePath`, `pushTarget`,
`gitTrusted` and `worktreeWork`; its `session` is the session that owns it,
which may be no session of this daemon. Stopping a watch is the skill's
(`/autofix-pr stop <n>` in the session that owns it); these routes change
nothing.

`autofix_pr_watches_batch` advertises `POST /autofix-pr/watches` (selected-runtime
batch ownership, charged to the `read` rate-limit tier). Request body:
`{ workspaces: string[] }` with 1–100 explicit workspace selectors (each bounded
by the shared workspace-selector length cap). The daemon validates registration
(`404 workspace_not_found`, never falling back to the primary workspace),
runtime currency (`503 workspace_runtime_unavailable`), and trust
(`403 untrusted_workspace`) independently per member, groups trusted workspaces
sharing the same git clone via spawn-free async `.git`/`commondir` resolution,
runs `git worktree list` and the clone scan once per group after verifying each
member lies inside the representative's reported worktrees (falling back
individually on any mismatch), and responds `200` with `Cache-Control: no-store`
and `{ v: 1, clones: Record<string, AutofixPrWatchesView>, workspaces: Array<...> }`
where `clones` omits any clone whose grouped members all closed mid-flight.
Clients pre-flight `autofix_pr_watches_batch` once before batching polls and
retain the single-workspace `GET` routes for single-workspace daemons and older
daemons.

**Autofix PR fleet control (`process-global` and `selected-runtime` scopes).**
The daemon mounts four authenticated routes governing the shared autofix PR
repair concurrency gate (`serve.autofixPr`) and post-fix audit visibility:

- `GET /autofix-pr/fleet` (`process-global`, `read` rate-limit tier,
  `Cache-Control: no-store`): returns
  `{ v: 1, paused, maxConcurrentRounds, centralDriverEnabled, running, queued }`
  where each `running` entry carries `{ prKey, sessionId, workspaceCwd, startedAt }`
  and each `queued` entry carries `{ prKey, sessionId, workspaceCwd, enqueuedAt, reason }`.
  When post-fix auditing or file-overlap tracking is wired, the `v: 1` response
  additively includes optional `auditing` (`AutofixFleetAuditEntry[]`),
  `auditStates` (`Record<string, AutofixFleetAuditEntry>`), and
  `collisionGroups` (`AutofixFleetCollisionGroupSummary[]`); older daemons or
  unconfigured instances omit these fields.
- `POST /autofix-pr/fleet/pause` (`process-global`, `mutation` rate-limit tier):
  idempotently freezes further dispatches from the wait queue without
  interrupting rounds already running, answering `200` `{ ok: true, paused: true }`.
- `POST /autofix-pr/fleet/resume` (`process-global`, `mutation` rate-limit tier):
  idempotently clears the pause and drains queued PRs in FIFO order up to
  `maxConcurrentRounds`, answering `200` `{ ok: true, paused: false }`.
- `POST /autofix-pr/fleet/audit` (`selected-runtime`, `mutation` rate-limit tier,
  `Cache-Control: no-store`): requests an on-demand post-fix audit for a bound
  PR. Accepts `{ sessionId, prKey, workspaceId?, workspaceCwd?, force? }` and
  requires `sessionId`, `prKey`, and at least one workspace selector (`workspaceId`
  or `workspaceCwd`); it resolves the target workspace fail-closed, never falls
  back to the primary runtime, and rejects a cached watch owned by a different
  workspace (`400` `invalid_request`, `403`
  `workspace_untrusted`, `404` `workspace_not_found` / `watch_not_found`, `409`
  `workspace_ambiguous` / `conflict`, `501` `audit_disabled` when post-fix audit
  is not configured/enabled, `503` `workspace_draining`). On admission it answers
  `202` (`started` / `queued`) or `200` (`already_running` / `already_clean`)
  with `{ ok: true, status, auditSessionId?, prKey }`.

**PR watch observation diagnostics (`process-global` scope).**
`GET /autofix-pr/watch-diagnostics` (`process-global`, `read` rate-limit tier,
`Cache-Control: no-store`) returns a read-only projection over the daemon's
native PR watch state store: `{ v: 1, now, watches, unreadableCount,
invalidCount, truncated, unavailable? }`. Each `watches` entry carries the
canonical `host/repo#number` key, `observedAt` / `detailObservedAt`, optional
evaluator flags (`awaitingBaseline`, `checksPending`, `checksAwaitedSince`),
`ended`, and bounded `pendingCount` / `pendingKinds`. `state`, `checks`, and
conflict flags are omitted until the surface consumes them. The route never
creates or mutates the store,
omits filesystem paths and error details, returns `unavailable: true` when the
store cannot be listed, and never selects or falls back to a workspace runtime.

**Conditional tags.** These feature tags are advertised only when their deployment toggle, runtime wiring, or availability condition is active. Tag presence means the documented behavior is available; absence means either an older daemon predating the tag or a current daemon where that condition is false. Currently:

<!-- conditional-serve-features:start -->

| Tag                                       | Advertised when …                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_collaboration_v1`                  | at least one registered workspace opted into persistent workspace Agent collaboration via `experimental.agentCollaboration` (any scope, workspace included) or `QWEN_CODE_ENABLE_AGENT_COLLABORATION=1`. Present means `/workspaces/:workspace/agent/*` and the Agent Host transport routes are mounted; `workspaces[].agentCollaborationEnabled` identifies each workspace's opt-in state, and clients must only show or call the collaboration surface for enabled entries. Older daemons omit that workspace field, so clients may fall back to this top-level tag for compatibility. Absent means collaboration is not served on this response — the tag is recomputed per request, not snapshotted at boot — so a client must drop the entry point rather than render it and let the calls 404. First enabling it requires a restart; toggling it for a workspace while another already has it on takes effect on the next request. Distinct from the unconditional `workspace_agents` tag, which is subagent-definition CRUD.                            |
| `workspace_session_transfer_v1`           | Local daemon with no execution sandbox, private Hosted Harness profile or host export policy. Allows moves between linked daemons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `session_message_deletion`                | the private Hosted Harness profile is not active. Lists and deletes message groups through live-session-owner routes; ordinary local daemon sessions support physical deletion, while Managed authoritative storage and SSH workspaces reject it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `hosted_harness_private_v1`               | the private Hosted Harness profile is active; only its authenticated session API is available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `managed_session_journal_delta_v1`        | the private Hosted Harness profile is active (same condition as `hosted_harness_private_v1`) and this build can open Managed Session journals containing `message.delta` records. A control plane requires the tag at capability negotiation, so a rolled-back Harness predating those records is refused once there instead of failing every Session open (`managed_session_open_failed`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `require_auth`                            | the daemon was started with `--require-auth` (or `requireAuth: true` via the embedded API). Bearer token is mandatory on every normal API route, including `/health` on loopback binds; channel webhook ingress keeps its independent shared-secret authentication, and Web Shell document and asset routes remain pre-auth.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `mcp_workspace_pool`                      | the shared MCP transport pool is active. Omitted when `QWEN_SERVE_NO_MCP_POOL=1` disables the pool.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `mcp_pool_restart`                        | the shared MCP transport pool is active; restart responses may include pool-aware multi-entry shapes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `external_tool_guard`                     | `qwen serve` completed the startup handshake for `--external-tool-guard-mode=required`; every spawned ACP channel must acknowledge the installed callback before Session creation, and every supported top-level managed ACP tool invocation that reaches the final execution boundary must receive one external pre-execution allow. Earlier permission/hook denials make no provider request. Nested AgentCore execution is outside v1 and is rejected while this external provider mode is active. The tag reflects only the external provider: independently of it, every daemon applies the built-in Git relocation guard to the managed tools that carry a shell command line (`run_shell_command` and `monitor`), so the absence of this tag does not mean no pre-execution denials.                                                                                                                                                                                                                                                                    |
| `allow_origin`                            | T2.4 ([#4514](https://github.com/QwenLM/qwen-code/issues/4514)). The daemon was started with at least one `--allow-origin <pattern>` (or `allowOrigins: [...]` via the embedded API). Cross-origin requests from matched origins receive proper CORS response headers; unmatched origins still get the default 403. The configured pattern list is intentionally NOT echoed in `/capabilities` to avoid leaking the trusted-origin set to unauthenticated readers — a browser client already knows its own origin.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `prompt_absolute_deadline`                | `--prompt-deadline-ms` / `QWEN_SERVE_PROMPT_DEADLINE_MS` / `ServeOptions.promptDeadlineMs` is set to a positive integer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `turn_extension_lease_only`               | Reserve a managed extension generation independently of Skill file snapshots.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `turn_extension_store_lease`              | A trusted local runtime can hold a verified managed extension generation while a turn executes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `session_sub_session_send_managed`        | The daemon has an available same-instance Managed sub-session bridge.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `session_retire_if_idle`                  | A trusted local runtime is available for generation-fenced, durable source session retirement.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `writer_idle_timeout`                     | `--writer-idle-timeout-ms` / `QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS` / `ServeOptions.writerIdleTimeoutMs` is set to a positive integer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `workspace_settings`                      | the daemon was created with settings persistence available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `workspace_model_preferences`             | settings persistence is available, the private Hosted Harness profile is inactive, and experimental paired engines are off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `user_language_sync`                      | the daemon was created with settings persistence available (same condition as `workspace_settings`), so the sessionless `POST /language` route is registered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `workspace_voice`                         | settings persistence is available, so the legacy primary workspace Voice settings routes are active.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `workspace_voice_transcription`           | the primary workspace has a configured Voice transcription model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `session_shell_command`                   | Session shell execution is explicitly enabled and effective under bearer auth or trusted-loopback authority; calls still require a session-bound client id.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `standalone_sessions_v1`                  | the daemon has installed the complete standalone-session runtime, lifecycle coordinator, durable deletion journal, managed-directory implementation, and `/standalone/sessions` route family. Direct embeds without the complete dependency graph omit both the routes and this tag.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `standalone_session_options_v1`           | the complete standalone-session runtime is installed (same condition as `standalone_sessions_v1`), so the read-only, sessionless `GET /standalone/session-options` route is registered on the internal Conversations runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `session_pr_refresh`                      | the session PR refresh coordinator is active (`QWEN_SESSION_PR_REFRESH_MINUTES` not `0` and `sessionPrRefreshBound` installed on `app.locals`), so `POST /workspaces/:workspace/session/:id/prs/:number/refresh` can refresh one bound pull request on demand for a selected trusted workspace runtime. Independent from `workspace_qualified_rest_core` so older daemons or daemons with PR refresh disabled omit the tag.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `session_pr_actions`                      | the private Hosted Harness profile is not active. Exposes selected-runtime trusted-workspace GitHub pull request actions (`POST /workspaces/:workspace/session/:id/prs/:number/update-branch`, `GET /workspaces/:workspace/session/:id/prs/:number/blocking-reviews`, and `POST /workspaces/:workspace/session/:id/prs/:number/reviews/:reviewId/dismiss`) restricted to open GitHub PR bindings on allowed hosts, with best-effort post-action refresh when `sessionPrRefreshBound` is available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `session_pr_merge`                        | the private Hosted Harness profile is not active. Exposes selected-runtime trusted-workspace GitHub pull request merge and auto-merge actions (`GET /workspaces/:workspace/session/:id/prs/:number/merge-info`, `POST /workspaces/:workspace/session/:id/prs/:number/merge`, `POST /workspaces/:workspace/session/:id/prs/:number/auto-merge`, and `POST /workspaces/:workspace/session/:id/prs/:number/auto-merge/disable`) restricted to open GitHub PR bindings on allowed hosts, requiring `expectedHeadSha` on merge/enable-auto-merge and resolving GraphQL PR node IDs server-side, with best-effort post-action refresh when `sessionPrRefreshBound` is available.                                                                                                                                                                                                                                                                                                                                                                                     |
| `session_pr_retarget`                     | the private Hosted Harness profile is not active and execution sandbox is disabled. Exposes selected-runtime trusted-workspace GitHub pull request base-branch retarget inspection and mutation (`GET /workspaces/:workspace/session/:id/prs/:number/retarget-info` and `POST /workspaces/:workspace/session/:id/prs/:number/retarget`) restricted to open GitHub PR bindings on allowed hosts, verifying live `expectedBaseRefName` before patching, with best-effort post-action refresh when `sessionPrRefreshBound` is available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `workspace_github_pr_retarget`            | the private Hosted Harness profile is not active and execution sandbox is disabled. Exposes selected-runtime trusted-workspace GitHub pull request base-branch retarget inspection and mutation (`GET /workspaces/:workspace/github/prs/:number/retarget-info` and `POST /workspaces/:workspace/github/prs/:number/retarget`) for workspace PR decision views, verifying live `expectedBaseRefName` before patching and invalidating PR decision, list, discussion, and file-diff caches.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `session_artifacts_persistence`           | session artifact persistence is wired for the runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `session_artifact_library`                | Session artifact persistence is wired; supports trusted workspace-owner reads/removal of live, cold, and archived registrations via `/workspaces/:workspace/session/:id/artifact-library`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `workspace_artifact_library`              | Persisted workspace-wide artifact queries, batch session queries and explicit-pair removal via `/workspaces/:workspace/artifact-library`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `workspace_artifact_library_stream`       | Session metadata on all artifact-library reads and opt-in finite SSE for full and selected-session queries; requires artifact persistence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `session_sources`                         | session source persistence is wired for the runtime. Registers metadata-only workspace files, uploaded attachments, and HTTP(S) links through the live session owner.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `session_source_sessions`                 | Session persistence supports delegated sessions. Request `GET /session/:id/sources?includeSessions=true` to include them. Without this flag clients receive only the three original locator types at the same revision.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `generated_ui_state`                      | Generated UI cards can save and read view state through `/session/:id/generated-ui/state/:cardId` on the live session owner.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `session_generation`                      | session generation helpers are available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `session_btw_stream`                      | Every registered runtime bridge supports resumable BTW streaming. Clients must check this flag before calling `/session/:id/btw/stream`; otherwise use the existing JSON BTW interface.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `scheduled_task_session_reuse`            | durable scheduled-task session management is active and every managed daemon runtime has installed the callback that lets a task explicitly bind to its current existing session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `scheduled_task_webhooks`                 | the private Hosted Harness profile is inactive and execution sandbox is disabled. Per-task external webhook trigger routes are mounted ahead of daemon bearer auth (authenticated only by each task's 256-bit Bearer or HMAC-SHA256 secret), while management and delivery inspection routes remain behind bearer auth; Web Shell exposes starter automation templates, webhook configuration, and recent redacted delivery logs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `workspace_generation`                    | workspace-scoped generation helpers are available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `workspace_generation_options`            | Accepts workspace selection, fast-only routing, and per-request reasoning in `POST /workspace/generate`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `workspace_github_pr_review_guide`        | On-demand AI PR review guide routes (`GET`/`POST /workspaces/:workspace/github/prs/:number/review-guide`) are available when workspace stateless generation is wired (`workspaceGenerationOptionsAvailable`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `rate_limit`                              | `--rate-limit` / `QWEN_SERVE_RATE_LIMIT=1` / `ServeOptions.rateLimit` is enabled.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `workspace_reload`                        | workspace reload support is available in the embedded route configuration.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `workspace_trust_grant`                   | Trust hot-reload is wired (same condition as `workspace_trust_hot_reload`). Both grant routes trust only the bound folder, retaining an existing `TRUST_FOLDER` or `TRUST_PARENT` rule. After persistence, `200` returns v1 status only if host policy and reported status are trusted; otherwise `409 { error, code: "trust_grant_ineffective" }` names the checked state/source in `error`, including policy-load or IDE/file refusal. Trust-file persistence failures return `500 trusted_folders_invalid` for `FatalConfigError`, otherwise `500 internal_error`. Trust-file reads accept the JSONC writer's comments and trailing commas. Routes are served without hot reload too: the daemon's own API grant updates cached v1 status immediately, but startup-bound gates require restart (`requiresDaemonRestartForChanges: true`). External terminal/file edits need a daemon restart to update that cached status.                                                                                                                                  |
| `workspace_trust_hot_reload`              | workspace trust policy monitoring and runtime-generation reconciliation are wired, so trust changes take effect without restarting the daemon and v2 trust status reports convergence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `channel_reload`                          | a daemon-managed channel worker manager is enabled and can reload its current selection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `channel_control`                         | daemon-managed channel worker runtime control is wired.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `channel_management`                      | workspace-scoped Channel settings, lifecycle, and pairing management are wired.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `channel_delete_config_loss_convergence`  | workspace Channel management is wired (same condition as `channel_management`). `DELETE /workspaces/:workspace/channels/:name` converges a Channel whose configuration is gone from the merged settings view the Worker resolves (system + user + workspace scopes): the runtime must be silent about the Channel or confirm exactly one committed Worker owner in that workspace, which is stopped before the persisted startup selection held in that scope is removed, instead of reporting `channel_instance_not_found`. A Channel whose configuration the merged view still contains but the workspace's resolved channel settings scope does not own — one configured only at user or system scope while the workspace is a project directory — reports `channel_instance_not_found` with the runtime untouched; a Channel the resolved scope does configure is deleted normally, and a workspace whose directory is the user's home directory resolves that scope to the shared user file, so a user-scope Channel is configured — and deleted — there. |
| `multi_workspace_sessions`                | more than one workspace runtime is registered, so session creation can select a trusted runtime by cwd.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `multi_workspace_session_rewind`          | more than one workspace runtime is registered; singular live-session rewind routes resolve the owning runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `multi_workspace_session_shell`           | More than one workspace runtime is registered and session shell execution is explicitly enabled under bearer auth or trusted-loopback authority; singular REST shell resolves the owning runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `dynamic_workspace_registration`          | a workspace runtime factory is wired into the daemon, so an existing trusted directory can be registered as a secondary runtime at runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `persistent_workspace_registration`       | a workspace registration store is wired into the daemon. Production `runQwenServe` supplies the user-level store automatically; direct `createServeApp` embeds must inject one explicitly and own startup restoration of their workspace registry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `scratch_workspace_registration`          | managed scratch workspace creation is available — a runtime factory, a validated managed scratch root, and runtime disposal are wired, and every managed runtime respects the scratch root boundary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `git_workspace_clone`                     | the daemon host has a `git` binary; `POST /workspaces` with `{ kind: "git", url, target }` starts an asynchronous clone job whose routes report progress, cancellation, and the canonical cwd. Hosts without `git` omit the tag.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `workspace_runtime_removal`               | removable secondary runtimes — dynamic, persistence-restored, or passed via `--workspace` at startup — can be drained and removed through the management route.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `workspace_directories`                   | the daemon persists workspace settings and every trusted local runtime can apply extra directories to its live sessions: `/workspaces/:workspace/directories` lists, adds, and removes the entries persisted at workspace scope (`context.includeDirectories`). SSH, managed, and standalone workspaces are rejected even when the tag is present, and experimental paired-engine daemons omit the tag and the route because a workspace-scoped mutation cannot reach the managed child.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `native_directory_picker`                 | the daemon host can open a native OS directory picker (`osascript` on macOS, PowerShell on Windows, `zenity` on a Linux host with a display). Headless hosts omit the tag so clients withhold the daemon-native picker instead of surfacing a guaranteed failure. Web Shell hides Browse when no picker is available; an [embedding-host directory picker](../design/web-shell-host-directory-picker.md#public-api-and-precedence) can provide it without this tag.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `workspace_git_worktree_artifact_release` | the daemon host supports preview-then-confirm release of disposable build outputs inside linked Git worktrees (`POST /workspaces/:workspace/git/worktrees/artifacts/release/preview` and `POST /workspaces/:workspace/git/worktrees/artifacts/release`). Advertised only on Linux hosts without execution sandbox because owner-process verification relies on `/proc`; non-Linux hosts and sandboxed daemons omit the tag so Web Shell hides the release trigger; direct calls on non-Linux hosts fail closed with `409 worktree_process_unknown` and sandboxed daemons reject them as unsupported operations.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `workspace_runtime_stop`                  | the daemon owns ACP process accounting, complete independent-activity and scheduled-task observations, and a runtime bridge supporting confirmed stop and receipt snapshots. Unsupported individual runtimes are disabled in the preview.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `workspace_runtime`                       | every active workspace bridge provides an authoritative runtime lifecycle snapshot; mixed or legacy injected bridges omit the tag.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `workspace_skills_config_runtime`         | every active workspace supports authoritative runtime lifecycle and the split config/runtime Skills routes used by Skills management and the new-session composer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `skill_archive_install`                   | authoritative workspace lifecycle, raw Skill archive installation, and owner-scoped attempt receipts are available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `skill_zip_file_source`                   | authoritative workspace lifecycle, daemon-local ZIP copying, and owner-scoped attempt receipts are available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `workspace_skill_files`                   | authoritative workspace lifecycle supports inline Skill file listing, reading, editing, deletion, template creation, and recorded GitHub source refresh.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `workspace_local_open`                    | the daemon host can open a workspace directory in the host's OS file manager (`open` on macOS, `explorer.exe` on Windows, `xdg-open` on a Linux host with a display). Headless hosts omit the tag so clients hide the Open-locally affordance instead of surfacing a guaranteed launch failure. The opened path is always the resolved registered workspace cwd, via `POST /workspaces/:workspace/open`; the route accepts an optional JSON body `{ "target": "terminal" }` (absent/other = folder) and answers `{ kind: 'workspace-local-open', opened: true, target }` with `target` set to `folder` or `terminal`.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `workspace_local_file_open`               | A loopback GUI host accepts operator-only `POST /workspaces/:workspace/open-file` for a trusted workspace file. Send a relative `path` and `action` of `applications`, `open` or `reveal`. On macOS, `open` may include an `applicationId` returned by `applications`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `workspace_local_terminal`                | the daemon host can open a terminal window in a workspace directory (`open -a Terminal` on macOS, `wt.exe` with `cmd.exe` fallback on Windows, `gnome-terminal`/`konsole`/`xterm` on a Linux host with a display). Headless hosts omit the tag so clients hide the Open-in-terminal affordance instead of surfacing a guaranteed launch failure. Served by `POST /workspaces/:workspace/open` with body `{ "target": "terminal" }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `workspace_qualified_acp`                 | ACP HTTP and multi-workspace runtimes are active, so the plural ACP endpoint can select a secondary runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `workspace_qualified_voice`               | multi-workspace runtimes and the shared ACP/Voice WebSocket listener are active, so every workspace-qualified Voice modality is reachable for a secondary runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `workspace_qualified_memory`              | ACP HTTP and multi-workspace runtimes are active, so workspace-qualified managed-memory routes can select a per-workspace task lane for remember, forget, and dream operations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `client_mcp_over_ws`                      | the daemon accepts client-hosted MCP servers over the ACP WebSocket. This is an explicit opt-in, not required for the CDP tunnel path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `cdp_tunnel_over_ws`                      | the daemon exposes the reverse `/cdp` WebSocket tunnel, either by explicit opt-in or because a Chrome extension origin is allowed. This only means the tunnel exists; it does not mean Chrome DevTools MCP tools are registered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `browser_automation_mcp`                  | ACP HTTP is enabled, `cdp_tunnel_over_ws` is active, no bearer token blocks `/cdp`, and `QWEN_CDP_MCP_COMMAND` names an external stdio MCP adapter. The main CLI package does not bundle a browser automation adapter; without this tag, Chrome extension side-panel chat may still work, but console/network/screenshot/click tools are not registered by default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `voice_transcribe`                        | the Voice WebSocket endpoint is mounted; a configured Voice model is still required for a successful transcription.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `realtime_voice`                          | the macOS WebShell daemon has Live Voice enabled and the native Host opted in with `QWEN_SERVE_LIVE_NATIVE_HOST=1` (off by default; see below). `/live/status` reports readiness, but the capability is withdrawn until the feature is enabled.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `realtime_voice_web`                      | Live Voice is enabled and the Web Shell page may itself be the audio endpoint over WS `/live/web`, on any platform, and the default endpoint (the native Host is macOS-only and opt-in). The route authenticates like `/voice/stream` (bearer subprotocol), requires a trusted primary workspace, and speaks the Live Host protocol with a reduced hello: microphone permission plus the audio input/output self-checks. A single Host lease remains: a native Host supersedes a browser (`4010`), a browser never displaces a native Host (`4009`), and a second tab takes over only with `?takeover=1`. `/live/status` reports `host.kind: "browser"`; screen capture needs a shared screen (below), and a shortcut change is stored for the next native Host rather than registered.                                                                                                                                                                                                                                                                        |
| `web_terminal`                            | ACP HTTP is enabled, so the authenticated Web Terminal endpoint is available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `workspace_order`                         | a workspace registration store is wired into the daemon; shared presentation order is persisted under its primary workspace scope.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `user_skill_activation`                   | User settings persistence is available. `PUT /skills/activation` saves exact-name User preferences and queues asynchronous propagation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

<!-- conditional-serve-features:end -->

Live Voice uses the Web Shell endpoint (`realtime_voice_web`, WS `/live/web`) on every platform by default. The native macOS Host is opt-in: only a macOS daemon started with `QWEN_SERVE_LIVE_NATIVE_HOST=1` advertises `realtime_voice`, registers WS `/live/host` and installs the Host when Live is enabled. Without it, `/live/setup` reports `nativeHost: false` with a non-retryable `install` error, and `POST /live/setup/install` and `POST /live/setup/launch` answer `409 live_native_host_unavailable`.

A browser Host answers `host.capture_visual` only while the user is sharing a
screen with the page, which the page reports in its hello as
`selfChecks.screenShare`. Sharing is a separate, explicit act — the model asks
mid-turn, and `getDisplayMedia` needs a user gesture — so the page holds the
stream and takes one frame per request. With nothing shared it answers
`success: false` immediately rather than letting the request time out.

Because a page cannot write to the daemon's filesystem, it sends only the JPEG.
The daemon ignores any `screenshotPath` a browser lease reports and stores the
image itself, under a name it chooses, in the same private capture directory a
native Host writes to. A native Host still persists its own PNG and passes the
path, as before.

`mcp_guardrails` is **not** in this conditional table — it's an always-on tag, advertised whenever the binary supports the new `/workspace/mcp` budget fields, regardless of whether the operator configured a budget. Operators who haven't set `--mcp-client-budget` still get the new fields (with `budgetMode: 'off'`, `budgets: []`).

`mcp_guardrail_events` (issue [#4175](https://github.com/QwenLM/qwen-code/issues/4175) PR 14b) advertises the typed SSE push events that surface MCP budget state crossings without a poll loop. Two frame types arrive on `GET /session/:id/events`:

- `mcp_budget_warning` — fires once on the upward 75% crossing of `reservedSlots.size / clientBudget`. Re-arms only after the ratio drops below 37.5% (`MCP_BUDGET_REARM_FRACTION`). Mirrors PR 10's `slow_client_warning` hysteresis, but at the manager level rather than the per-subscriber backlog level. Payload: `{ liveCount, reservedCount, budget, thresholdRatio: 0.75, mode: 'warn' | 'enforce' }`. Fires under both `warn` and `enforce` modes; never under `off`.
- `mcp_child_refused_batch` — fires at end of each `discoverAllMcpTools*` pass when one or more servers were refused, AND as a length-1 batch on the `readResource` lazy-spawn refusal path. Payload: `{ refusedServers: [{ name, transport, reason: 'budget_exhausted' }, ...], budget, liveCount, reservedCount, mode: 'enforce' }`. `mode` is the literal `'enforce'` because `warn` mode never refuses.

Both events live in the per-session SSE replay ring (they carry an `id`) so a client reconnecting with `Last-Event-ID` resumes through them; the snapshot at `GET /workspace/mcp` is still the source-of-truth for state-after-extended-disconnect. Always-on once advertised — there is no conditional toggle. SDK reducer state (`DaemonSessionViewState`) exposes `mcpBudgetWarningCount`, `lastMcpBudgetWarning`, `mcpChildRefusedBatchCount`, `lastMcpChildRefusedBatch` for adapters that want simple lag-style UI.

## Routes

Clients can feature-detect `session_turn_status` and poll `GET /session/:id/turns/current` or `GET /session/:id/turns/:promptId`. These routes require the live owning Session and never load or scan another workspace. Settled results are best-effort transcript records read from the active branch with a bounded scan; `prompt_not_found` means no result was found in the live queue, 64-entry terminal overlay, or bounded active window. `resultText` is the raw final parent-model answer after the last tool boundary, before optional message rewriting, and may be absent. Results over 32,768 UTF-16 code units include `resultTruncated: true` and `resultCode: "RESULT_TEXT_TRUNCATED"`.

Clients can feature-detect `session_turn_feedback` and report a per-turn satisfied/not-satisfied mark with `POST /session/:id/feedback`, body `{"promptId": "<admitted prompt id>", "rating": "up" | "down"}`. The route is live-session-owner scoped like the turn-status reads: it requires the live owning Session and never falls back to another runtime. The owning ACP child maps `up` to `UserFeedbackRating.GOOD` (3) and `down` to `BAD` (1), fills `session_id`, `model`, and `approval_mode` from its own session Config, and hands the event to the same `logUserFeedback` pipeline the TUI uses — a local `ui_telemetry` chat record plus the usage-statistics-gated RUM upload. The response is `200 {"recorded": boolean}`; `recorded: false` means the session workspace's `ui.enableUserFeedback` setting suppressed collection. Invalid bodies return `400`. Clearing a mark is client-local and has no wire call. The standalone Web Shell offers the marks only when this tag is advertised; see `docs/design/web-shell/web-shell-assistant-feedback-telemetry.md`.

### `GET /health`

Liveness probe. Default form returns `200 {"status":"ok"}` if the listener is up — cheap, no bridge access, suitable for high-frequency k8s/Compose liveness probes.

Pass `?deep=1` (also accepts `?deep=true` or bare `?deep`) for a daemon-wide probe that aggregates bridge **counters** across every managed workspace runtime, including a workspace that is still draining (informational only, not a true liveness check):

```json
{
  "status": "ok",
  "workspaceCount": 2,
  "sessions": 3,
  "pendingPermissions": 1,
  "activePrompts": 1,
  "activeWork": true,
  "activeWorkReporting": "full",
  "activeWorkStaleMs": 4200,
  "connectedClients": 2,
  "connectedClientsMax": 204,
  "listenerConnectedClients": 2,
  "listenerConnectedClientsMax": 204,
  "channelAlive": true,
  "quarantinedChannels": 0,
  "lastActivityAt": "2026-07-15T08:30:00.000Z",
  "idleSinceMs": 120000
}
```

`sessions`, `pendingPermissions`, and `activePrompts` are sums. `activeWork` is true when any runtime has an accepted but unsettled prompt (including a FIFO-waiting prompt), a running background Agent, a queued/in-progress Agent terminal notification, Session-managed background shell or workflow work, or a child-owned Session turn. The aggregate `session` hold covers goal and cron processing, history mutation, and queued or running Monitor continuations; foreground prompts remain daemon-owned. Running Monitors, follow-up suggestions, and external processes the shell registry can no longer track remain outside the field. It is session-scoped: channel-level work with no session attached yet — a spawn in flight, a pending restore, MCP discovery or authentication — is not counted, so `activeWork` may read false while the daemon still declines to reclaim that channel. Do not read this field as "the daemon is reclaimable"; it describes session-owned work only. `activeWorkReporting` says how much of that boolean is actually vouched for: `full` when every live session is covered by a fresh report from a child that reports all required categories, `none` when no session negotiated reporting, and `partial` for anything between — including a stale snapshot or a negotiated child that omits a required category. A snapshot older than three report intervals stops counting as coverage: it is not a report that the session is idle, so the session goes back to reading as retained, exactly as if the child had never reported. Ordinary automatic cleanup is also disabled for a negotiated-but-incomplete child; a child that does not understand `shell` or `session` cannot safely authorize conditional close according to the complete current predicate. Completely unsupported historical children retain legacy cleanup behavior, and explicit close, kill, shutdown, and channel exit remain force operations. `activeWorkStaleMs` is the age of the oldest snapshot the boolean rests on **among the covered sessions**, and is `0` when no session is covered; it is diagnostic, because freshness is already graded into `activeWorkReporting` by the daemon (only the daemon knows each channel's negotiated cadence). The grade is computed once over every managed runtime rather than per runtime and then combined — a runtime with no sessions is vacuously complete, and treating that as evidence would let an empty workspace vouch for another workspace's unreported sessions. `lastActivityAt` is the latest non-null workspace activity time and `idleSinceMs` is derived from that same snapshot. `channelAlive` means at least one managed workspace channel is live; it does not mean every workspace is healthy. `quarantinedChannels` counts quarantined ACP channels across every managed workspace runtime (including draining and transitioning runtimes); if any registered workspace entry is `blocked`, `?deep=1` short-circuits earlier with `503 {"status":"degraded","reason":"workspace_runtime_blocked"}` before aggregating counters or quarantine fields (use `/daemon/status` to inspect quarantined channels alongside a blocked workspace). Otherwise, when `quarantinedChannels` is non-zero, `?deep=1` returns `503` with `status: "degraded"`, `reason: "acp_channel_quarantined"`, and deduplicated `quarantinedChannelReasons` alongside the normal counters, while shallow `/health` continues returning `200 {"status":"ok"}`. `connectedClients` and the optional `rateLimitHits` remain daemon-wide counters rather than per-workspace sums. `connectedClients` is the aggregate long-lived stream occupancy — every SSE surface plus ACP SSE/WebSocket connections, the same scope as the admission cap — and `connectedClientsMax` is that cap (`null` = unlimited); `listenerConnectedClients` / `listenerConnectedClientsMax` are the arriving listener's governing pair: the bound is the tighter of the aggregate cap and that listener's own clamp (the aggregate itself on the primary listener; 51 on `local-control` / `remote-access`), since a lower aggregate binds first on every listener, and `null` = unlimited; the numerator counts the population that bound governs — the daemon total when the aggregate cap binds, the listener's own streams when its clamp binds — so the pair never reads as free headroom on a listener that is already refusing. The per-surface/per-listener breakdown lives in `runtime.transport.streamOccupancy` on `/daemon/status`, while `restSseActive` there remains the REST event surface alone.

Restart controllers should treat the daemon as busy when:

```ts
const busy =
  health.activePrompts > 0 ||
  health.activeWork ||
  health.activeWorkReporting !== 'full';
```

Dropping the third term makes `activeWork === false` indistinguishable from "no child told me anything", which is the one case where acting on it is unsafe. Unknown responses and failed probes must also prevent restart. `activePrompts` remains an independent compatibility signal.

These fields are an observation cache, not a restart lease: even a fresh, fully-graded, empty answer describes the moment it was sampled, and work can start immediately afterwards. The rule above lowers the risk of a wrong restart substantially but does not eliminate it — strict safety needs a prepare-restart fence that stops new work admission, confirms the drain, and only then shuts down.

> ⚠️ The deep probe is **informational**, not a real liveness verification or an atomic reclaim lease. Negotiated ACP children publish channel-wide active-work snapshots on a negotiated cadence, and the daemon grades their freshness into `activeWorkReporting` — but it never kills a channel over a missing report, because one session's silence is not evidence the process died. Transport liveness and stalled-Agent detection are separate mechanisms. `connectedClients` counts every long-lived stream surface (REST/agent/generation/artifact/hosted SSE plus ACP SSE/WebSocket) against the shared admission cap, not just REST SSE. Use repeated samples and graceful shutdown for idle reclamation; use authenticated `/daemon/status` for transport and per-workspace diagnostics. If any managed runtime getter throws, deep health fails closed with `503 {"status":"degraded","reason":"aggregation_failed"}` rather than returning partial totals, and the daemon log identifies the failing workspace runtime. During bootstrap, before the runtime registry is ready, it returns `503 {"status":"degraded","reason":"bootstrap"}` with `Retry-After: 1`. For listener liveness, use the default `/health` without `?deep`.

**Auth:** required on non-loopback binds and when loopback is hardened with `--require-auth`. On an ordinary loopback bind (`127.0.0.0/8`, `localhost`, `::1`, `[::1]`), `/health` is registered before the bearer middleware so k8s/Compose probes inside the pod don't need to carry the token. On non-loopback (`--hostname 0.0.0.0` etc.) or hardened loopback, the route is registered after the bearer middleware and returns 401 without a valid token — otherwise an unauthenticated caller could probe arbitrary addresses to confirm a `qwen serve` exists, a low-severity info leak that combines poorly with port scanning. CORS deny + Host allowlist still apply on the ordinary-loopback exemption.

### `GET /daemon/update`, `POST /daemon/update/prepare`, and `POST /daemon/update/restart`

These authenticated routes manage the daemon's Qwen Code installation,
independent of the selected workspace. They always use REST, including from SDK
clients with an ACP session transport. The `daemon_update` capability advertises
the protocol; availability is determined by the returned state.

GET checks for releases without downloading or activating them. Successful
checks are cached for 15 minutes and errors for one minute. Once a cached
`available`, `up-to-date`, `unavailable` or `error` status expires, routine polls
serve the previous cached status immediately while triggering one deduplicated
background refresh (stale-while-revalidate). A `ready`, `installing` or
`restarting` status is never revalidated against the registry and never starts a
background refresh; a `ready` status is still re-evaluated against the cached
operator setting, and is discarded together with its staged payload when that
setting now disables updates. The cold initial check and `?refresh=true` wait
for the check to complete.
Concurrent checks share one lookup. While `state` is `ready`, routine polls also
reuse the cached `general.enableAutoUpdate` setting for 15 minutes. Settings
written through the daemon invalidate that cache at once; a write made outside
the daemon (the TUI settings command, an ACP client, or a direct file edit) is
adopted only when the cache expires. Whenever `?refresh=true`, `prepare`, and
`restart` consult that setting they read its current value rather than the
cache; while `installing` or `restarting`, or with a fresh cached status they
cannot act on, they return that status without consulting it. The response
contains `state` (`available`, `up-to-date`, `installing`, `ready`,
`restarting`, `unavailable`, or `error`), `canInstall`, optional
`canAdoptRuntime` (true only when an explicit Managed runtime needs operator
consent before preparation and `canInstall` is false), optional
`currentVersion` and `latestVersion`, and optional `instructions` and
`message`. `currentVersion` identifies the running daemon, including after an
update is prepared. Unsupported installation methods can report `available` with
`canInstall: false` and manual instructions.

Automatic updates require a real CLI lifecycle with POSIX `process.execve`, a
standalone installation or a global npm/pnpm/yarn/bun installation running the
published launcher (a root-owned npm prefix is included, because staging never
writes to the global prefix), and operator settings that permit
`general.enableAutoUpdate`. Embedded servers, Windows, unsupported Node runtimes,
and development mode report `unavailable`. Only global/system settings apply;
workspace settings cannot enable installation. The connection must use the
primary listener and its daemon runtime token, or the explicitly trusted
loopback deployment without a token. Paired browsers and Local Control connections
report `unavailable`, because their credentials or listener would not survive
restart; their update mutations return `403 update_connection_unsupported`.

Both POST routes require the strict mutation gate's daemon operator authority.
The server chooses the release, destination, and launcher; clients cannot supply
a version or command.

- `POST /daemon/update/prepare` starts a background download and returns `202`
  with `state: "installing"`. It accepts an empty JSON body/`{}` or, only while
  the status reports `canAdoptRuntime: true`, exactly
  `{ "adoptRuntime": true }` to authorize adopting an explicit Managed runtime
  into the versioned cache; other fields or malformed JSON return `400`. It does
  not change the active installation. Poll GET until the state is `ready`;
  repeated preparations share the same operation and a prepared update returns
  `200`. With no automatic update available it returns
  `409 update_unavailable` (including an unneeded or unauthorized adoption flag).
- `POST /daemon/update/restart` accepts no parameters, requires a prepared update,
  otherwise it returns
  `409 update_not_ready`. It responds with `202` and `state: "restarting"` before
  activating the update, gracefully closing the daemon, and replacing the process
  with the updated launcher. Repeated clicks share one restart. After responding,
  the daemon re-resolves the current release once: if it is newer than the
  prepared one and one-click covers it, the newer release is staged and the
  prepared payload is discarded, so a long-lived daemon lands on the current
  latest rather than on whatever was latest when it first prepared. The newer
  payload is committed to before the superseded one is discarded, and that
  discard is best-effort: a failed discard leaks disk but never orphans the
  newer payload or falls back to one that may be half removed. `latestVersion`
  then reports the newer target while `state` stays `restarting`. A failed
  re-resolve or staging applies the prepared release instead; the click is never
  stranded on the running version by a registry failure. The replacement
  preserves PID, working directory, CLI options, bound port, and effective daemon
  token, clears old version pins, and does not reopen a browser. The client polls
  GET until `currentVersion` changes, then reloads the document at the URL
  captured when the update was requested. Because staging runs after the `202`
  and can take minutes, the client measures its restart deadline from continuous
  unreachability, not from the click: a daemon that keeps answering is still
  working. A generous absolute cap (60 minutes) backstops a daemon
  that stays reachable but never leaves `restarting`. It sits above the whole
  staging chain, not above a single timeout constant: a standalone archive
  download tries OSS and then GitHub sequentially with a five-minute budget
  _each_, the checksum and signature fetches add up to two more minutes, and a
  composite Managed runtime stage can wait up to ten minutes for its cache lock
  plus another two five-minute mirror budgets (the managed npm child can try
  install twice with a ten-minute budget each), so one restart can spend about
  forty minutes preparing before activation plus orderly shutdown. Every
  give-up path keeps a
  retryable entry on screen, because a wedged daemon keeps reporting
  `restarting`, which the control does not otherwise display. Once the restart is
  acknowledged, `restarting` is sticky until the
  process is replaced, so a reachable daemon that reports any other state with an
  unchanged `currentVersion` means the replacement did not land on the new build;
  the client stops waiting, publishes that settled state, and reports a failure
  rather than waiting forever for a version change. That check applies only to a
  poll _initiated_ after the acknowledgement: the status and restart requests are
  independent, so a poll started earlier can deliver a pre-restart snapshot
  afterwards, and reading that as a settled daemon would report a false failure
  and suppress the reload a successful update still owes the user.
  Standalone launcher validation runs before closing
  services; a failed check leaves the daemon running. Failures after shutdown
  begins or during process replacement are not guaranteed to recover.

Web Shell automatically checks and prepares available supported updates in the
background, and displays its version-adjacent update button when a prepared
update is ready or when an available update carries manual instructions. In the
manual-instructions state the button opens a popover with the instructions from
the check and never prepares or restarts. Preparation and readiness survive workspace runtime
reloads. A prepared update pins its target: polling GET, including
`?refresh=true`, keeps reporting the prepared `latestVersion` and never
re-downloads, so a daemon that stays alive across several releases does not
churn downloads in the background. Only the restart re-resolves the target.
Ordinary daemon shutdown discards the prepared download. Activation
failures keep the daemon running and report `error`; the next check after the
one-minute error cache can prepare a new download for retry. Disabling automatic
updates removes readiness and cleans the download before a restart can begin.
Once a restart is in flight it is undisturbed: while the state is `restarting`
the status, prepare and restart routes all return without consulting the
operator setting, and shutdown cleanup is a no-op, so a restage that takes
minutes cannot have its payload pulled out from under it.
Clicking the button in the ready state explicitly restarts the entire daemon
and interrupts its active sessions.

### `GET /daemon/inbox`

Process-global, primary listener only, regular daemon (not hosted harness). Uses the daemon authentication policy and primary runtime credential (`401` for missing/invalid authentication when required, `403 inbox_connection_unsupported` for unsupported connections). No parameters. Raw REST only, no capability tag.

`200 { events: InboxEvent[] }` returns at most 1000 current events, newest observation first, with `Cache-Control: no-store`. Each event has opaque string `id` and `version`, string `kind` and bounded redacted `summary`, Unix millisecond `occurredAt`, and, for session events, `workspaceId` and `sessionId`. Kinds: `permission_requested`, `question_asked`, `turn_errored`, `sub_session_failed`, `turn_completed`, `sub_session_completed`, `pr_attention`, `pr_ready_to_merge`, `pr_merged_cleanup`, `daemon_issue`, `pr_push`, `pr_closed`, `pr_reopened`. GitHub PR task events carry `workspaceId` but no `sessionId`, plus `payload` (`deliveryId`, canonical `repository` as `host/owner/repo`, `prNumber`, `headSha`, `workspaceId`, `action`) and stable `taskKey` (`repository#prNumber:action`). They are not Inbox Agent triage candidates.

The list and Inbox Agent analysis may also return `eventNumber`, a positive safe integer for one `(id, version)` pair. The daemon publishes it after saving the snapshot. A retry can add the number to an unchanged event without resetting the conversation. Replacements receive new numbers. Use the number for display and lookup only.

Only active trusted public workspaces are visible. This sampled snapshot can miss short turns and retain last-known signals for unloaded sessions or unavailable sources. PR observations follow existing refreshes. At capacity a new identity is omitted until a slot opens or the oldest event reaches 24 hours. Storage is best effort; absence is not proof of resolution. Revalidate before acting.

### `GET /daemon/logs`

Process-global read-only tail of the active daemon log file, independent of the
selected workspace. Restricted to the primary listener and its daemon runtime
token (or the explicitly trusted loopback deployment without a token). When a
runtime token is configured, a request with a missing or wrong bearer
credential is rejected earlier by the global auth middleware with `401`; other
listeners, or requests that reach the route without the primary runtime
credential, return `403 logs_connection_unsupported`. Responses set
`Cache-Control: no-store`.

Query parameters: `tailLines` (integer 1–500, default 200), `level`
(`INFO`/`WARN`/`ERROR`, case-insensitive), and `search` (literal,
case-insensitive substring up to 200 characters without control characters).
Invalid values return `400` with `invalid_tail_lines`, `invalid_log_level`, or
`invalid_log_search`.

The server reads at most the trailing `512 KiB` of the file. When the file is
larger, the window fails closed: the partial leading line is discarded and
parsing starts only at the first complete timestamped record header, so a window
cut inside a multi-line record (for example a PEM private-key block) never
serves partial body lines; a single overlong line with no newline yields no
entries.

Credential redaction runs before search filtering (Bearer/Basic/Token/Digest
and unknown-scheme Authorization values, generic URI userinfo, sensitive
key/value pairs, standalone token prefixes, PEM private-key blocks, and
Cookie/Set-Cookie headers), so callers cannot probe secret values through
`search`.

`200` responses return `{ available, mode, health, logPath?, truncated,
totalMatched, returnedCount, fileSizeBytes, generatedAt, entries }` where each
entry is `{ timestamp, level, message, raw }`. Continuation lines are appended to
the preceding record's `message` and `raw`; `level` is `UNKNOWN` only for
leading lines that precede the first timestamped record. Unavailable states return `200` with `available: false` and
`reason: 'stderr_only' | 'log_unavailable'`. An unsafe log path (symlink,
directory, or non-regular target) returns `403 log_path_rejected` without
reading target bytes. The TypeScript SDK exposes `DaemonClient.getDaemonLogs`.

### `GET /daemon/inbox/events/:eventNumber`

Use `GET /daemon/inbox/events/123` or `DaemonClient.getInboxEvent(123)` to look up E123. The response is `200 { event: InboxEvent }` with the requested number and `Cache-Control: no-store`. This read-only route uses the list's primary credential and current workspace visibility rules. The daemon shares one sequence across workspaces and retains the last 1000 events removed from the active list. Numbers survive restarts with the same runtime directory, primary working directory, port and intact snapshot.

Supply decimal digits without leading zeros. Invalid numbers return `400 invalid_event_number`. Hidden, evicted and unknown events all return `404 inbox_event_not_found`.

### `GET /daemon/cleanup` and `POST /daemon/cleanup`

Authenticated operator control of the daemon's background disk reclaim,
independent of the selected workspace. Like `/daemon/update` these are
process-global routes: they sweep global `~/.qwen` storage and every registered
workspace, and they are restricted to the primary listener and its daemon
runtime token (or the explicitly trusted loopback deployment without a token).
Any other listener or credential returns `403 cleanup_connection_unsupported`.
POST additionally passes the strict mutation gate's daemon operator authority.

The controller owns exactly three categories, in this order: `tool-results`
(aged direct file children of each runtime base's `tool-results/` directories),
`updates` (old managed npm version directories, keeping the newest
`serve.cleanup.keepUpdateVersions` plus the active and lease-protected ones),
and `agent-worktrees` (stale ephemeral `agent-<7hex>` worktrees under each
workspace repository's configured worktree root). Session-scoped sweeping and
LRU eviction belong to the housekeeping engine driven by
`general.cleanupPeriodDays`, not to this surface.

`GET` returns `{ categories, cleanupStatus }` with `Cache-Control: no-store`.
`categories` is the fixed ordered list above; `cleanupStatus` is the same
projection as `runtime.cleanup` on `/daemon/status`: `enabled`, `running`,
`intervalMs`, and `lastRun` (`null` until a pass that did work finishes, then
`reason`, `startedAt`, `finishedAt`, `durationMs`, `totalRemoved`,
`totalReclaimedBytes`, `totalErrors`).

`POST` runs one pass and returns `{ cleanup, cleanupStatus }`. The body is
optional JSON: `{ "dryRun": true }` previews without deleting, and
`{ "categories": ["updates"] }` limits the pass to a subset. An absent body is a
real, all-category run. Unknown keys, a non-boolean `dryRun`, an empty or unknown
category list, and an array payload return `400 invalid_cleanup_request`. Scalar
JSON (`123`, `null`, `true`, a bare string) is refused earlier by the daemon's
strict body parser with a plain `400`, before the route's own validation runs. A
body that is present but not parsed as JSON — a form-encoded or chunked
non-JSON request — returns `415 unsupported_cleanup_media_type` rather than
being read as "no parameters", so `curl -d '{"dryRun":true}'` can never become a
forced destructive sweep. A second mutating pass while one is in flight returns
`409 cleanup_in_progress`; dry-run previews are still allowed during a run. An
unexpected failure returns `500 daemon_cleanup_failed`.

Each `cleanup` report carries `dryRun`, `reason`, `startedAt`, `finishedAt`,
`durationMs`, per-category rows (`category`, `removed`, `reclaimedBytes`,
`errors`, and optional `skipped` / `skipReason`), and the totals. A category
that could not enumerate or delete everything reports `skipped: true` with a
reason such as `enumeration_incomplete` or `managed_updates_unreadable`; a
scheduled pass that is still inside its throttle window reports
`throttled_fresh`. Manual POST passes force a run and ignore that window.

Scheduling is driven by `serve.cleanup.*` (`enabled`, `intervalHours`,
`keepUpdateVersions`, `staleAgentWorktreeDays`). The resolver re-reads settings
on every pass, so edits apply without a restart; only user/system scope applies,
and workspace settings are stripped and warned about like other restricted
`serve.*` keys. `intervalHours` must be an integer in 1–596 (the largest whole
hour whose millisecond delay stays below Node's `setTimeout` ceiling); invalid
values fall back to the defaults rather than being clamped. A scheduled pass
stamps a per-primary-workspace throttle marker only when every requested
category completed with zero errors, so a failed or partially enumerated pass
retries on the next tick instead of being sealed for a full interval. Disk
pressure reported by the shared disk-space monitor can force an extra pass after
a startup delay, subject to its own cooldown.

The CLI equivalent is `qwen daemon cleanup [--dry-run] [--category <list>]
[--port <port>] [--json]`. It discovers the sole local daemon (or the one named
by `--port`), verifies the listener identity, and sends the same POST with the
sidecar runtime token. It exits `1` when the report carries errors or when every
requested category was skipped, and prints `Daemon cleanup incomplete (every
category was skipped)` in that case rather than claiming a completed reclaim.

### `GET /daemon/storage/inventory`

Read-only, bounded inventory of daemon-managed storage and reclaimable space
under global `~/.qwen` and every registered workspace. Ownership is
process-global; like `/daemon/cleanup`, it carries no capability tag and is
restricted to the primary listener and its daemon runtime credential (any other
listener or credential returns `403 storage_inventory_connection_unsupported`).
Not registered under the `hosted-harness` profile.

Query parameters:

- `topN` (optional integer `1`–`100`, default `10`): maximum entries returned per
  ranked list (`worktrees`, `largeTranscripts`, `backups`).
- `maxDurationMs` (optional integer `1`–`60000`, default `3000`): time budget
  for the walk; when the time, entry, or depth budget is hit (or the client
  disconnects), the scan stops early and sets `truncated: true`.

Unknown query keys or out-of-range values return
`400 invalid_storage_inventory_query`. An unexpected failure returns
`500 daemon_storage_inventory_failed`. Responses set `Cache-Control: no-store`
and return `{ generatedAt, truncated, qwenHome, topLevelDirs, worktrees,
largeTranscripts, backups, reclaimableSummary }`. Each `worktrees[]` entry
separates total bytes from `reclaimableBytes` (`node_modules` and `dist`) and
marks `inUse` (`registered-workspace` / `active-session`).

### `POST /workspaces/:workspaceId/session-supervisor/triage` and `POST /workspaces/:workspaceId/session-supervisor/follow-up`

Both require strict mutation authorization and the primary daemon credential on the primary listener (or open primary mode). They operate only on the selected trusted runtime, never on a fallback. Responses are `no-store`.

Triage accepts `{ modelServiceId: string, registryRouteKey: string, sessionIds: string[], roundId?: string }` (1–24 distinct IDs). Pin the registered endpoint with the `registryRouteKey` shown by the selected workspace's providers response; a changed endpoint requires a new selection. Only on explicit request, complete idle evidence can be sent to the selected compatible model without tools or Inbox history. Returns `{ items: { workspaceId: string, sessionId: string, version: string, category: 'decision' | 'followup' | 'waiting' | 'running' | 'completed' | 'unknown', reason: string, diagnostic?: 'insufficient' | 'uncertain' | 'rateLimited' | 'timeout' | 'unavailable' | 'invalid', excerpted?: true, canFollowUp?: true, followUpIntent?: 'clarify_blocker' | 'check_delivery' }[], roundId?: string }`. Reasons are display data only. Omit `roundId` for a single request; for multi-batch rounds pass `roundId: 'new'` and echo the returned UUID on later batches (15-minute expiry, up to 100 distinct IDs, only retryable failures reopen). Invalid input: 400; unavailable selection: 403; changed evidence or round: 409; overlapping analysis: 429; analysis failure: 502; timeout: 504.

Follow-up accepts `{ sessionId: string, version: string, prompt: string, confirmed: true }` only after explicit human confirmation of the target and user-entered text (1–4000 trimmed UTF-16 units). Require `canFollowUp` and the latest single-use version. A new analysis or daemon restart invalidates it. The target must still be uniquely live, idle, unwatched and unchanged. `{ status: 'sent' }` means ordinary prompt admission, not completion or read-only execution. Existing session permissions apply. Stale, duplicate or ineligible attempts return 409 `stale`; unavailable admission returns 503 `unavailable`. Do not automatically retry.

### `GET /daemon/inbox/agent` and `POST /daemon/inbox/agent`

Process-global, primary daemon operator only. Both methods require the runtime credential (or trusted primary loopback in open mode). Responses are `no-store`. GET returns `{ models: { id: string, label: string }[], messages: { role: 'user' | 'assistant', text: string }[] }` without contacting a model. Dialogue is volatile and shared by clients of this operator, not workspace session history.

POST only on explicit user request. Send JSON `{ modelServiceId: string, question?: string }` (configured ID up to 256 UTF-16 units, question up to 2000). The daemon supplies current authorized events; clients cannot supply events, history or actions. Analysis sends event summaries and follow-up context to the selected model without tools. Changing model or losing evidence invalidates context. Success returns `{ answer: string, groups: { title: string, reason: string, disposition: 'human' | 'watch' | 'info', eventIds: string[] }[], events: InboxEvent[], reset: boolean }`. `reset` is true when the answer started a fresh dialogue (first turn, model switch, expiry or evidence change), so clients replace their local turns instead of appending. Each event has string `id`, `version`, `kind`, `summary`, optional string `workspaceId`, `sessionId`, and numeric `occurredAt` (Unix milliseconds). Treat groups as advice, not commands.

Only explicitly configured OpenAI-compatible chat models with a dedicated environment credential and HTTPS or loopback HTTP endpoint are listed. Model candidates are chunked into bounded batches of at most 24 events (up to 10 batches / 240 candidates, executing up to 3 isolated model calls concurrently under the shared 60-second deadline). Overflow above 240 remains manual. A failed provider or malformed reply can return 200 with conservative local groups and an incomplete answer, not saved in the six-turn, 30-minute context; a failed or timed-out follow-up keeps the last validated dialogue. Invalid input or model returns 400, stale evidence 409, concurrent analysis 429, analysis failure 502, unavailable state 503 and deadline expiry (60 seconds) 504. Retry manually with a fresh snapshot; the ordinary inbox remains available independently.

### `GET /daemon/status`

Read-only operator diagnostics. Unlike `/health`, this is a normal daemon API:
it is registered after bearer auth and rate limiting, including on loopback
binds. Query parameters:

- `detail=health` returns the compact health envelope with the full issue
  rollup and skips metrics collection (no `runtime.metrics`). On the ready
  runtime it includes `runtime.activity`, `runtime.memory.pressure`,
  `runtime.loadAdmission`, and `runtime.diskSpace` where available, and filters
  `runtime.diskSpace.mounts` to non-`ok` alerting mounts; on the bootstrap app
  it carries `runtime.loading`, optional `error`, `activity`, and optional
  `diskSpace` without `memory.pressure` or `loadAdmission`.
- `detail=summary` (default) reads only in-memory daemon state.
- `detail=full` also includes live session diagnostics, ACP connection
  diagnostics, auth device-flow counts, and workspace status sections.
- `workspace=<id|path>` (only with `detail=full`; other detail levels return
  `400` with `{ "code": "workspace_requires_full_detail" }`, and empty or
  repeated non-string selectors return `400` with
  `{ "code": "invalid_workspace" }`) selects an active, trusted registered
  workspace and builds the eight `full.workspace` sections from that runtime.
  A successful response carries `full.workspaceTarget`; unknown, removed, and
  internal workspaces return `404 workspace_not_found`, untrusted workspaces
  return `403 untrusted_workspace`, non-active entries return
  `409 workspace_not_active`, and the bootstrap app returns
  `503 workspace_runtime_unavailable` with `Retry-After`. Omitting `workspace`
  keeps the primary-workspace behavior.
- any other `detail` returns `400 { "code": "invalid_detail" }`.
- `metrics=0` or `metrics=false` omits `runtime.metrics` entirely (both the
  sampled `series` ring and the `slowRoutes` aggregate) and skips collecting
  them, so a frequent background health poll does not pay for the time series.
  Everything else in the envelope — `status`, `issues`, `runtime.loadAdmission`,
  `runtime.diskSpace` and the cheap counters — is unchanged.
- `metrics=1`, `metrics=true`, or omitting `metrics` keeps `runtime.metrics`.
- `metricsSince=<timestampMs>` (ready runtime only; strict non-negative safe
  integer matching `/^\d+$/`; invalid values return `400` with
  `{ "code": "invalid_metrics_since" }`) filters `runtime.metrics.series` to
  buckets with `t > metricsSince` while keeping `runtime.metrics` present
  (with `series: []` when no newer bucket has closed) whenever metrics
  collection is active. The bootstrap app accepts a valid `metricsSince` but
  has no metrics ring, so it ignores the value and returns no
  `runtime.metrics`.
- any other `metrics` value returns `400 { "code": "invalid_metrics" }`.

`metrics` composes with `detail`: `?detail=full&metrics=0` still returns the
`full` section without `runtime.metrics`. Clients must treat `runtime.metrics`
as optional. Daemons predating this parameter ignore it and return the usual
payload, which remains structurally compatible.

`summary` intentionally does not query workspace status methods, start an ACP
child, or spawn a session. `full` queries each workspace section independently;
a timeout or exception marks only that section as `unavailable` and adds a
`workspace_status_unavailable` issue.

Response shape:

```json
{
  "v": 1,
  "detail": "summary",
  "generatedAt": "2026-06-16T00:00:00.000Z",
  "status": "ok",
  "issues": [],
  "daemon": {
    "pid": 12345,
    "uptimeMs": 3600000,
    "mode": "http-bridge",
    "workspaceCwd": "/repo",
    "qwenCodeVersion": "0.18.1",
    "daemonId": "serve-..."
  },
  "security": {
    "tokenConfigured": true,
    "requireAuth": false,
    "loopbackBind": true,
    "allowOriginConfigured": false,
    "allowOriginMode": "none",
    "sessionShellCommandEnabled": false
  },
  "limits": {
    "maxRegisteredWorkspaces": 256,
    "maxChannelControlWorkspaces": 25,
    "maxSessions": 128,
    "maxTotalSessions": 800,
    "maxPendingPromptsPerSession": 5,
    "listenerMaxConnections": 256,
    "maxSseConnections": 204,
    "maxSseConnectionsPerListener": {
      "primary": 204,
      "local-control": 51,
      "remote-access": 51
    },
    "eventRingSize": 8000,
    "eventRingMaxBytes": 8388608,
    "compactedReplayMaxBytes": 4194304,
    "promptDeadlineMs": null,
    "writerIdleTimeoutMs": 60000,
    "channelIdleTimeoutMs": 0,
    "sessionIdleTimeoutMs": 1800000,
    "acpConnectionCap": 64
  },
  "runtime": {
    "sessions": { "active": 0 },
    "permissions": { "pending": 0, "policy": "first-responder" },
    "channel": { "live": false },
    "channelWorker": {
      "enabled": false,
      "state": "disabled",
      "channels": []
    },
    "transport": {
      "restSseActive": 0,
      "streamOccupancy": {
        "total": 0,
        "bySurface": {
          "restEvents": 0,
          "agentEvents": 0,
          "generation": 0,
          "artifactLibrary": 0,
          "hostedEvents": 0,
          "acpSse": 0,
          "acpWs": 0,
          "daemonLink": 0
        },
        "byListener": {
          "primary": 0,
          "local-control": 0,
          "remote-access": 0
        }
      },
      "acp": {
        "enabled": true,
        "connections": 0,
        "connectionStreams": 0,
        "sessionStreams": 0,
        "sseStreams": 0,
        "wsStreams": 0,
        "pendingClientRequests": 0
      }
    },
    "perf": {
      "eventLoop": { "meanMs": 0, "p50Ms": 0, "p99Ms": 0, "maxMs": 0 },
      "promptQueueWait": {
        "count": 0,
        "meanMs": 0,
        "maxMs": 0,
        "lastMs": null
      },
      "pipe": {
        "inbound": { "count": 0, "totalBytes": 0, "maxBytes": 0 },
        "outbound": { "count": 0, "totalBytes": 0, "maxBytes": 0 }
      }
    },
    "activity": {
      "activePrompts": 0,
      "pendingPrompts": 0,
      "queuedPrompts": 0,
      "runningBackgroundTaskSessions": 0,
      "backgroundOnlySessions": 0,
      "hasInspectableBackgroundSessions": false,
      "lastActivityAt": null,
      "idleSinceMs": null
    }
  }
}
```

Multi-workspace responses also include top-level `workspaces[]` rows with
`{ id, cwd, displayName?, primary, trusted }`. The optional display name is
omitted when unset and remains presentation-only; status consumers must keep
using `id` or `cwd` to correlate runtimes.

Full session status includes `eventRingCount`, `eventRingBytes`, optional `eventRingEarliestEventId`, `eventRingEvictedEvents`, `eventRingEvictedBytes`, and `availableCommandsSnapshotBytes`. Current ring bytes conservatively include the latest full command snapshot; eviction counters accumulate over the bus lifetime. These fields are additive and older daemons may omit them.

`runtime.perf` is optional. When present, it reports daemon-process event loop
lag, prompt FIFO queue wait samples, and daemon-child pipe byte counters only;
ACP child event loop lag is not included in `/daemon/status`.

`status` is `error` if any issue has error severity, `warning` if any issue has
warning severity, otherwise `ok`. Issue codes are stable and include
`session_capacity_high`, `connection_capacity_high`, `pending_permissions`,
`acp_channel_down`, `acp_channel_quarantined`, `preflight_error`,
`mcp_budget_warning`, `mcp_budget_exhausted`, `rate_limit_hits`,
`oauth_unauthorized_attempt`, `oauth_probe_spike`, `oauth_provider_error`,
`oauth_session_evicted`, `channel_worker_exited`,
`channel_worker_partial_connect`, `channel_restore_failed`, and
`workspace_status_unavailable`. The four `oauth_*` warning codes are emitted
only when remote OAuth is enabled, and direct operators to the daemon log for
full details. With OAuth enabled, live summary and full reports include
`security.canAcknowledgeOAuthAlerts`. Only the primary listener sets it to
`true`. An authenticated `POST /auth/oauth/alerts/ack` on that listener accepts
`{ "code": "oauth_provider_error" }` to acknowledge one category or an omitted
body or `{}` to acknowledge all. Unknown fields and codes return 400. Nonempty
requests skipped by the JSON parser return 415. During
the short window after the listener is ready but before the full runtime is
mounted, `/daemon/status` may report `daemon_runtime_starting`; if the async
runtime mount fails, it reports `daemon_runtime_failed` while non-status
runtime routes return `503`.

`runtime.activity.runningBackgroundTaskSessions` counts sessions reporting at least one running background task. `backgroundOnlySessions` counts the subset with no active prompt. These are session counts from the same in-memory snapshots as the status report, not counts of individual tasks. `hasInspectableBackgroundSessions` is true if at least one such session is eligible for `full.sessions`; internal runtimes count toward the totals but do not expose rows. Older daemons may omit these fields.

`runtime.activity` also reports daemon-wide prompt activity. `activePrompts` counts sessions with an in-flight prompt. `pendingPrompts` counts all accepted prompts that have not settled yet, including the running prompt and FIFO-waiting prompts. `queuedPrompts` counts FIFO-waiting prompts that have been accepted but not dispatched. `lastActivityAt` is the ISO 8601 timestamp of the last prompt start/end or session spawn; `null` when the daemon has never processed any activity since boot. `idleSinceMs` is computed from `lastActivityAt` at response generation time.

`limits.memory` is additive and reports the daemon's resolved memory figures: a required `enforced: false`, a `childHeap` object (`mode`: `off`, `observe`, or `admit`; `admissionEnforced`, true only for managed `admit`; `maxConcurrentChildren` and `perChildCeilingMb`, both `null` under `mode: 'off'`, which models nothing — and `perChildCeilingMb` additionally `null` wherever no partition can be modeled within `modeled.minChildHeapMb` — either the pool cannot cover one child at that floor, or the ceiling would land under it once capped at `modeled.legacyChildCeilingMb`, which is `floor(available / 2)` and so drops under the floor on a host below 1024 MB. It is never 0, and `maxConcurrentChildren` is `0` in those cases, since a host that models no partition is a computed answer rather than an absent model; and `refusals`, the spawns that would have exceeded the modeled limit), `configuredBudgetMb`, `effectiveBudgetMb` (the configured value capped at resolved cgroup/host memory), `budgetSource` (`flag` / `derived`), `availableMemoryMb`, `availableMemorySource` (`constrained` / `host`), `insufficientMemory`, and a `modeled` object holding `rootReserveMb`, `childPoolMb`, `minChildHeapMb`, `maxChildHeapMb`, and `legacyChildCeilingMb` (a conservative model of the ceiling an ACP child receives today, which can sit below the real figure). `runtime.memory` additionally reports `registeredWorkspaces` (the registration count — non-removed workspace entries, including draining, transitioning, or blocked ones; not a live-child count), `activeAcpChildren` (daemon-managed ACP children with a live, non-dying channel — includes transitioning or blocked entries, but excludes a workspace whose kill has started even if the child has not exited; not channel workers, MCP descendants, or unattached spawn reservations), `childRssCoverage` (`active_children` — every ACP child with a live channel, which is the set `activeAcpChildren` counts; older daemons send `primary_only`), a `children` object described below, and a `modeled` object holding `recommendedShareAtRegisteredMb` (`null` when no workspace is registered) and `recommendedShareAtActiveMb` (`null` when no child is active). Each share is capped at the legacy child ceiling, and floored at the minimum child heap only when the ceiling allows — on a small host the ceiling sits below the floor, so share × count can exceed the child pool. Read a share as advisory, not a partition of the pool. Child heap sizing remains advisory: no child spawn argument derives from these values. Opt-in `admit` enforces the modeled concurrent child count, while the default `observe` only records would-be refusals. `runtime.memory.committedAcpChildren` counts managed ACP reservations and attached children, including terminating children until registry release; it is `null` when the managed registry is unavailable. `childHeap` models a fixed partition of `modeled.childPoolMb` — every child would receive the same `perChildCeilingMb`, so the modeled total stays inside the pool rather than accumulating as a per-spawn share would. Read `refusals` as admission pressure only: a count of 0 does **not** mean the partition is safe to apply, because children run on the much larger host-derived ceiling, so a workload needing more old space than `perChildCeilingMb` is healthy here and would only fail once the partition were applied. Two further reasons a nonzero count need not mean capacity pressure: the admission decision counts a terminating child until it exits, so on a daemon already at `maxConcurrentChildren` every channel replacement books a refusal during the overlap window; and on a host too small to model a partition `maxConcurrentChildren` is `0`, so `refusals` equals the total ACP spawn count, with `insufficientMemory` as the field that explains it. In `admit`, a zero-slot model fails startup. A fully managed daemon facing capacity exhaustion may reclaim one least-recently-used empty ACP with no live sessions or pending work, wait for tracked release, then retry admission once before spawning. Loaded sessions remain protected; workspace registration and saved history are retained. The `refusals` counter counts rejected admission attempts, including an initial rejection followed by successful reclamation, not final user-visible failures. Exhausted capacity returns REST HTTP 503 with `code: "acp_child_capacity_exhausted"`, `maxConcurrentChildren`, and `committedAcpChildren` (excluding the rejected reservation), without `Retry-After`. ACP JSON-RPC uses `-32603` with `data.errorKind` carrying that code, `data.httpStatus: 503`, and the same counters. A verified pre-dispatch standalone creation rollback retains `standalone_creation_rolled_back`, its session ID and retryability, and nests the capacity code and counters under `capacity`; uncertain creation outcomes retain their existing recovery semantics. Clients should stop automatic capacity retries and preserve the draft or selected session for manual retry. On the normal `runQwenServe` path the budget is resolved before the bootstrap app is created, so `limits.memory` is already populated during the bootstrap window. It is `null` only on paths that resolve no budget (such as direct-embed bypassing `runQwenServeImpl`). The SDK type allows `null`, so correct clients cope.

`runtime.memory.children` is additive within that block and reports aggregate RSS across the children `childRssCoverage` names: `rssBytes` (their summed self-reported RSS), `sampled` (how many produced a reading), and `oldestReadingAgeMs` (the age of the oldest reading in the sum, so a caller can tell how far apart its parts were taken). The denominator for `sampled` is the sibling `activeAcpChildren`, not repeated inside the block; when `sampled` is lower, `rssBytes` is a floor rather than a total. Sampling is gated on an active SSE/WS watcher, so a status request against a daemon nobody is streaming from reports `sampled: 0` even with live children — `activeAcpChildren` beside it makes that gap visible, and `rssBytes: 0` with `sampled: 0` never means a measured zero. `oldestReadingAgeMs` is `null` when nothing was sampled and also when every contributor is a bridge predating the field, so it never means "fresh". Read the sum as an over-count and an under-count at once: summing per-process RSS double-counts pages the children share, while each child reports only its own process, so its MCP descendants and every channel worker are missing. It is not the daemon tree's memory. The field is optional in the SDK mirror because daemons reporting `primary_only` never send it.

`runtime.memory.children.heap` is additive within that block and reports each ACP child's lifetime V8 old-generation high-water marks, aggregated as a **maximum, not a sum**: `peakOldGenerationBytes`, `peakLiveSetBytes`, `peakTotalHeapBytes`, `majorGcCount`, `majorGcMs`, `unclassifiedSpaceNames`, and `reported`. A heap ceiling applies per child and the peaks were reached at different times, so a total would answer no question; each field is an independent maximum across the reporting children, not a portrait of one child, and a per-child ceiling is judged against each axis on its own. `reported` counts how many of `sampled` contributed, and is lower when some children predate the fields. Every byte figure covers the **old generation** — what `--max-old-space-size` actually bounds — and not `old_space` alone, because a child can exhaust its ceiling with `old_space` at a few megabytes while `large_object_space` holds everything. `peakOldGenerationBytes` is committed bytes and rises with the ceiling the child was given, so read it as an upper bound on what the workload needs rather than as its requirement; `peakLiveSetBytes` is what survives a major GC and does not move with the ceiling, which is what makes it the figure able to say a child cannot fit one; read it as an upper bound rather than an exact live set, because GC entries arrive asynchronously and anything allocated between the collection and the read is counted. `peakLiveSetBytes` is `0` until a major GC is observed, which is an absence rather than a measurement. `unclassifiedSpaceNames` is the union of heap spaces no reporting child could classify; V8 renames and adds spaces between versions, an unknown space is dropped from the sums, and dropping under-counts — so a non-empty array means the byte figures are incomplete and must not be read as a full measurement. The whole object is `null`, never a zeroed object, when no sampled child reported one; with no SSE/WS watcher attached nothing is sampled at all, so that is a routine state rather than an edge case. All of it is observational: nothing here sizes a child, refuses a spawn, or moves `limits.memory.enforced` off `false`.

`runtime.memory.pressure` is additive within that block and reports the daemon root's own memory pressure: `mode` (`off` / `observe`), `level` (`normal` / `soft` / `hard` / `critical`), `source` (`rss` / `heap` / `unknown`), `ratio`, and the six raw figures the ratios come from — `rssBytes`, `rssRatio`, `availableBytes`, `heapUsedBytes`, `heapRatio`, `heapLimitBytes`. `ratio` is the larger of `rssRatio` and `heapRatio`, and `source` names which one it was; ties are reported as `rss`. `availableBytes` is `limits.memory.availableMemoryMb` in bytes — deliberately the detected cgroup/host figure rather than `effectiveBudgetMb`, because what ends the process is the real limit, not an operator's policy number. `source: "unknown"` means neither denominator was measurable and must not be read as healthy; `level` is `normal` in that case only because there is nothing to classify. The figures cover the daemon **root process only**: they are this process's own `memoryUsage()`, so children growing does not move them. `runtime.memory.children` reports those separately, and neither figure is process-tree memory. Both modes report the whole block; `observe` additionally raises the path-free `daemon_memory_pressure` warning into the status rollup and, at `hard` or `critical` pressure, releases eligible detached-retention entries through the child's conditional-close guard (attached sessions and reported background work remain protected; there is no general heap reduction). `off` suppresses both the warning and this targeted reclamation, leaving the top-level `status` unchanged. The field is optional in the SDK mirror because daemons that shipped `runtime.memory` before it exists send the block without it.

`runtime.loadAdmission` is additive and reports the load-based fresh-session admission verdict: `enabled`, `overloaded`, `reason` (`cpu_load` / `event_loop_lag` / `observation_gap` / `null`), `loadRatio` (host load average divided by host core count), `eventLoopLagP99Ms` (window-scoped daemon event-loop p99), and `sampledAtMs` (0 until the first tick). The measured signals come from the last 2 s tick, while the sampling-blackout latch is evaluated both on overdue ticks and whenever the snapshot is read: the CPU signal enters after three consecutive samples at ratio >= 2 with p99 >= 250 ms and the lag signal at p99 >= 1000 ms, and releases only after every active signal stays below its own exit threshold for three consecutive samples (CPU: ratio < 1.0 or p99 < 100 ms; lag: p99 < 250 ms), so refusals continue while any active signal sits between its exit and enter thresholds. A sampling blackout (monotonic age of the last tick over three intervals) latches `reason: "observation_gap"` (which alone sets `overloaded: true` and outranks both signal reasons, even if both measured figures sit below their enter thresholds) and refuses until three timely healthy ticks land after the signals clear; cold start stays fail-open. `enabled: false` marks both the `--no-load-admission` opt-out and an injected bridge that never receives admission; `overloaded` is then always false. While `overloaded`, fresh child spawns on `POST /session`, `POST /standalone/sessions`, load/resume and branch return REST 503 with `code: "system_overloaded"`, the same measured fields and `Retry-After: 15` (ACP JSON-RPC: `-32603` with `data.errorKind: "system_overloaded"`, `data.httpStatus: 503`, `retryable: true`); live sessions, prompts, cancel, detach and status are never gated. Fresh `per_run` child dispatch through `/scheduled-tasks/:id/run` and its workspace-qualified equivalent uses that same `503` + `Retry-After: 15` + `code: "system_overloaded"` shape when the gate refuses allocation. Creating a scheduled task that needs a new bound child through `POST /scheduled-tasks`, or its workspace-qualified equivalent, uses the same 503 contract before writing the task; other initial spawn failures retain `scheduled_tasks_session_failed`. For `POST /session` with `branch` or `worktree`, the daemon checks overload before git preparation because those requests force a fresh `thread` child; the final bridge reservation and existing rollback still cover a later load transition. It retains the failed-attempt bookkeeping, including the `sessionDispatchFailed` marker and restoration of a consumed one-shot for inspection, before responding; ordinary dispatch failures keep `scheduled_task_session_dispatch_failed` instead. A live bound-session attach is not a fresh child spawn, so it remains available under load; a cold restore is still subject to admission. The status rollup gains a path-free `system_overloaded` warning while paused. The SDK mirror carries the block as an additive optional member.

`runtime.nativeScanner` is additive and reports whether the native `session-scan` helper is usable, so a silently degraded install is visible over HTTP: `available`, `disabled` (the `QWEN_DISABLE_RUST_SESSION_SCAN` opt-out), `sessionScanShipped`, `expectedPackage` (the `@qwen-code/native-<os>-<arch>` optional dependency that should carry the helper, omitted when this release ships none for the target), optionally `unavailableReason` (`"missing_package"` | `"env_override"` | `"retired"` — a path-free cause discriminator present only when `available: false` and `disabled: false`, with `"retired"` taking precedence over `"env_override"` when a configured override was retired at runtime, and omitted on unshipped targets without an override, except `"retired"` when an unshipped target's local helper was retired at runtime), and optionally `retired` (`true`) plus `retiredReason` (a path-free summary such as consecutive empty-stdout `SIGKILL` exits or a permanent spawn/exit error on core scanner paths) when the helper was retired at runtime for the remainder of the process lifetime. `available: false` together with `sessionScanShipped: true` and `disabled: false` marks a degraded install — or a runtime-retired helper when `retired: true` — whose catalog, transcript-prune, search, artifact and usage scans have fallen back to JavaScript; the daemon logs one startup warning for a startup-time degraded install and raises a path-free `native_scanner_unavailable` warning in the status rollup for the same condition, wording the message from `unavailableReason` so `"env_override"` names `QWEN_SESSION_SCAN_BIN` without blaming `expectedPackage` or leaking the path, `"retired"` names runtime retirement and `retiredReason`, and `"missing_package"` names `expectedPackage`. During the bootstrap window before the regular runtime application exists, `/daemon/status` uses the same path-free health projection and rollup predicate: `runtime.nativeScanner` is included for both summary and full, and a degraded shipped helper adds `native_scanner_unavailable` alongside `daemon_runtime_starting` (the overall status is already `warning` during startup). Healthy, explicitly disabled, and not-shipped targets add no scanner warning there either, and bootstrap responses likewise omit `expectedPath` and `resolvedPath`. `sessionScanShipped: false` means this release ships no prebuilt helper for the daemon's OS/arch, which since every native platform ships one (`x64-linux`, `arm64-linux`, `riscv64-linux`, `arm64-darwin`, `x64-darwin`, `x64-win32`) means the OS/arch is outside the native platform matrix, such as `freebsd`; it must not be read as a degraded install of a supported target. The rollup warning is scoped to that shipped-helper degradation: where no helper ships, JavaScript scanning is the normal path, so an unresolvable `QWEN_SESSION_SCAN_BIN` override on such a target is reported by the startup warning and by `unavailableReason: "env_override"` in `runtime.nativeScanner`, and leaves the rollup `ok`. The block is path-free by contract: the resolved binary path and any `QWEN_SESSION_SCAN_BIN` override stay in the daemon log and are never projected here. A resolved helper path is memoized per target for the process lifetime, so polling this route does not repeat the native-package resolution; an absent helper is deliberately not memoized, so an update that adopts the missing platform package into the running installation becomes visible on the next poll (and clears the `native_scanner_unavailable` warning). Availability is re-derived on every read and still reflects runtime helper failures. The SDK mirror carries the block as an additive optional member.

`limits.maxRegisteredWorkspaces` is additive and reports the resolved user registration cap (default 256, configurable from 1 through 256). `limits.maxChannelControlWorkspaces` reports the independent control/recovery owner cap of 25 on the standard daemon, even while channels are disabled. Custom controllers advertise that field only when they enforce it. These fields are present on both bootstrap and ready responses; older daemons may omit them. The channel controller rejects transitional owner unions over its cap with `409 channel_control_workspace_limit_reached` before constructing candidate workers; an initial boot-time union over the cap fails startup before the listener is published, so it has no HTTP surface. Registration capacity does not determine the SDK channel timeout.

`limits.maxTotalSessions` is additive. `null` means the effective daemon-wide fresh-session cap is disabled. When the resolved registration capacity (default 256, configurable through `QWEN_SERVE_MAX_WORKSPACES` or embedded `maxRegisteredWorkspaces`) exceeds 25 and `--max-total-sessions` is omitted, the standard daemon uses a fixed total of 800, even with one startup workspace. At registration capacities of 25 or less, several startup/restored workspaces with a finite `maxSessionsPerWorkspace` derive the effective total once as `maxSessionsPerWorkspace * workspaceCount` over that same startup-plus-restored count; one startup or restored workspace retains an unlimited default. Explicit total limits, including disabled values, take precedence. Later dynamic registration does not recompute the total. Direct `createServeApp` embeds must supply their own shared admission policy. When set, it limits fresh session creation across the daemon and reports total-limit failures with the existing `session_limit_exceeded` error shape plus `scope: "total"`.

`runtime.cleanup` is additive and reports the background disk-reclaim controller: `enabled` (the resolved `serve.cleanup.enabled`), `running` (a pass is in flight), `intervalMs` (the resolved scheduled interval), and `lastRun` — `null` until a pass that did work finishes, then `reason` (`scheduled`, `manual`, or `pressure`), `startedAt`, `finishedAt`, `durationMs`, `totalRemoved`, `totalReclaimedBytes`, and `totalErrors`. A pass whose every category was skipped leaves `lastRun` unchanged, so a stale `lastRun` never reads as a fresh reclaim. The block is present on ready responses when the controller is wired; the bootstrap projection and the hosted-harness profile omit it, so its absence is not "cleanup disabled" — read `enabled` when the block is present. The same projection is returned as `cleanupStatus` by [`GET /daemon/cleanup`](#get-daemoncleanup-and-post-daemoncleanup), which also documents the categories, scheduling, and throttle contract. The SDK mirror carries it as an additive optional member.

`runtime.hostResources` is additive and reports the asynchronous host resource-limit monitor (default 30s background sampling with a 1s `/proc` scan budget; user-inotify and process-tree scans alternate first position across ticks; gracefully degrades to `null` fields on non-Linux hosts): `fd` (open file descriptors vs. soft limit), `inotify` (daemon and same-UID inotify watches vs. `max_user_watches`), `processTree` (daemon process-tree count and RSS vs. total memory capacity, i.e. host `MemTotal` capped by cgroup v2 `memory.max` or cgroup v1 `memory/memory.limit_in_bytes`), and `acpControlRpc` (60s sliding-window timeout rate over ACP control-plane RPCs, minimum 5 samples). Crossing hysteresis thresholds emits `issues[]` entries with codes `daemon_fd_high`, `daemon_fd_critical`, `daemon_inotify_high`, `daemon_inotify_critical`, `daemon_process_tree_memory_high`, `daemon_process_tree_memory_critical`, and `daemon_acp_rpc_timeouts_high`. Both `detail=health` and full/summary responses include `runtime.hostResources` when the monitor is enabled. The SDK mirror carries it as `DaemonHostResourceLimitsSnapshot`.

`runtime.channel.live` reports the ACP bridge channel inside the daemon. When
one or more managed workspace runtimes (including draining, transitioning, and
blocked runtimes) have a quarantined ACP channel refusing fresh sessions,
`runtime.channel` also carries additive `quarantinedCount` and `quarantined[]`
entries (`channelId`, `reason`, ISO `startedAt` / `drainDeadlineAt`,
`exitUnverified`, optional `executionEngine`, and `workspaceCwd` or
`internal: true` for internal runtimes), and `issues[]` includes
`acp_channel_quarantined` (`warning` while draining, `error` when any channel
has `exitUnverified: true`). It is
not the channel-adapter worker. Daemon-managed channels use
`runtime.channelWorker`, whose `state` is one of `disabled`, `starting`,
`running`, `exited`, `failed`, or `stopped`. When a worker reaches `running`
and then exits, `/daemon/status` keeps the daemon online and reports warning
issue code `channel_worker_exited`.

Daemon-managed channel worker startup from an explicit `qwen serve --channel
...` remains fail-fast and takes precedence over persisted startup settings.
A flagless boot restores `serve.channels` from every trusted registered
workspace, each contributing the list in its own workspace-scope settings. The
restored names form one selection whose owners are resolved as usual, with the
workspace that listed a name breaking an otherwise ambiguous ownership tie.
That boot attribution lasts as long as the daemon runs: a `PUT
/workspace/channel` re-enabling such a name resolves it the way boot did, even
after the selection was stopped in between. A name a non-primary workspace
contributed is dropped, with a log identifying it, when it cannot be resolved,
so one workspace's stale entry does not strand the others; a name the primary
workspace listed still fails the restore as a whole, whether or not another
workspace lists it too.
`all` remains primary-only: it is ignored, and reported, anywhere else.

A trusted non-primary workspace registered after boot restores its own
`serve.channels` too, loading the channel runtime and reserving the
channel-service lease if nothing else has. That restore:

- happens **once per daemon run** — recorded as soon as the workspace asks for
  anything — so a later removal and re-registration, or a trust
  re-materialization, does not undo an operator who stopped one of those
  channels in between;
- does not happen under an explicit `--channel` selection, which no workspace
  registered later extends;
- does not happen after `DELETE /workspace/channel` stopped hosting, until a
  `PUT /workspace/channel` commits a selection again or the daemon restarts;
- does not happen while a boot restore declined for a channel-service lease
  conflict stands, even after the holder's record disappears, until a
  `PUT /workspace/channel` commits a selection again or the daemon restarts
  (the transient "already starting" race is not latched this way);
- leaves a committed `all` selection as it is;
- adds that workspace's names to the committed selection in one change, one
  late restore at a time. Unlike boot, which drops a name it cannot host and
  keeps the rest, a name that cannot be attributed leaves that workspace's
  whole list unrestored, with the error logged and reported as described
  below.

Registration does not wait on channel control at all. The restore is queued
on the channel-control lane and the response is written without waiting for
it, and so is the reconcile a registration or trust change triggers for
channels the daemon already hosts. A worker that never becomes ready therefore
delays only the channel work queued behind it, never another registration or a
trust reconcile. The flip side is that a `201` from `POST /workspaces` does not
mean that workspace's channels are up, or that an already-hosted channel it
owns has finished restarting; read `GET /workspace/channel` for that.

Without an explicit selection, a boot-time `serve.channels` restore, or a
registration like the one above, channel runtime loading stays lazy.

Stored startup names must be non-empty, have no leading or trailing whitespace,
and contain no unsafe control or invisible characters. Invalid entries are
skipped individually and logged by array index; startup does not trim them into
other instance names or rewrite settings. Worker arguments use
`--channel=<value>`, preserving a leading dash as part of the name.

An invalid startup field or a validation or lease error before workers start
skips the automatic restore, with a log identifying `serve.channels`, while
unrelated settings remain in effect. A failed worker startup allows the daemon
to continue after cleanup succeeds. A settings-driven restore settles in the
background, so runtime readiness is published before adapters connect and the
global runtime startup timeout does not bound it; each worker keeps its own
startup timeout. Unconfirmed worker stops follow the existing startup-failure
path, and the lease remains held while worker termination is unconfirmed. An
explicit `--channel` boot keeps the synchronous path and the global runtime
startup timeout. Channel management
reports persisted startup settings and actual runtime state.

Some `serve.channels` names the daemon did not bring up are reported rather
than only logged. Such a name never joins the committed selection, so no
worker snapshot carries it. Three cases are reported:

- a configured startup selection whose worker failed to start, on the boot
  path that keeps the daemon serving without its channels;
- a name the boot ownership resolver dropped while attributing it to a
  workspace, reported against every workspace that listed it;
- every name still unhosted after a late registration's restore failed.

They surface in two places:

- `/daemon/status` reports one `channel_restore_failed` warning per workspace,
  naming each channel with its error. This is the complete surface, and it is
  present on the bootstrap response as well, which is the only one that exists
  while boot records are being written. At most 64 channels are named per
  workspace, each name bounded to 128 characters, with `and <n> more` when the
  list is longer;
- that workspace's `GET /workspaces/:workspace/channels` lists the channel with
  `runtime: { state: "error", lastError }` instead of `stopped`, where
  `lastError` is the adapter's own startup error when the worker reported one
  for that channel, otherwise the attempt's error. This surface is built from
  the workspace's own channel settings scope, so it can only carry a name that
  scope defines — a name no registered workspace configures, or one whose
  config lives in another workspace, has no row here and is reported on
  `/daemon/status` alone.

Everything else that leaves a `serve.channels` name unhosted is diagnosed in
the daemon log only: a name lost because the whole list was unreadable or
invalid, a non-primary workspace's list discarded because the primary selected
`all`, a late restore skipped because the committed selection is `all`, and a
remote (SSH) workspace's list. Inspect daemon logs for those.

A report lasts until the channel is hosted — by this workspace or by a later
restore from another one — until its workspace is no longer registered, or
until an operator acts: `POST` start, stop or restart on the channel,
`PUT`/`DELETE /workspace/channels/:name`, or a `PUT`/`DELETE
/workspace/channel` that changes the selection. `PUT
/workspace/channels/:name/startup` does not clear it: it rewrites
`serve.channels` without saying anything about the attempt that failed. The
report is kept in memory: a restarted daemon restores again and reports what
that attempt did. The error text is credential-redacted and bounded the way
the daemon log renders it.

After a worker has reached ready, unexpected exits are restarted by the serve
supervisor within a bounded policy: up to 3 restart attempts in a 5 minute
window, with 1s, 5s, then 15s backoff. The worker sends IPC heartbeats every
15s; if no heartbeat is observed for 45s, the supervisor treats the worker as
stale, kills it, records `staleHeartbeatAt`, and uses the same restart path.

`runtime.channelWorker` may include additive operational fields:
`requestedChannels`, `pid`, `startedAt`, `exitCode`, `signal`, `error`,
`restartCount`, `lastExitAt`, `lastRestartAt`, `nextRestartAt`,
`lastHeartbeatAt`, `staleHeartbeatAt`, `startupFailures`, and
`startupFailuresTruncated`. Each startup failure has `channel`, `phase`
(currently `connect`), optional adapter-provided `code`, and a credential-
redacted `message`. At most 64 failures are retained for the current worker
generation; the truncation flag means more failures were observed. `code` is
diagnostic and is not a stable cross-adapter classification. `restartCount` is the lifetime
number of restart attempts made by this serve process; a running worker with
`restartCount > 0` is healthy unless another issue applies. A running worker
whose `requestedChannels` include names missing from `channels` reports
`channel_worker_partial_connect`.

On a multi-workspace daemon (`--workspace` repeated), `runtime` additionally
includes `channelWorkers[]` — one entry per owning workspace, each a
`channelWorker` snapshot annotated with `workspaceId`, `workspaceCwd`, and
`primary`. `channelWorker` stays populated as the primary workspace's snapshot
for compatibility. Single-workspace daemons omit `channelWorkers[]`.

### Daemon-managed channel control

The `channel_control` capability advertises the runtime selection resource.
The resource is daemon-wide even though its compatibility path uses the
singular `/workspace` prefix. Runtime selections are not persisted and do not
modify the daemon's boot-time `--channel` option.

`GET /workspace/channel` returns an immutable manager snapshot:

```json
{
  "enabled": true,
  "selection": { "mode": "names", "names": ["telegram", "feishu"] },
  "pendingSelection": { "mode": "names", "names": ["telegram"] },
  "transition": "reconciling",
  "workers": [
    {
      "workspaceId": "primary-id",
      "workspaceCwd": "/work/primary",
      "primary": true,
      "enabled": true,
      "state": "running",
      "channels": ["telegram"],
      "pid": 1234
    }
  ]
}
```

`selection` is `null` while disabled. `pendingSelection` is present only during
a mutation. `transition` is one of `idle`, `starting`, `reconciling`,
`stopping`, or `rolling_back`.

`PUT /workspace/channel` is strict-gated and accepts exactly one selection:

```json
{ "selection": { "mode": "all" } }
```

```json
{ "selection": { "mode": "names", "names": ["telegram", "feishu"] } }
```

Names are trimmed and deduplicated without sorting; an empty names array is
invalid. `all` remains primary-workspace-only. A disabled-to-enabled change
returns `201`; an idempotent PUT or replacement returns `200`. The response is
`{ changed, replaced, partial, state }`. An equal selection keeps healthy
workers in place, but recovers an equal selection whose worker is stopped or
failed.

`DELETE /workspace/channel` is strict-gated and idempotent. It returns
`{ changed, state }`; a successful state is disabled. `POST
/workspace/channel/reload` is also strict-gated and re-reads settings,
re-resolves workspace groups, and force-reconciles the committed selection.
It returns `409 channel_worker_not_enabled` while disabled. The
`channel_reload` capability is advertised dynamically only while the manager
has a committed, reloadable selection.

Every enable, replace, reload, stop, and daemon shutdown enters one FIFO
lifecycle lane. GET does not wait for that lane. Workspace groups whose ordered
selection did not change remain online. Replacement failures attempt to stop
newly started workers and restore the previous committed selection. Clients
must inspect `rolledBack`, `rollbackError`, and `state` because cleanup or
restoration can also fail. The daemon keeps the channel-service PID lease
throughout a transaction and does not release it until every relevant child
exit is confirmed.

Stable control errors are:

- `400 invalid_channel_selection`, `channel_workspace_mismatch`, or `ambiguous_channel_workspace`
- `403 untrusted_workspace`
- `409 channel_service_conflict`, `channel_worker_not_enabled`, or `channel_control_workspace_limit_reached`
- `500 channel_worker_stop_failed`
- `502 channel_worker_start_failed`, with `rolledBack` and an optional credential-redacted `rollbackError`
- `503 daemon_draining`

Strict writes from a token-less primary request that reaches the gate without
trusted-loopback authority return `401 token_required` before control code
runs. Missing or invalid configured credentials and unpaired Local Control
credentials are rejected earlier with plain `401 Unauthorized`.
Trusted-loopback primary requests execute normally.
Once a request begins, disconnecting
the HTTP client does not cancel the lifecycle transaction; clients may retry
the same PUT safely.

For `502 channel_worker_start_failed`, the response may also include
`startupFailures[]` and `startupFailuresTruncated`. Each failure adds the
trusted `workspaceCwd` of the attempted worker. These fields describe the
failed transaction, while `state` describes the current state after rollback;
a later GET does not retain the failed attempt. A partially connected worker
instead returns success and exposes its failures in the worker snapshot. An
explicit `--channel` boot with no connected adapter fails startup. A settings-
derived startup failure is logged and allows the daemon to continue after
cleanup succeeds; it settles in the background and is not subject to the global
runtime startup timeout. Failure to confirm cleanup retains the normal
startup-failure behavior and service lease.

`qwen channel status` without `--daemon-url` continues to read pidfile metadata;
with `--daemon-url` it reads `GET /workspace/channel`. During a restart
window the serve-owned pidfile remains reserved, but `workerPid` is omitted so
clients do not display a stale worker process. On a multi-workspace daemon the
pidfile also carries an additive `workers[]` array (per-workspace
`workspaceId` / `workspaceCwd` / `channels` / live `workerPid`) while the
top-level `channels` (union) and `workerPid` (primary) stay populated for older
readers; single-workspace daemons keep the original single-worker shape. Worker
stdout/stderr are forwarded into the daemon log with bearer tokens, sensitive
worker environment values, and proxy URL credentials redacted.

### Workspace Channel management

The `channel_management` capability advertises workspace-scoped Channel
configuration and runtime management. The singular `/workspace` routes target
the primary runtime. `/workspaces/:workspace` resolves the exact registered,
trusted runtime and never falls back to the primary runtime.

Read-only discovery uses:

- `GET /workspace/channel-types`
- `GET /workspace/channels`
- `GET /workspace/channels/events`
- `GET /workspaces/:workspace/channel-types`
- `GET /workspaces/:workspace/channels`
- `GET /workspaces/:workspace/channels/events`

`GET .../channels/events` returns the resolved workspace's Channel event
journal as `{ "events": [...], "truncated": boolean }` with
`Cache-Control: no-store`, plus an optional `channelLinkMeta` member: a map
from channel instance name to non-secret link metadata (`type` and `baseUrl`,
each present only when configured as a string, and for GitHub channels a
resolved `webOrigin` — the web UI origin clients should concatenate directly
instead of re-deriving it from the API root). The metadata is resolved
from the merged system + user + workspace settings the channel workers run
with — the scope-local management listing does not contain channels
configured in another scope — and filtered to channels whose resolved `cwd`
belongs to the queried workspace, so one workspace never receives another
workspace's channel metadata. It lets clients link journal rows (for
example, a GitHub PR or issue reference) even for channels inherited from
user or system settings. The member is omitted entirely when no channel
resolves, and older daemons never send it; a settings read failure degrades
to its absence rather than failing the journal read. Each event records what a Channel did — an inbound
message it accepted or skipped (with the machine reason: `reason_filter`,
`mention_required`, `duplicate`, `edited_comment` (a GitHub comment created
before the poll window that mentions the bot, was edited after the window
opened and is not in the channel's dedupe record; the channel does not answer
it, and `actor` names the comment's author, who need not be the editor), a sender-gate rejection, `github_api_error`,
`no_role_matched`, `bound_watch_required` (the GitHub channel's
`requireBoundWatch` gate excluded every bound `review`/`verify` follower of the
PR — none holds an active watch on it — so the event retired privately instead
of taking the public path; also used for a same-account comment watch skip and
a plain comment whose mention waiver the gate removed)),
a GitHub thread whose handling failed and that it will read again (`failed`
with `github_api_error`: a GitHub error, or a local error while the channel
cannot read or write its own state or one of the thread's tasks is unfinished),
a publication
outcome, an inbound task transition, or a poll result — and never carries
message text. `outcome` is an open string: besides the task states it includes
the publication outcomes `posted`, `suppressed`, `posting`, `failed` and
`failed_ambiguous` (the write may have landed, so it is never retried publicly),
the private-delivery terminals `delivered` and `retired` (with a reason such as
`preflight_rejected`, `watch_no_candidate`, `bound_no_candidate` or
`dead_letter`), and `degraded` for
a dependency the poll survived. A `task` event about a PR-bound session carries
that session's `sessionId`, including the rows written while the delivery is
cleared and the retire that follows, which name the session the event lost.
`detail` is optional on every event: a binding-scan `degraded` row carries
`detail.streak` (a count of binding scans, which a gone-session retry can
advance more than once per poll) and, on the `bindings_partial` rows only,
`detail.sessions` — a session count, not a PR count: the session rows this scan
listed plus the sessions retention keeps routing under a partial answer,
bounded by the retention cap,
while the watch-guard rows (`watch_reconcile_blocked`,
`watch_pending_unreconciled`, `watch_reconcile_recovered`) carry `reason`; a
blocking row also carries `error` when the watch state could not be read or
reconciliation failed (the recovered row carries no error). The watch-budget
rows `watch_budget_low` and `watch_budget_recovered` are edge-triggered: the
low row carries `detail.remaining` and `detail.reserve` (both REST request
counts) naming the budget that skipped the watch pass, and the recovered row
carries neither detail nor error. Both keep `outcome: 'degraded'` on the wire
(the outcome vocabulary is unchanged); the reason names the recovery so a
client labels it as recovered rather than as an ongoing failure. A GitHub poll that filters more than 20 notifications journals
the first 20 individually and one further `reason_filter` row whose
`detail.filtered` counts the rest, so a pinned poll cursor cannot flood the
journal with repeats of the same batch. While the cursor is held, a comment the
poll reads again is journaled as `duplicate`, `mention_required` or
`edited_comment` once per window, and a failing thread as `github_api_error`
on its first failing poll in the window and on every tenth failing poll (a
rate limit or credential failure: its first and every tenth poll), and once
when it is skipped. The once-per-window
rows are tracked under up to 8,192 keys; a row whose key no longer fits is
journaled on every poll. Query parameters: `limit` (1-500, default 100), `type`
(comma-separated `inbound`, `outbound`, `task`, `poll`), `channel`
(repeat the parameter once per instance name), and `since` (ISO 8601). The route needs no
operator authority. Journal reads are asynchronous and bounded: the current journal plus one
rotated file per Channel, 256 KiB per file, 4 MiB per request, 32 files per request, freshest
first. Link metadata additionally reads a side-effect-free snapshot of the merged settings
(a few small JSON files, resolved against the runtime's effective environment) synchronously;
it is best-effort decoration, so any failure omits the member instead of failing the journal
read. `truncated` is true when the
record limit or any read bound clipped the result, including a journal taller than the
per-file tail window. A workspace with no journal yet
returns an empty list; a scope directory that cannot be read answers 5xx rather than an empty
list.

The catalog marks the types supported by this management API with
`manageable: true`. Instance snapshots include a revision, redacted secret
presence metadata, startup state, and runtime state; literal secrets are never
returned. Channel snapshots use `Cache-Control: no-store`.

Field descriptors can expose nested object metadata through `properties`.
Numeric descriptors can use `minimum` for an inclusive lower bound,
`exclusiveMinimum` for an open lower bound, and `maximum` for an inclusive upper
bound. When both lower bounds are declared the stricter one applies, with the
exclusive bound winning a tie because it also rejects equality. A stored number
outside a newly declared bound still passes the descriptor check when the client
re-sends it unchanged, so declaring a bound does not by itself block unrelated
edits to an existing channel; a value the client actually changed must satisfy
the upper bound and whichever lower bound is in force. That tolerance is
descriptor-level only: the channel's own configuration validation runs
afterwards and may still refuse the write, so an unchanged value is not a
guarantee that the save succeeds. String
and secret descriptors can use `multiline` to ask clients for a multi-line text
area; the descriptor types allow it only on top-level fields. Clients that do
not render an advertised field kind must preserve its existing config value
instead of coercing or deleting it, and a client that renders a `multiline`
field in a single-line control must preserve the stored value verbatim instead
of writing back its newline-stripped input value. Object fields cannot be
required, and nested properties cannot be secrets or environment-resolvable
fields; those management protocols remain top-level only. A nested `required`
property is enforced only while its parent object is present in the write;
omitting the parent object leaves its nested requirements unchecked. Writes
replace each field's stored value wholesale, so preserving an object means
resending the stored object; the daemon does not merge partial objects.

Configuration writes use optimistic concurrency and the strict operator-authority
gate:

- `PUT /workspace/channels/:name`
- `DELETE /workspace/channels/:name`
- `PUT /workspace/channels/:name/startup`
- the equivalent `/workspaces/:workspace/...` routes

Each settings mutation includes `expectedRevision`. Upsert requests contain a
`config` object and may contain explicit secret operations: `preserve`,
`replace`, or `clear`. A Channel config cannot select a working directory
outside the resolved workspace.

Runtime actions are strict-gated `POST` requests to
`.../channels/:name/start`, `stop`, or `restart`. They operate only on the
worker owned by the resolved workspace.

Pairing management is available only for instances configured with the
`pairing` sender policy or group policy:

- `GET .../channels/:name/pairing-requests`
- `POST .../channels/:name/pairing-requests/approve` with `{ "code": "..." }`
- `GET .../channels/:name/pairing-approvals`
- `DELETE .../channels/:name/pairing-approvals` with
  either `{ "senderId": "..." }` or `{ "groupId": "..." }`

All pairing routes require strict operator authority and use `Cache-Control: no-store`.
Requests, approvals, and revocations are scoped to the selected Channel
instance and workspace. Pending requests include a typed user or group subject;
group requests also retain the sender who initiated the request. Approval
snapshots contain `senderIds` and `groupIds` because allowlists do not persist
display names. Revoking an unknown user or group returns
`404 channel_pairing_approval_not_found`.

#### WeChat login

The WeChat (`weixin`) channel authenticates by QR scan rather than by a config
token, and its credential is a single process-global `account.json` in the
daemon's home shared by every WeChat channel in every workspace. Its login
routes therefore sit outside the workspace-scoped Channel management surface,
alongside the subscription auth routes, and carry no `/workspaces/:workspace`
variant:

- `GET /auth/weixin`
- `POST /auth/weixin/flows`
- `GET /auth/weixin/flows/:id`
- `DELETE /auth/weixin/flows/:id`
- `POST /auth/weixin/revoke`

`GET /auth/weixin` reads local state only and returns
`{ "enabled": boolean, "configured": boolean, "userId"?: string, "savedAt"?: string }`.
It never calls the upstream platform. A state directory that cannot be created
answers `502 { "code": "credentials_error" }`, the same code the write paths use
— not `404`, which clients read as "this daemon has no WeChat support". An
`account.json` that exists but cannot be read or parsed is **not** that failure:
it reads as `configured: false`, and re-login is the recovery for it.

`POST /auth/weixin/flows` requires the strict mutation gate, mints a QR upstream,
and returns `201` with `{ "id": string, "status": "waiting", "qrText"?: string,
"qrcodeUrl": string }`. A mint that yields no scannable URL is reported as a
failure rather than a live flow — the operator would have nothing to scan, and a
live flow renders no retry action — so `502 { "code": "qr_unavailable" }` covers
both an upstream error and a response carrying an id but no URL, and either way
the slot is released. The scan loop then runs in the daemon; clients poll
`GET /auth/weixin/flows/:id`, whose `status` is `waiting`, `scanned`, or one of
the terminals `ready`, `expired`, `error`. **`ready` carries no `errorCode`** —
only the failure terminals do: `qr_expired` (the refresh budget ran out) or
`login_failed` (the upstream poll failed, or the login deadline elapsed). A
credential that could not be written yields `error` with
`errorCode: credentials_error`, because the operator has to fix the daemon's
home directory and a generic `login_failed` would hide that.

The status is not monotonic: after `scanned` the QR can still expire, and the
view returns to `waiting` with a replacement QR. While that replacement is
being minted the view carries neither `qrText` nor `qrcodeUrl`, so a dead code
is never presented as scannable. **A live status is therefore not the same as a
scannable one** — clients must derive the scan prompt from the QR fields, not
from the status, and show a "preparing" state with a way out while both are
absent. **Clients must re-render on every poll, not only when the status
changes.** `qrText` is a best-effort block-glyph rendering and is absent when
the encoder cannot render the URL; `qrcodeUrl` is present whenever a live QR is
available, so the operator can open it directly. At most four _live_ flows run
concurrently; a further start returns `429 too_many_flows`. A terminal view is
retained for 60 seconds so a polling client can still read it — it does not
count against that cap — and is then dropped, after which the poll returns
`404 flow_not_found`.
`DELETE /auth/weixin/flows/:id` aborts a flow and returns `204`; clients are
expected to call it when they stop watching a live flow, because the daemon
keeps polling the upstream whether or not anyone is. A live flow that goes
**unpolled for 120 seconds** is cancelled as abandoned, so a client that reloads
without sending `DELETE` cannot hold a slot for the whole login deadline; every
poll re-arms that bound. It is sized against the worst gap between two
_serviced_ polls, not against the poll cadence: a client that schedules its next
poll only after the previous one settles can be silent for its whole request
budget, and a backgrounded tab is throttled to roughly one timer per minute.
Clients must keep their interval plus request budget well under it. Daemon
shutdown aborts every in-flight flow, including a QR mint still in flight.

On `ready` the daemon persists the credential itself. **No response on any of
these routes carries the bot token**, and no request field can redirect the
upstream API root.

`POST /auth/weixin/revoke` requires the strict mutation gate, cancels every
in-flight flow, removes the stored account, and returns `204`. If the credential
file cannot be removed it answers `502 { "code": "credentials_error" }` instead.
The flows are cancelled either way, but **the stored account may survive**: a
502 leaves the removal outcome unknown, so do not assume either state. Re-read
`GET /auth/weixin` for the daemon's view, but note that it reports
`configured: false` for a credential it cannot read as well as for one it
removed — when the removal itself matters, confirm it on the host. Channels
already running keep the account they read at connect time until they are
restarted.

These routes are gated by the daemon's bearer authentication, not by workspace
trust, because the credential they manage has no workspace scope. Clients that
predate them receive `404`; the Web Shell treats that as "this daemon does not
support WeChat login" rather than as an error. No separate capability tag is
advertised — the panel lives behind the existing `channel_management` UI gate.

### Channel delivery and Notify

`channel_delivery` advertises immediate, best-effort delivery support. It is a
protocol capability, not a worker health signal. Delivery never starts a
missing worker, falls back to another workspace, retries, persists an outbox,
or replays historical notifications.

Direct Notify bypasses Agent and Session and waits for one send attempt:

```http
POST /workspace/notify
POST /workspaces/:workspace/notify
Authorization: Bearer <token>
Content-Type: application/json

{
  "text": "service unavailable",
  "delivery": {
    "kind": "channel",
    "target": {
      "channelName": "dingtalk",
      "type": "user",
      "id": "platform-user-id"
    }
  }
}
```

Both routes use the strict mutation gate. The qualified route resolves only a
registered, trusted workspace. Success is `200 {delivered:true,deliveryId}`.
`delivered:true` means the Channel send Promise resolved; it does not prove
provider acceptance, user receipt, or a read receipt. Provider-specific
response validation and consistent error-reason semantics across IM adapters
are outside this V1 contract.
Errors are `400 channel_delivery_invalid`, `503 channel_worker_unavailable` or
`channel_delivery_queue_full`, `504 channel_delivery_timeout`, and `502
channel_delivery_rejected` or `channel_delivery_failed`. A timeout has an
unknown outcome and is not retried.
There is intentionally no separate connectivity-test endpoint: a normal
Notify call is the end-to-end test.

The replayable result event contains only correlation and sanitized status:

```json
{
  "type": "channel_delivery_result",
  "promptId": "prompt-1",
  "data": {
    "sessionId": "session-1",
    "deliveryId": "prompt-1",
    "source": "prompt",
    "status": "failed",
    "promptId": "prompt-1",
    "code": "channel_worker_unavailable",
    "error": "Channel worker is not running."
  }
}
```

An empty successful Prompt final omits error fields:

```json
{
  "type": "channel_delivery_result",
  "promptId": "prompt-1",
  "data": {
    "sessionId": "session-1",
    "deliveryId": "prompt-1",
    "source": "prompt",
    "status": "skipped",
    "promptId": "prompt-1"
  }
}
```

`source` is `prompt` or `scheduled`; `status` is `delivered`, `failed`, or
`skipped`. `skipped` means the eligible turn completed successfully but its
last tool-free assistant response block was empty or whitespace-only. The
daemon consumes the delivery authorization and publishes the event without
resolving a Channel Worker. Scheduled correlation uses `taskId` and `firedAt`.
The event never contains target IDs, message text, credentials, or webhook
secrets.

Security: the response never includes bearer tokens, client ids, full ACP
connection ids, device-flow user codes, or verification URLs. Both detail
levels may include additive `daemon.runId`, `daemon.logMode`, and
`daemon.logHealth`. `summary` omits the daemon log path and loss details;
`full` may include `logPath`, `logIssues`, `logDroppedRecords`, and
`logDroppedBytes` for authenticated operators. Degraded file logging adds the
path-free `daemon_log_degraded` warning to the normal status rollup.

#### Scheduled-task delivery

`scheduled_task_multi_delivery` advertises `deliveries` on the primary
`/scheduled-tasks` routes and the qualified
`/workspaces/:workspace/scheduled-tasks` routes. Every task view includes the
`deliveries` array. An empty array (`deliveries: []`) means delivery is off.
A task with exactly one destination also includes the legacy `delivery` object.
Check the capability before sending `deliveries` because older daemons ignore
the field.

POST and PATCH accept `deliveries` as an array of zero to 16 `delivery`
objects, with at most one destination per Channel instance in the task's
workspace. Passing both fields or an invalid list returns HTTP 400 with
`channel_delivery_invalid`. A non-empty list requires a persistent session.
On PATCH, omitting both fields preserves the saved destinations and
`deliveries: []` clears them. The legacy `delivery` object and PATCH
`delivery: null` remain usable for tasks with at most one destination. A
legacy delivery write to a task with multiple destinations returns HTTP 409
with `scheduled_task_multi_delivery_required`.

When cron runs a task with multiple destinations, the daemon authorizes
the complete saved set once and attempts each send independently in the
task's workspace. The daemon submits one worker request at a time per batch.
Each request has its own 30-second IPC timeout. Once the last attempt
settles, an authorized multi-destination run emits a
`channel_delivery_result` event per destination with its own `deliveryId`
and `channelName`, and the same `taskId` and `firedAt` across the events.
If the final text is empty, each result is `skipped` and no worker is called.
A failed send leaves the other attempts and the agent run result independent.
Use `channelName` when present to associate a result with a Channel. Older
daemons, single-destination deliveries, and run-level failures can omit it.
When a batch fails authorization, the daemon warning omits the structured
`taskId`, `firedAt`, and `channelName` fields.

A run whose first turn ends while work it started is still running delivers at
most twice: that turn's final text at once, and the final texts of its later
turns, joined, after the work has settled. A session-only job the run created
with `cron_create` counts as its work; while that job stays scheduled, the text
of its next check replaces the previous one. There is no second delivery, and
no second set of result events, when no later turn ends with a reply. Both sets
carry the same `taskId` and `firedAt`. For a single destination the second
`deliveryId` is the first one with a `:final` suffix. The daemon rejects the
second delivery if the task was deleted, or its destinations changed, in the
meantime.

### `GET /capabilities`

```json
{
  "v": 1,
  "protocolVersions": {
    "current": "v1",
    "supported": ["v1"]
  },
  "mode": "http-bridge",
  "features": [
    "health",
    "daemon_status",
    "capabilities",
    "multi_workspace_sessions",
    "..."
  ],
  "limits": {
    "maxRegisteredWorkspaces": 256,
    "maxChannelControlWorkspaces": 25,
    "maxPendingPromptsPerSession": 5,
    "maxSessionsPerWorkspace": 128,
    "maxTotalSessions": 800,
    "sessionRestoreTimeoutMs": 60000
  },
  "modelServices": [],
  "workspaceCwd": "/canonical/path/to/primary-workspace",
  "workspaces": [
    {
      "id": "stable-workspace-id",
      "cwd": "/canonical/path/to/primary-workspace",
      "primary": true,
      "trusted": true
    },
    {
      "id": "stable-secondary-workspace-id",
      "cwd": "/canonical/path/to/secondary-workspace",
      "displayName": "Payments Production",
      "primary": false,
      "trusted": true
    }
  ]
}
```

Stable contract: when `v` increments the frame layout has changed in a backwards-incompatible way.

> **`protocolVersions`** describes the serve protocol versions the daemon can speak. `current` is the daemon's preferred protocol version and `supported` is the compatible set. Clients that require a specific protocol should check `supported`; feature-specific UI should still gate on `features`. Additive to v=1: older v=1 daemons omit this field, so SDK clients that target older builds should treat it as optional.

> **`modelServices` is always `[]` in Stage 1.** The agent uses its single default model service and doesn't enumerate it over the wire. Stage 2 will populate this from registered model adapters so SDK clients can build service-pickers; until then, do NOT rely on this field being non-empty.

> **`workspaceCwd`** is the canonical absolute path for the daemon's primary workspace. Use it to omit `cwd` on `POST /session` (the route falls back to this primary path) and to keep old single-workspace clients compatible. Additive to v=1: pre-§02 v=1 daemons omit the field — clients that target older builds should null-check before consuming it.

> **`workspaces[]`** lists every registered runtime. Newer single-workspace daemons include the primary runtime even when `multi_workspace_sessions` is absent so clients can discover the stable id required by workspace-qualified routes; older daemons may omit the array. Each entry is `{ id, cwd, displayName?, primary, trusted, workspaceGeneration?, removable?, startup? }`. `displayName` is presentation-only and omitted when unset. The first/primary workspace remains mirrored by `workspaceCwd`; new clients choose a non-primary runtime by passing that entry's `cwd` to `POST /session`. Untrusted workspaces are advertised for diagnostics but reject fresh session creation with `403 untrusted_workspace` until trust changes. `removable` is present on daemons that support runtime removal and is true for every non-primary runtime that is not pinned, including secondary runtimes passed via `--workspace` at startup; only the primary runtime and daemon-internal or embedder-pinned runtimes report `false`. `startup` is present only when `true` and marks membership in the daemon's startup set: always the primary (including the implicit `process.cwd()` primary of a daemon started with no `--workspace`), plus every `--workspace` secondary. On a `removable: true` row it means the startup set still contains that path, so a restart re-registers it: either an external launch command passes `--workspace`, or `qwen daemon restart` replays the recorded startup set with no script involved. Only an external command needs updating; a client must not show that advice for the primary. `workspaceGeneration` is present on active runtimes and changes whenever the workspace is registered again; a client that passes it to `POST /session/:id/load` or `/resume` is refused with `409 workspace_changed` once it no longer matches. It is a routing identifier and grants no access.

> **`session_worktree_persistence_v1`** means the daemon can persist and verify Part 4A worktree ownership. Successful worktree creation responses, and restore responses whose child is either relocated while idle or already reports the verified worktree cwd, carry `worktree` metadata plus `worktreeState: "persisted-v1"`. A legacy best-effort restore, or a cold restore whose restore-prompt was fired rather than parked (`suppressWorktreeContextRestore` off, so the route asked the bridge for no deferral) and which therefore reports an active prompt with no current cwd, may still return `worktree` without that attestation. Clients requesting isolation must pre-flight this tag and verify each response; the `worktree` object alone is not durable-ownership proof.

> **`session_worktree_reset_v1`** means the daemon supports worktree ownership transfer: `POST /session/:id/worktree-reset` moves a persisted worktree session's checkout ownership to a fresh replacement session. Restore responses gain three typed 409 classifications alongside it: `worktree_session_superseded` (the session's sidecar carries a `supersededBy` link — the classification is decided from that link alone, before any marker read, and the link is written before the marker flips, so the body's `replacementSessionId` is a redirect to verify rather than proof of ownership: in a pre-commit interrupted state it names a session that is not the marker owner, cannot itself be restored, and is reaped by the retried reset), `worktree_marker_missing` (the checkout marker is absent; reset the task to recreate it — a restore retry cannot, because no restore path writes a marker), and `worktree_reset_interrupted` (a previous transfer crashed mid-flight with its sidecar links agreeing; retry the reset). The interrupted classification is checked first: a missing marker whose `supersedes`/`supersededBy` links agree surfaces as `worktree_reset_interrupted`, never as `worktree_marker_missing`. See the route section below for the transfer protocol and failure taxonomy.

The workspace feature tags and `workspaces[]` are dynamic. Clients that add a workspace must fetch `/capabilities` again after the mutation completes; the daemon does not broadcast capability changes to clients that cached an earlier response. Forgetting persistence does not unload an active runtime, so that runtime remains advertised until restart.

### `GET /brand`

The Web Shell's product branding, for hosts that want to white-label the shell. Resolved from `ui.brand` in the operator settings scopes. Gated by the `web_shell_brand` feature tag; a daemon without the route answers 404.

```json
{
  "name": "QiuQiu Code",
  "logoDataUri": "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E"
}
```

> **Both fields are optional, and `{}` is a normal response.** An absent field means "use the client's built-in brand" — the Web Shell renders its own name and inline logo. Clients must not treat an empty body as an error.

> **The handler always answers 200, even when the configured logo was rejected.** A missing file, a symlink, a hard-linked file, a directory, a non-SVG document, or content over 32 KiB yields a body with no `logoDataUri`, and the reason is written to the daemon's stderr as `qwen serve: GET /brand: ui.brand.logoPath …`. A client therefore cannot distinguish "no brand configured" from "the operator's logo was refused"; the operator-facing channel is the daemon log. One advisory is softer than a rejection, and there are two: a root `<svg>` with no usable `viewBox` and no positive, non-percentage `width`/`height` (a malformed or zero-area viewBox counts as unusable), which the browser may render blank at the sidebar's fixed size; and a prefix-bound root whose unprefixed elements lack a default-namespace binding, which renders them invisible. Middleware in front of the handler answers before it ever runs — `401` when bearer auth is required and absent, `429` when the optional rate limiter is engaged. A draining daemon does not reject this route: the rate limiter is permissive while draining, so the handler keeps answering 200 until the listener closes and the client sees a connection failure instead. Startup is not a 503 on this route: on the default deferred-runtime path the request is _held_ until the runtime is ready and then answered 200, so a short client timeout is what can fire early. A 503 with `code: "daemon_runtime_starting"` reaches this route only on configurations that answer before the runtime is ready (e.g. `--open`) and is retryable; a 503 with `code: "daemon_runtime_failed"` is terminal until the daemon restarts and carries no `Retry-After` — do not retry it.

> **Workspace settings never contribute.** The route loads settings with `skipWorkspaceSettings`, so a repository's `.qwen/settings.json` cannot rename the product or name a file for the daemon to read and inline into every connected browser. Only System Defaults, User and System are read, in that precedence. For the same reason, a brand value is refused with a warning on the daemon's stderr whenever placeholder substitution would change it: substitution draws from the process-wide environment, which a workspace's `.qwen/.env` or `env` block populates first at boot. An unresolvable placeholder (the variable is unset) is kept verbatim, so a typo'd variable shows as literal text rather than silently falling back.

> **`logoDataUri` must be rendered as an image, never injected as markup.** The daemon does not sanitize the SVG it read. SVG loaded through an `img` src or a favicon href cannot execute script; SVG injected into the document can. The Web Shell only ever assigns it to an image context, and that invariant is what makes the absence of a sanitizer safe.

> **Process-global.** The route takes no workspace selector and no session id: the value derives from user-global configuration, so it is the same for every workspace the daemon serves. It is registered after `bearerAuth` and the rate limiter, and before the Web Shell SPA fallback, so it answers JSON for any `Accept` header.

### `POST /workspaces`

Register an additional workspace runtime. The path must be an existing, accessible, absolute directory that does not duplicate or nest with another registered workspace. Registration is process-local unless the client sends `persist: true`; clients must pre-flight `persistent_workspace_registration` before requesting persistence. When `workspace_display_name` is advertised, the request may also include an optional `displayName`.

When `git_workspace_clone` is advertised, the same route also accepts `{ "kind": "git", "url": "...", "target": "/absolute/new/path" }`. This form requires an absolute `target` that does not exist yet, starts an asynchronous clone, registers nothing, and returns `202 { "kind": "git-workspace-clone", "jobId": "..." }`. The `201` and `200` responses below describe the synchronous `cwd` and `scratch` forms; the git form registers nothing, and clone progress and cancellation use `GET`/`DELETE /workspace-git-clone-jobs/:jobId`.

```json
{
  "cwd": "/canonical/path/to/secondary-workspace",
  "persist": true,
  "displayName": "Payments Production"
}
```

A newly created runtime returns `201`; promoting an already-active secondary workspace to persistent returns `200`. Persistent success includes `persisted: true`:

```json
{
  "id": "stable-workspace-id",
  "cwd": "/canonical/path/to/secondary-workspace",
  "displayName": "Payments Production",
  "primary": false,
  "trusted": true,
  "persisted": true
}
```

`displayName` must be a string no longer than 256 characters after surrounding whitespace is trimmed. An empty result is treated as no name, and internal C0 (`U+0000`–`U+001F`) or DEL (`U+007F`) control characters are rejected. JSON `null` is not a creation value and returns `400 invalid_display_name`; omit the field to supply no initial name. Duplicate display names are allowed. A name supplied with a process-local registration lasts only for that daemon process; `persist: true` stores it with the persistent registration so it can be restored after restart. Repeating the request for an already-persistent workspace is idempotent and does not rename it.

Errors include `400 invalid_path` / `invalid_persist_flag` / `invalid_persist_target` / `invalid_display_name`, `409 workspace_exists` / `workspace_nested` / `workspace_limit_reached` / `workspace_registration_store_too_large`, `500 workspace_registration_store_error` / `runtime_creation_failed`, and `501 persistence_not_available` / `not_implemented`.

### `GET /workspace-order` and `POST /workspace-order`

When `workspace_order` is advertised, these authenticated routes read and replace the daemon's shared presentation order as `{ "cwds": ["/canonical/secondary", "/canonical/primary"] }`. POST uses the strict mutation guard and follows the existing cross-origin method policy. The array contains at most 256 unique absolute paths (maximum 4096 characters each, no NUL); every submitted path must identify a non-internal managed workspace on this daemon. Empty arrays reset the display to the daemon's incoming order. Missing workspaces in a stored order are ignored for display and newly added workspaces append; GET returns the currently managed subset of the stored order, so its response is a valid POST body.

Ownership is process-global presentation metadata, persisted in the existing workspace registration snapshot under the canonical primary workspace's Qwen home scope. Reordering never selects or executes a runtime, grants trust, accesses the submitted directories, changes registration membership or changes runtime/startup order. Untrusted managed workspaces may be reordered. Writes use the existing file lock and atomic update and participate in shutdown draining. Last committed write wins across clients. No browser preferences are automatically imported; expansion stays browser-local. Clients without this capability may keep their local ordering behavior.

Errors are `400 invalid_workspace_order` / `workspace_mismatch`, `409 workspace_registration_store_too_large`, `500 workspace_registration_store_error`, `501 persistence_not_available`, and `503 daemon_shutting_down`. A write committed before a lock-release failure still returns success. SDK clients can use `getWorkspaceOrder()` and `setWorkspaceOrder(cwds)`.

### `PATCH /workspaces/:workspace`

Update an active workspace resource selected by workspace ID or URL-encoded absolute cwd. The endpoint currently supports only display-name metadata:

```json
{ "displayName": "Payments Production" }
```

Send `{ "displayName": null }` to clear the name. Here `null` is an update-only deletion sentinel; non-null values follow the same string normalization rules as `POST /workspaces`. The response is the updated `{ id, cwd, displayName?, primary, trusted, removable? }` workspace projection. Runtime metadata is always updated. If the runtime has matching persistent registration identities, every alias is updated atomically through the existing schema-v1 registration store; the endpoint never creates or promotes a persistent registration.

Unsupported fields fail closed rather than being silently ignored. Errors include `400 empty_patch` / `invalid_display_name` / `unsupported_field` / `workspace_mismatch`, `409 workspace_registration_in_progress`, `500 workspace_registration_store_error`, and `503 daemon_shutting_down`.

### `DELETE /workspaces/:workspace`

Remove one removable secondary runtime. The selector follows the plural workspace routing rules and accepts either a workspace ID or a URL-encoded absolute cwd. The optional JSON body is `{ "force": boolean }`; omitting it requests non-force removal.

Non-force removal returns `409 workspace_busy` with an `activity` snapshot when the frozen runtime has sessions, prompts, pending starts, ACP connections, memory tasks, or workspace channel workers. Sending `{ "force": true }` requests termination of those resources. Persistence removal is the commit point: if runtime shutdown cannot be confirmed, the daemon returns `500 workspace_runtime_removal_failed` and the runtime stays unavailable. Retry the same DELETE to resume cleanup without running persistence removal again. A successful response is:

```json
{
  "removed": true,
  "workspaceId": "stable-workspace-id",
  "workspaceCwd": "/canonical/path/to/secondary-workspace",
  "startup": true,
  "forced": true,
  "persistedRegistrationRemoved": true,
  "activity": {
    "sessions": 2,
    "activePrompts": 1,
    "pendingSessionStarts": 0,
    "acpConnections": 1,
    "memoryTasks": 0,
    "channelWorkers": 0,
    "voiceSessions": 0
  }
}
```

`startup` is present only when the removed runtime belonged to the daemon's startup set. The daemon retries the discovery-record write once and drops the path from the record's startup list so `qwen daemon restart` does not replay it; an external supervisor that still passes the flag will re-register it. If the record could not be written even after the retry, the response adds `discoveryRecordWarning: true` — the removal still succeeded, but the replay set on disk is stale until the record becomes writable.

An immediately busy non-force request returns a fast pre-drain activity snapshot. Once drain starts, the busy or success response contains the final snapshot taken after admission and ACP drain gates close and before cleanup begins. Errors include `400 invalid_force_flag` / `workspace_mismatch`, `409 workspace_busy` / `primary_workspace_removal_forbidden` / `static_workspace_removal_forbidden` / `workspace_removal_in_progress` / `workspace_registration_in_progress`, `500 workspace_persist_failed` / `workspace_runtime_removal_failed`, `501 workspace_runtime_removal_unsupported`, and `503 daemon_shutting_down`.

### `GET /workspace-registrations`

List the persisted desired workspace set for this primary workspace. Entries remain visible with `active: false` when a stored directory could not be restored during the current start.
An entry remains `active: true` while its runtime is draining because the runtime still owns live resources until removal completes.
Entries include optional `displayName` when the persistent registration has one.

```json
{
  "schemaVersion": 1,
  "primaryWorkspace": "/canonical/path/to/primary-workspace",
  "entries": [
    {
      "id": "stable-registration-id",
      "cwd": "/canonical/path/to/secondary-workspace",
      "displayName": "Payments Production",
      "active": true,
      "persisted": true
    }
  ]
}
```

Returns `501 persistence_not_available` when no registration store is configured and `500 workspace_registration_store_error` when the store cannot be read.

### `DELETE /workspace-registrations/:id`

Forget one persisted registration. This does not unload an active runtime or terminate its sessions; `restartRequired: true` means the active runtime disappears on the next daemon restart.

```json
{ "removed": true, "active": true, "restartRequired": true }
```

Returns `404 workspace_registration_not_found`, `500 workspace_registration_store_error`, or `501 persistence_not_available`. Like other mutation routes, this endpoint requires mutation authentication when daemon authentication is enabled.

### Read-only runtime status routes

These routes report daemon-side runtime snapshots. They are additive v1 routes,
do not mutate state, and do not change the serve protocol version. Workspace
status routes intentionally do **not** start the ACP child process just because
a client polls a GET route. `GET /workspace/mcp` returns `initialized: false`
with an empty snapshot when the daemon is idle and holds no retained MCP
observation; if a live child answered earlier, the idle read replays that
observation with `source: "cache"` and its original `initialized` value.
`GET /workspace/skills` instead serves a retained daemon observation or
daemon-local enumeration, and reports `initialized: false` **with an `errors`
entry** (retryable unavailability, not an empty catalog) only when no retained
observation exists and both sources are unavailable (or a cold read is
throttled) — see [`GET /workspace/skills`](#get-workspaceskills).
`GET /workspace/providers` is answered daemon-locally from workspace settings
and environment, so it does not depend on a live ACP child, and
`acpChannelLive` reports liveness. Its `initialized` is `true` on the success
path and `false` with an `errors` entry when workspace settings or model
configuration cannot be resolved; daemons constructed without a daemon-local
provider builder fall back to the live ACP snapshot, and the daemon-local
answer omits runtime-registered models. Session status routes require a live
session and return `404 { code: "session_not_found", ... }` for unknown ids.

Capability tags:

- `workspace_mcp` → `GET /workspace/mcp`
- `workspace_skills` → `GET /workspace/skills`
- `workspace_providers` → `GET /workspace/providers`
- `workspace_acp_status` → `GET /workspace/acp/status`
- `workspace_env` → `GET /workspace/env`
- `workspace_preflight` → `GET /workspace/preflight`
- `session_context` → `GET /session/:id/context`
- `session_supported_commands` → `GET /session/:id/supported-commands`
- `session_tasks` → `GET /session/:id/tasks`
- `session_resources` → `GET /session/:id/resources`
- `session_monitor_tool_correlation` → monitor entries from `GET /session/:id/tasks`
  include `toolUseId` for transcript-to-task correlation
- `session_status` → `GET /session/:id/status`
- `session_info` → `GET /workspace/:id/session-info` and `GET /workspaces/:workspace/session-info`
- `session_transcript` → `GET /session/:id/transcript`
- `workspace_persisted_transcript` → `GET /workspaces/:workspace/session/:id/transcript`
- `workspace_session_export` → `GET /workspaces/:workspace/session/:id/export`
- `workspace_archived_session_export` → `GET /workspaces/:workspace/session/:id/archive/export`
- `workspace_session_live_state` → `GET /workspaces/:workspace/sessions/live-state`
- `workspace_qualified_memory` → `POST /workspaces/:workspace/memory/{remember,forget,dream}` and `GET /workspaces/:workspace/memory/{remember,forget,dream}/:taskId`

`workspace_acp_status` reports the primary workspace ACP channel's
point-in-time liveness as `{ channelLive: boolean }`. The handler does not
create a channel, but reaching a runtime route can first start a deferred daemon
runtime, whose configured startup policy may independently preheat ACP. The
snapshot is not a lease: clients must let Session creation revalidate or start
the channel.

### ACP preheat

Capability tag: `workspace_acp_preheat`.

`POST /workspace/acp/preheat?timeoutMs=N` best-effort initializes the primary
workspace ACP channel. `timeoutMs` defaults to 5000 and must be a positive
integer no greater than 60000. Concurrent callers and Session creation share
the same bridge initialization. A request timeout ends only that HTTP wait; it
does not cancel the shared initialization.

```ts
interface WorkspaceAcpPreheatResult {
  ready: boolean;
  channelLive: boolean;
  durationMs: number;
  reason?: 'timeout' | 'error';
  error?: string;
}
```

`ready` always equals `channelLive`. A live response omits `reason` and
`error`; otherwise `reason` is `timeout` or `error`. `durationMs` measures the
current HTTP call, not the full lifetime of an initialization the call joined.
Operational timeout or failure returns HTTP 200. Invalid `timeoutMs` returns
400, while authentication, rate limiting, and deferred-runtime failures retain
their normal responses.

Both ACP workspace routes are singular and primary-workspace-only. Clients
must not use them for a secondary workspace or interpret either response as a
durable readiness guarantee.

Common status cell:

```ts
type DaemonStatus =
  | 'ok'
  | 'warning'
  | 'error'
  | 'disabled'
  | 'not_started'
  | 'unknown';

type DaemonErrorKind =
  | 'missing_binary'
  | 'blocked_egress'
  | 'auth_env_error'
  | 'init_timeout'
  | 'restore_timeout'
  | 'protocol_error'
  | 'missing_file'
  | 'parse_error';

interface DaemonStatusCell {
  kind: string;
  status: DaemonStatus;
  error?: string;
  errorKind?: DaemonErrorKind;
  hint?: string;
}
```

`errorKind` is a closed enum shared by `/workspace/preflight`,
`/workspace/env`, and (eventually) MCP guardrails so SDK clients can render
remediation per category instead of parsing free-form messages. The original
seven status literals came from #4175; `restore_timeout` was added separately
for session restore requests. `blocked_egress` remains reserved until the
egress probe lands.

Status payloads never expose MCP env values, headers, OAuth/service-account
details, provider API keys, provider `baseUrl` / `envKey`, skill body, skill
filesystem paths, hook definitions, or values of secret environment
variables. `/workspace/env` reports the **presence** of whitelisted env
vars only; proxy URLs are stripped of credentials and reduced to
`host:port` before they hit the wire.

### `GET /workspace/mcp`

```json
{
  "v": 1,
  "workspaceCwd": "/canonical/path",
  "initialized": true,
  "discoveryState": "completed",
  "servers": [
    {
      "kind": "mcp_server",
      "status": "ok",
      "name": "docs",
      "mcpStatus": "connected",
      "transport": "stdio",
      "disabled": false,
      "description": "Documentation server",
      "extensionName": "docs-ext"
    }
  ]
}
```

`discoveryState` is one of `not_started`, `in_progress`, or `completed`.
`transport` is one of `stdio`, `sse`, `http`, `websocket`, `sdk`, or
`unknown`. `errors` is omitted when discovery succeeds.

`source` is `"live"` while the child that produced the observation is live.
When the daemon is idle and a live child answered earlier, the response replays
that observation with `source: "cache"` and the child's original values,
including `initialized: true` and its server list. The cached observation is
cleared only when a new MCP discovery begins; reaping the child does not
discard it, so an idle `GET /workspace/mcp` can report a catalog that no live
child currently serves.

**MCP client guardrails (issue [#4175](https://github.com/QwenLM/qwen-code/issues/4175)).** Current daemons extend the payload with four additive fields and a capability-scoped budget cell:

```jsonc
{
  "v": 1,
  "workspaceCwd": "/canonical/path",
  "initialized": true,
  "discoveryState": "completed",
  "clientCount": 3,
  "clientBudget": 2,
  "budgetMode": "enforce",
  "budgets": [
    {
      "kind": "mcp_budget",
      "scope": "workspace",
      "status": "error",
      "errorKind": "budget_exhausted",
      "hint": "Raise --mcp-client-budget or remove servers from mcpServers config.",
      "liveCount": 2,
      "budget": 2,
      "mode": "enforce",
      "refusedCount": 1,
    },
  ],
  "servers": [
    {
      "kind": "mcp_server",
      "status": "ok",
      "name": "a",
      "mcpStatus": "connected",
      "transport": "stdio",
      "disabled": false,
    },
    {
      "kind": "mcp_server",
      "status": "ok",
      "name": "b",
      "mcpStatus": "connected",
      "transport": "stdio",
      "disabled": false,
    },
    {
      "kind": "mcp_server",
      "status": "error",
      "name": "c",
      "mcpStatus": "disconnected",
      "transport": "stdio",
      "disabled": false,
      "disabledReason": "budget",
      "errorKind": "budget_exhausted",
      "hint": "...",
    },
  ],
}
```

`budgetMode` is one of `enforce`, `warn`, or `off`. `clientBudget` is absent when no budget was set. `budgets[]` is **always an array** on daemons advertising `mcp_guardrails` (possibly empty when `budgetMode === 'off'`); older daemons omit the field entirely. When `mcp_workspace_pool` is advertised, the cell has `scope: 'workspace'` and covers the selected workspace runtime's shared pool. When that tag is absent, including under `QWEN_SERVE_NO_MCP_POOL=1`, the legacy manager emits `scope: 'session'`. Consumers MUST tolerate additional unrecognized scope values.

`disabledReason` on per-server cells distinguishes operator-disabled (`'config'` — `disabledMcpServers` config list) from budget-refused (`'budget'` — discovered but never connected due to `enforce` mode). Refusals are deterministic by `Object.entries(mcpServers)` declaration order. The per-server `status: 'error', errorKind: 'budget_exhausted'` shadows the raw `mcpStatus: 'disconnected'` (which is true but not the operator-facing severity).

Budget enforcement is capability-driven. With `mcp_workspace_pool`, sessions inside one workspace runtime share transports and one `WorkspaceMcpBudget`; different workspace runtimes never share a pool or budget. Without the tag, each ACP session's `McpClientManager` enforces its own copy of the cap and the snapshot represents that legacy session view.

**Detecting budget pressure.** Two surfaces, both populated post-PR-14b:

- **Push events** (advertised via `mcp_guardrail_events`): subscribe to `GET /session/:id/events` and narrow `mcp_budget_warning` / `mcp_child_refused_batch` frames through `KnownDaemonEvent`. The state machine fires once per upward 75% crossing (re-armed below 37.5%); refusals are coalesced once per discovery pass under `enforce` mode.
- **Snapshot poll** (advertised via `mcp_guardrails`): `GET /workspace/mcp` and inspect the budget cell (`budgets[0]`) together with `mcp_workspace_pool` to determine its scope:

- `budgets[0].status === 'warning'` ⇔ `liveCount >= 0.75 * clientBudget` (matches the hysteresis threshold PR 14b's push event will use).
- `budgets[0].status === 'error'` ⇔ `refusedCount > 0` (one or more servers refused this discovery pass).
- `budgets[0].status === 'ok'` ⇔ below the 75% threshold AND no refusals.

Recommended poll cadence: aligned with whatever already polls `/workspace/mcp`; the snapshot is cheap and the budget cell carries no extra discovery cost. SDK clients that subscribe to push events still benefit from the snapshot for state-after-extended-disconnect (the SSE replay ring is bounded by `--event-ring-size`, default 8000, and `--event-ring-max-bytes`, default 8 MiB — so a client offline longer than the ring's coverage falls back to snapshot resync).

### `GET /workspace/skills`

The primary and workspace-qualified inventory routes return a retained snapshot
immediately while revalidating in the background. Starts are throttled to once
per second, measured from task start, and concurrent readers share a task.
Warm background revalidation releases its slot after five seconds; timeout
allows retry but does not cancel the observation or ACP work.
Cold reads honor ACP's configured request timeout (ten seconds by default),
then daemon-local enumeration if ACP is unavailable. They do not impose the
background deadline on either source. A cold read that fails within one second
of its start leaves the remainder of that window returning unavailable status
immediately; slower failures leave no throttle window, so clients need their
own retry backoff. A late successful background observation can publish while
a retry is pending, but cannot replace an observation started later that has
already published. Invalidated tasks cannot publish; a successful invalidated
observation can still answer its original caller.
Explicit invalidation drops known-invalid inventory and clears the throttle.
A successful ACP preheat that completes before its timeout also invalidates
retained inventory, including when the child was already live, so the
subsequent read sees the child. A preheat that times out and then finds the
channel live also reports `ready: true` — ready always equals `channelLive` —
but keeps the retained inventory because startup may still be incomplete; the
next read returns that retained data, and background revalidation replaces it
once the one-second start throttle allows. Skill deletion bypasses the snapshot
and throttle but requires a freshly enumerated catalog: it uses local fallback
and never answers from a retained snapshot. Enablement identity reads bypass
the snapshot and throttle, awaiting a new observation with local fallback and
then the retained snapshot when both sources fail.

Inventory responses carrying a retained daemon observation additionally include
optional snapshot metadata. Direct config/runtime status reads, session resource
inventories, and older daemons omit it. A superseded successful cold read returns
a newer retained snapshot when available; otherwise it returns its own uncached
observation without this metadata. Only initialized observations without errors
can replace the retained snapshot:

```json
{
  "snapshot": {
    "observedAt": 1792486800000,
    "ageMs": 1500,
    "stale": true,
    "refreshing": true
  }
}
```

`observedAt` is the Unix-millisecond start time of the successful observation;
`ageMs` is recalculated per response, conservatively including collection time.
`stale` means that observation is at least one second old. `refreshing` reports
whether a revalidation occupies the shared slot; timed-out observations may
still finish after the slot is released. Failed reads, slot timeouts, and replay
after the runtime stops do not renew the timestamp; a later successful
publication records its own observation start time. Clients may display this
age, but it is not a filesystem revision or proof that every session is current.
If no initialized snapshot exists and both sources are unavailable (or the cold
read is throttled), the response has `initialized: false`, an `errors` entry,
and no `snapshot` metadata. This is retryable unavailability, not an empty catalog;
a valid empty catalog has `initialized: true`. Status reads do not invoke
session-affecting Skill refresh commands. Closed or draining workspace runtimes
reject reads; retained data survives child-channel reap, not runtime retirement.

```json
{
  "v": 1,
  "workspaceCwd": "/canonical/path",
  "initialized": true,
  "skills": [
    {
      "kind": "skill",
      "status": "ok",
      "name": "review",
      "description": "Review code",
      "level": "project",
      "modelInvocable": true,
      "userInvocable": false,
      "installedPath": "/home/alice/project/.qwen/skills/review/SKILL.md",
      "argumentHint": "[path]"
    },
    {
      "kind": "skill",
      "status": "ok",
      "name": "database-review",
      "description": "Review database changes",
      "level": "extension",
      "modelInvocable": true,
      "installedPath": "/home/alice/.qwen/extensions/alibabacloud-database-suite/skills/database-review/SKILL.md",
      "extensionName": "alibabacloud-database-suite",
      "extensionDisplayName": "Alibaba Cloud Database Suite"
    }
  ]
}
```

`level` is one of `project`, `user`, `extension`, or `bundled`.
`userInvocable` (boolean, optional) is omitted for normal skills (meaning
`true`) and is present only as `false` when the skill cannot be invoked
manually. It does not gate the settings-only Skill toggle routes described
below. `modelInvocable` is independent: `false`
means the skill remains manually available but is hidden from model invocation.
`installedPath` is the existing absolute path to the skill's `SKILL.md`; the
daemon returns it as stored without separately resolving symlinks or
canonicalizing it. Current daemons emit it for every skill, while clients must
tolerate its absence from older v1 daemons. Skill bodies, hooks, `skillRoot`,
and other skill configuration remain excluded. `errors` is omitted when
discovery succeeds.

For extension-owned skills, `extensionName` is the canonical manifest name and
is safe to use as the owner identity. `extensionDisplayName` is an optional,
localized presentation value and may be non-unique. New clients should display
`extensionDisplayName ?? extensionName`; older daemons omit the display field.

Repeated reads are served from the last committed workspace snapshot,
periodically revalidated against the child's in-memory cache. Steady-state reads
do not scan skill directories or reparse `SKILL.md` files; cold daemon-local
fallback can enumerate from disk. The child does verify
that its extension sources are unchanged — one `readdir` of the extensions
directory plus a `stat` per entry, the enablement file, and the store's
activation state — and refreshes only when they moved, so an extension
installed or toggled outside the daemon is picked up by revalidation and appears
on a subsequent read after that revalidation publishes. A warm read always
returns the retained observation, even when it starts background work.
Safe and bare mode skip the check, matching their exclusion of extensions.

### `GET /workspace/providers`

```json
{
  "v": 1,
  "workspaceCwd": "/canonical/path",
  "initialized": true,
  "current": { "authType": "qwen", "modelId": "qwen3(qwen)" },
  "providers": [
    {
      "kind": "model_provider",
      "status": "ok",
      "authType": "qwen",
      "current": true,
      "models": [
        {
          "modelId": "qwen3(qwen)",
          "baseModelId": "qwen3",
          "name": "Qwen 3",
          "description": null,
          "contextLimit": 4096,
          "isCurrent": true,
          "isRuntime": false
        }
      ]
    }
  ]
}
```

Models are grouped by auth type. Provider connection diagnostics live on
`/workspace/preflight`'s `providers` cell; environment preflight lives on
`/workspace/preflight` and `/workspace/env` (below). `errors` is omitted
when snapshot construction succeeds.

### `GET /workspace/env`

Reports the daemon process's runtime, platform, sandbox, proxy, and the
**presence** of whitelisted secret environment variables. Always answers
from `process.*` state — the daemon never spawns an ACP child to serve
this route, and the response is identical whether ACP is up or idle. The
`acpChannelLive` field is informational only.

```json
{
  "v": 1,
  "workspaceCwd": "/canonical/path",
  "initialized": true,
  "acpChannelLive": false,
  "cells": [
    { "kind": "runtime", "name": "node", "status": "ok", "value": "22.4.0" },
    { "kind": "platform", "name": "darwin", "status": "ok", "value": "arm64" },
    {
      "kind": "sandbox",
      "name": "SANDBOX",
      "status": "disabled",
      "present": false
    },
    {
      "kind": "proxy",
      "name": "HTTPS_PROXY",
      "status": "ok",
      "present": true,
      "value": "proxy.internal:1080"
    },
    {
      "kind": "proxy",
      "name": "NO_PROXY",
      "status": "disabled",
      "present": false
    },
    {
      "kind": "env_var",
      "name": "OPENAI_API_KEY",
      "status": "ok",
      "present": true
    },
    {
      "kind": "env_var",
      "name": "ANTHROPIC_BASE_URL",
      "status": "disabled",
      "present": false
    }
  ]
}
```

Cell shape:

```ts
type DaemonEnvKind =
  | 'runtime' // name: 'node' | 'bun' | 'unknown'; value: process.versions.node
  | 'platform' // name: process.platform; value: process.arch
  | 'sandbox' // name: 'SANDBOX' | 'SEATBELT_PROFILE'; value optional
  | 'proxy' // name: HTTP_PROXY | HTTPS_PROXY | NO_PROXY | ALL_PROXY; value: redacted host
  | 'env_var'; // presence-only; value field is ALWAYS omitted

interface DaemonEnvCell extends DaemonStatusCell {
  kind: DaemonEnvKind;
  name: string;
  present?: boolean;
  value?: string;
}
```

**Redaction policy.** `kind: 'env_var'` cells never include a `value`
field; clients see `present: boolean` only. `kind: 'proxy'` cells run the
raw env value through credential redaction (`redactProxyCredentials`) and
then through `URL` parsing so the wire only carries `host:port`. `NO_PROXY`
is passed through redaction verbatim because it is a host list rather than
a URL. The whitelist of enumerated secret env vars currently includes
`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`,
`DASHSCOPE_API_KEY`, `OPENROUTER_API_KEY`, and `QWEN_SERVER_TOKEN`. Other
env vars are not enumerated, so accidentally-set secrets stay invisible.

### `GET /workspace/preflight`

Reports daemon readiness checks. **Daemon-level cells** (`node_version`,
`cli_entry`, `workspace_dir`, `ripgrep`, `git`, `npm`) are always
populated from `process.*` and `node:fs`. **ACP-level cells** (`auth`,
`mcp_discovery`, `skills`, `providers`, `tool_registry`, `egress`)
require a live ACP child — when the daemon is idle they emit
`status: 'not_started'` placeholders. The route never spawns ACP solely
to populate cells; the corresponding cells fall back to `not_started`.

Idle response (no ACP child):

```json
{
  "v": 1,
  "workspaceCwd": "/canonical/path",
  "initialized": true,
  "acpChannelLive": false,
  "cells": [
    {
      "kind": "node_version",
      "status": "ok",
      "locality": "daemon",
      "detail": { "version": "22.4.0", "required": ">=22" }
    },
    {
      "kind": "cli_entry",
      "status": "ok",
      "locality": "daemon",
      "detail": { "path": "/usr/local/bin/qwen", "source": "process.argv[1]" }
    },
    {
      "kind": "workspace_dir",
      "status": "ok",
      "locality": "daemon",
      "detail": { "path": "/canonical/path" }
    },
    { "kind": "ripgrep", "status": "ok", "locality": "daemon" },
    {
      "kind": "git",
      "status": "ok",
      "locality": "daemon",
      "detail": { "version": "2.45.0" }
    },
    {
      "kind": "npm",
      "status": "ok",
      "locality": "daemon",
      "detail": { "version": "10.7.0" }
    },
    {
      "kind": "auth",
      "status": "not_started",
      "locality": "acp",
      "hint": "spawn a session to populate"
    },
    {
      "kind": "mcp_discovery",
      "status": "not_started",
      "locality": "acp",
      "hint": "spawn a session to populate"
    },
    {
      "kind": "skills",
      "status": "not_started",
      "locality": "acp",
      "hint": "spawn a session to populate"
    },
    {
      "kind": "providers",
      "status": "not_started",
      "locality": "acp",
      "hint": "spawn a session to populate"
    },
    {
      "kind": "tool_registry",
      "status": "not_started",
      "locality": "acp",
      "hint": "spawn a session to populate"
    },
    {
      "kind": "egress",
      "status": "not_started",
      "locality": "acp",
      "hint": "egress probing lands in PR 14 (#4175)"
    }
  ]
}
```

Cell shape:

```ts
type DaemonPreflightKind =
  | 'node_version'
  | 'cli_entry'
  | 'workspace_dir'
  | 'ripgrep'
  | 'git'
  | 'npm'
  | 'auth'
  | 'mcp_discovery'
  | 'skills'
  | 'providers'
  | 'tool_registry'
  | 'egress';

interface DaemonPreflightCell extends DaemonStatusCell {
  kind: DaemonPreflightKind;
  locality: 'daemon' | 'acp';
  detail?: Record<string, unknown>;
}
```

`errorKind` semantics:

- `missing_binary` — Node version below required, a missing or non-file CLI
  entry, or ripgrep / git / npm not on PATH (warnings for optional binaries).
- `missing_file` — missing or invalid workspace directory, a missing or
  unreadable skill file, or permission denied (`EACCES` or `EPERM`) while
  inspecting the CLI entry. Other unclassified CLI entry inspection errors
  retain the filesystem message and omit `errorKind` and the installation hint.
- `parse_error` — `SKILL.md` parse failure, malformed config JSON.
- `auth_env_error` — `validateAuthMethod` returned a non-null failure
  string, or a `ModelConfigError` subclass propagated from provider
  resolution.
- `init_timeout` — `withTimeout` reject in the bridge (an actual timeout
  while waiting on an ACP roundtrip). Recognized via the
  `BridgeTimeoutError` typed class. Note: a transient `mcp_discovery`
  `warning` cell with `connecting > 0` does NOT carry this kind — that's
  a normal handshake-in-progress state, distinct from a real timeout.
- `restore_timeout` — a session load or resume exceeded the dedicated restore
  budget. The REST response is `504` and is retryable; it is distinct from
  child initialization and from the bounded replay-window limits.
- `protocol_error` — ACP `extMethod` rejected because the channel closed
  mid-request, or because tool registry was unexpectedly absent.
- `blocked_egress` — reserved for PR 14 (#4175). PR 13 leaves the
  `egress` cell as `status: 'not_started'`.

If the bridge fails to reach the ACP child while serving a preflight
request (e.g. a mid-request channel close), the envelope's `errors` array
carries a single `ServeStatusCell` describing the failure and the cells
fall back to `not_started` ACP placeholders. Daemon-level cells are still
returned.

### `GET /workspace/tools`

Return the tool catalog reported by the primary workspace's ACP child. This is
a legacy primary-workspace route: it has no workspace selector and must not be
used to infer the tools of a non-primary runtime.

```json
{
  "v": 1,
  "workspaceCwd": "/canonical/path",
  "initialized": true,
  "acpChannelLive": true,
  "tools": [
    {
      "name": "ReadFile",
      "displayName": "Read",
      "description": "Read a file",
      "enabled": true
    }
  ]
}
```

When no ACP child is live, the route still returns `200` with
`acpChannelLive: false`, an empty `tools` array, and a `not_started` entry in
the optional `errors` array. Unexpected bridge failures use the standard `500`
bridge error response. The TypeScript SDK method is `workspaceTools()`; there
is no dedicated capability tag, so clients that support older daemons should
treat `404` as unsupported.

### `GET /workspaces/:workspace/github/prs/:number/discussion-summary`

On-demand, read-only pull request discussion summary for a selected trusted
workspace runtime (`workspace_github_pr_discussion_summary`, `selected-runtime`).
Fetches a single bounded GraphQL window through the host `gh` CLI (zero
background polling) and returns a structured, size-bounded summary of the
latest trusted sandboxed verification report among the newest 20 PR comments,
unresolved non-`PENDING` inline review threads within the newest 50 threads,
and recent top-level comments and submitted review bodies.

Query parameters (all optional):

- `cwd` — session-managed git working directory within the selected runtime.
- `sessionId` — session identifier that the supplied `cwd` must belong to;
  ignored when `cwd` is absent.
- `repo` — explicit `[host/]owner/repo` slug when the PR lives in another
  repository or configured Enterprise host; explicit hosts must pass the
  workspace's allowed GitHub host gate before `gh` is invoked.
- `refresh` — pass `1` or `true` to bypass the 30-second per-key TTL cache and
  force a fresh host `gh` query.

Unknown, removed, untrusted (`403 untrusted_workspace`), or draining/stopped
runtimes fail closed and never fall back to the primary runtime. Returns `200`
with `available: false` outside a git repository (when no `repo` is supplied),
`400 parse_error` for invalid parameters or disallowed hosts, `400
workspace_mismatch` for an unresolvable workspace selector, `400 invalid_cwd`
(body `{error, message}`, no `errorKind`) for a cwd outside the resolved
workspace, `503 workspace_runtime_unavailable` for a registered-but-inactive
runtime, `404 github_pr_not_found` when the pull request itself does not exist (a repository-level GraphQL `NOT_FOUND` is a `502` carrying the sanitized upstream message instead), and `502`
(`github_cli_unavailable` or sanitized `github_pr_discussion_failed`) on host
CLI or GraphQL failures. Responses carry `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff`. The TypeScript SDK method is
`WorkspaceDaemonClient.getGitHubPullRequestDiscussionSummary`.

### Workspace file routes

Legacy file routes resolve paths through the primary workspace; `/workspaces/:workspace/...` routes resolve paths through the selected runtime's workspace. Responses use
workspace-relative paths, with one exception: for a trusted local workspace,
a path inside a configured extra directory (merged
`context.includeDirectories`) returns its absolute canonical path, since an
extra directory has no workspace-relative spelling a client could derive. No other absolute filesystem
path is returned for normal success cases. Successful file responses include:

```http
Cache-Control: no-store
X-Content-Type-Options: nosniff
```

Filesystem errors use this JSON shape:

```json
{
  "errorKind": "hash_mismatch",
  "error": "expected sha256:..., found sha256:...",
  "hint": "re-read the file and retry with the latest hash",
  "status": 409
}
```

`errorKind` values include `path_outside_workspace`, `symlink_escape`,
`path_not_found`, `binary_file`, `file_too_large`, `untrusted_workspace`,
`permission_denied`, `parse_error`, `hash_mismatch`,
`file_already_exists`, `text_not_found`, and `ambiguous_text_match`.

#### `GET /file`

Reads a text file. Query params: `path` (required), `maxBytes`, `line`, `limit`,
and `cursor`. The daemon rejects binary files. Files above the 256 KiB
full-snapshot
cap require at least one explicit window argument (`line`, `limit`, or
`maxBytes`); a request with none of them remains `file_too_large`. Such a
window is streamed, and its returned UTF-8 content stays capped at 256 KiB.
`maxBytes` always applies to the UTF-8 response bytes after decoding, including
when the source uses another supported encoding within the full-snapshot cap.

Line offsets are resolved by scanning from the start of the file, so a window
is also refused with `file_too_large` when reaching it would read more than
8 MiB (`MAX_TEXT_SCAN_BYTES`). Use `GET /file/bytes` to reach a deeper offset
directly. Large text in an encoding the route cannot decode returns
`binary_file`, not `file_too_large` — retrying with a smaller window cannot
help, and `readBytes` is the same remedy that already applies to binary.

For files within the full-snapshot cap, the response includes `hash`, a SHA-256
digest over the raw on-disk bytes for the whole file, even when `line`, `limit`,
or `maxBytes` returned a slice. Large partial windows omit `hash`, retain the
complete `sizeBytes`, set `truncated: true`, and return
`originalLineCount: null` when the stream stops before EOF.

##### Paging with `cursor`

Requires the `workspace_file_read_cursor` capability. A response that has more
to give returns `hasMore: true` and, when a file byte offset is derivable, a
`nextCursor` token. Passing it back as `cursor` resumes in O(1), where a deep
`line` offset costs a scan from byte 0 and is refused past 8 MiB.

```
GET /file?path=big.log&limit=500          → { content, nextCursor, hasMore: true }
GET /file?path=big.log&limit=500&cursor=… → next page
```

`cursor` and `line` are mutually exclusive (`parse_error`) — both name a
starting point. A malformed or over-long cursor is `parse_error`; a cursor
whose file has been replaced or truncated is `hash_mismatch` (409). Appending
does **not** invalidate an outstanding cursor, which is the case the feature
exists for.

`content` omits the terminating newline of its last line, as every other read
does, so a client reassembling pages joins them with `\n`. `hasMore` is not a
restatement of `nextCursor`: a small non-UTF-8 file read with a `limit` has
more content but no derivable byte offset, so it reports `hasMore: true` with
`nextCursor: null`. The cursor is also null when the byte cap cuts the current
line, because resuming from that offset would return a partial line. For many
short lines, lower `limit` until the page ends before the byte cap and returns
a cursor. For a single oversized line, request the following line explicitly
(for example, `line=2` when starting at line 1), then continue with cursors;
use `GET /file/bytes` when the complete oversized line is required.

```json
{
  "kind": "file",
  "path": "src/index.ts",
  "content": "export {};\n",
  "encoding": "utf-8",
  "bom": false,
  "lineEnding": "lf",
  "sizeBytes": 11,
  "returnedBytes": 11,
  "truncated": false,
  "hash": "sha256:...",
  "matchedIgnore": null,
  "originalLineCount": null
}
```

#### `GET /file/bytes`

Reads raw bytes from a file without decoding. Query params: `path` (required),
`offset` (default `0`), and `maxBytes` (default `65536`, max `262144`). This
route supports bounded windows on large binary files without slurping the whole
file. The response includes `hash` only when the returned window covers the
entire file.

```json
{
  "kind": "file_bytes",
  "path": "assets/logo.png",
  "offset": 0,
  "sizeBytes": 3912,
  "returnedBytes": 3912,
  "truncated": false,
  "contentBase64": "...",
  "hash": "sha256:..."
}
```

#### `GET /stat`

Return metadata for one primary-workspace path, or an absolute path
inside a configured extra directory of a trusted local workspace. Query
parameter `path` is
required.

```json
{
  "kind": "stat",
  "path": "src/index.ts",
  "type": "file",
  "sizeBytes": 128,
  "modifiedMs": 1700000000123
}
```

`type` is `file`, `directory`, `symlink`, or `other`. The route uses the
workspace file boundary and the common filesystem error envelope described
above. The TypeScript SDK method is `fileStat()`.

#### `GET /list`

List one primary-workspace directory, or an absolute path inside a
configured extra directory of a trusted local workspace. Query parameter
`path` is required;
`includeIgnored=1` (or `true`) includes entries matched by ignore rules. The
response is capped at 2,000 entries and sets `truncated: true` when more exist.

```json
{
  "kind": "list",
  "path": ".",
  "entries": [{ "name": "src", "kind": "directory", "ignored": false }],
  "truncated": false,
  "matchedIgnore": null
}
```

Each entry's `kind` is `file`, `directory`, `symlink`, or `other`. The
TypeScript SDK method is `dirList()`.

#### `GET /glob`

Match paths inside the primary workspace, or inside a configured extra
directory named through `cwd`. Query parameter `pattern` is
required and must be workspace-relative. Optional `cwd` narrows the search
and may name a configured extra directory of a trusted local workspace by
absolute path, `includeIgnored=1` (or `true`)
includes ignored paths, and `maxResults` is an integer from 1 to 50,000
(default 5,000).

```json
{
  "kind": "glob",
  "pattern": "**/*.ts",
  "cwd": "",
  "matches": ["src/index.ts"],
  "count": 1,
  "truncated": false,
  "durationMs": 4
}
```

Matches are workspace-relative, except matches outside the primary
workspace under an extra-directory `cwd`, which return absolute canonical
POSIX paths; matches inside the primary stay workspace-relative even when
`cwd` is an extra root that contains it. A pattern that reaches a
configured extra directory through a symlink in the primary workspace
(for example `notes-link/*.md` or `{notes-link,api}/*.md`) is likewise
served, with or without an explicit `cwd` naming the primary root, and
those matches return absolute canonical POSIX paths. Omitting `cwd`
still walks only the primary root; the extra directories themselves are
searched only when named through `cwd`. Invalid query values return
`400`; workspace
trust, containment, missing-path, and unexpected failures use the common
filesystem error envelope. The TypeScript SDK method is `glob()`.

#### `POST /file/write`

Creates or replaces a text file. This is a strict mutation route: a token-less
trusted-loopback primary request is authorized. A token-less primary request
that reaches the gate without trusted-loopback authority returns
`401 { "code": "token_required" }`. Configured-token and Local Control
credential failures are rejected earlier with plain `401 Unauthorized`; with
`--require-auth`, the global bearer middleware rejects unauthenticated requests
before the route runs.

Body:

```json
{
  "path": "src/new.ts",
  "content": "export const value = 1;\n",
  "mode": "create"
}
```

```json
{
  "path": "src/existing.ts",
  "content": "export const value = 2;\n",
  "mode": "replace",
  "expectedHash": "sha256:..."
}
```

`mode` must be `create` or `replace`. `create` never overwrites an existing
file (`409 file_already_exists`). `replace` requires `expectedHash`; missing or
malformed hashes are `400 parse_error`, and stale hashes are
`409 hash_mismatch`. `expectedHash` is `sha256:` plus 64 lowercase hex
characters, computed over raw on-disk bytes.

`bom`, `encoding`, and `lineEnding` may be supplied. Replacement preserves the
existing file's encoding profile by default; explicit fields override it.
Binary writes are out of scope.

The daemon writes to a random temp file in the target directory, fsyncs where
supported, re-checks the current hash immediately before `rename()`, then
renames into place. This prevents partial-file observation and serializes
daemon-originated writes to the same file, but it is not a cross-process
kernel compare-and-swap: an external editor can still race in the tiny window
between final hash check and rename.

```json
{
  "kind": "file_write",
  "path": "src/existing.ts",
  "mode": "replace",
  "created": false,
  "sizeBytes": 24,
  "hash": "sha256:...",
  "encoding": "utf-8",
  "bom": false,
  "lineEnding": "lf",
  "matchedIgnore": null
}
```

#### `POST /file/edit`

Applies one exact text replacement to an existing text file. This is also a
strict mutation route and requires `expectedHash`.

```json
{
  "path": "src/config.ts",
  "oldText": "timeout: 30000",
  "newText": "timeout: 60000",
  "expectedHash": "sha256:..."
}
```

`oldText` must be non-empty and occur exactly once. No match returns
`422 text_not_found`; multiple matches return `422 ambiguous_text_match`.
The route preserves encoding, BOM, and line endings, and re-checks
`expectedHash` immediately before the atomic rename.

Explicit writes/edits to ignored paths are allowed because the authenticated
caller named the path. Success responses and audit events include
`matchedIgnore: "file" | "directory" | null`.

```json
{
  "kind": "file_edit",
  "path": "src/config.ts",
  "replacements": 1,
  "sizeBytes": 128,
  "hash": "sha256:...",
  "encoding": "utf-8",
  "bom": false,
  "lineEnding": "lf",
  "matchedIgnore": null
}
```

#### `POST /workspaces/:workspace/directory/create`

Requires `workspace_qualified_rest_core` and `workspace_directory_create`, strict
mutation authority, and a trusted active local workspace. Body:

```json
{ "path": "src/new-folder" }
```

The parent must exist. Creation is exclusive: an existing file or directory
returns `409 file_already_exists`; a final symlink returns `400 symlink_escape`.
Success is `201 { "kind": "directory_create", "path": "src/new-folder" }`.
The SDK method is
`WorkspaceDaemonClient.createWorkspaceDirectory(path, clientId?)`.

#### `POST /workspaces/:workspace/directory/delete`

Requires `workspace_qualified_rest_core` and `workspace_directory_delete` under
the same strict mutation and trusted local-runtime policy. Body:

```json
{ "path": "src/old-folder" }
```

Deletes an empty or nonempty directory recursively. Workspace roots, regular
files, and final symlinks are rejected; nested symlink entries are removed
without following their targets. A missing target returns `404 path_not_found`.
Success is `200 { "kind": "directory_delete", "path": "src/old-folder" }`.
The SDK method is
`WorkspaceDaemonClient.deleteWorkspaceDirectory(path, clientId?)`.

Both directory routes preserve the lexical final name while resolving its
parent inside the selected workspace. Paths must not end in a separator;
suspicious path patterns return `400 path_outside_workspace`, while malformed
leaf shapes return `400 parse_error`. Unsupported custom factories return `422`;
SSH workspaces are rejected by the SSH boundary with `501`. Unknown,
unavailable, removed, or untrusted owners never fall back to primary.

Deletion is permanent and failures may leave partial removal. A concurrent
writer can cause `ENOTEMPTY`, returned as `503 io_error`; retry the same
operation after the writer stops. Per-path locks do not serialize a directory
against every child write, and external directory replacement cannot be made
atomic by portable path-based checks. Explicit ignored-directory mutations are
allowed and audit events annotate `matchedIgnore` when applicable; creation
records `sizeBytes: 0`.

### `GET /session/:id/context`

```json
{
  "v": 1,
  "sessionId": "<sid>",
  "workspaceCwd": "/canonical/path",
  "state": {
    "models": {},
    "modes": {},
    "configOptions": []
  }
}
```

For a top-level session, `state` mirrors the same ACP
model/mode/config-option shapes used by `POST /session`,
`POST /session/:id/load`, and `POST /session/:id/resume`. A
`subagent.`-prefixed virtual session id resolves against its parent runtime
and returns an empty `state` object.

### `GET /session/:id/supported-commands`

```json
{
  "v": 1,
  "sessionId": "<sid>",
  "availableCommands": [
    {
      "name": "init",
      "description": "Initialize the project",
      "input": null,
      "_meta": { "source": "builtin" }
    }
  ],
  "availableSkills": ["review"]
}
```

`availableCommands` is the same command snapshot used by the
`available_commands_update` SSE notification. `availableSkills` lists skill
names only; clients must not expect skill bodies or paths over this route.

### `GET /session/:id/tasks`

```json
{
  "v": 1,
  "sessionId": "<sid>",
  "now": 1700000000000,
  "tasks": [
    {
      "kind": "agent",
      "id": "agent-1",
      "label": "reviewer: check failure",
      "description": "check failure",
      "status": "running",
      "startTime": 1699999999000,
      "runtimeMs": 1000,
      "outputFile": "/tmp/agent-1.jsonl",
      "isBackgrounded": true,
      "isIdle": false,
      "subagentType": "reviewer"
    },
    {
      "kind": "agent",
      "id": "agent-2",
      "label": "general-purpose: run the failing test",
      "description": "run the failing test",
      "status": "running",
      "startTime": 1699999999500,
      "runtimeMs": 500,
      "outputFile": "/tmp/agent-2.jsonl",
      "isBackgrounded": false,
      "isIdle": false,
      "subagentType": "general-purpose",
      "parentAgentId": "agent-1",
      "parentName": "reviewer",
      "depth": 1
    }
  ],
  "scheduledTasks": []
}
```

This route is a read-only out-of-band snapshot. Both `GET /session/:id/tasks`
and `GET /session/:id/stats` emit deterministic weak `ETag` validators with
`Cache-Control: private, no-cache` and return `304 Not Modified` on matching
`If-None-Match`. The tasks validator ignores `now` and includes `runtimeMs`
for entries in `tasks`. For entries in `subSessions` without an `endTime`,
it excludes `runtimeMs`, so elapsed time alone does not invalidate the cached
response. The stats validator ignores `durationMs`. The tasks request is independent of a
prompt and can be queried while the session is streaming. Agent, shell, and
monitor registry entries contain only whitelisted metadata; controllers,
timers, offsets, pending messages, and raw registry objects are never
exposed.

Shell entries report `isBackgrounded` because the registry can also contain
foreground commands. Agent entries report `isIdle` because a teammate waiting
for input can still have `status: "running"`. Older daemons can omit these
fields. A session-wide activity flag cannot establish the activity of an
individual task.

A response from this daemon always has a `scheduledTasks` array, including
when it is empty. The absence of this optional field means an older daemon
does not support the projection: clients must not treat such an omission as
an authoritative empty snapshot or as evidence of cancellation. Each entry
carries `id`, `source` (`"cron"` for a session-only `cron_create` job or
`"wakeup"` for a pending self-paced
`loop_wakeup`), `cronExpr`, `prompt`, `recurring`, `createdAt`, `expiresAt`,
`lastFiredAt`, `nextRunAt`, optional `gate`, and `enabled` (`false` when the
owning session's scheduler is disabled; omitted only in older snapshots).
`prompt` is the task's literal user/model prompt text, and `gate`, when
present, is its optional shell command. The scheduler also derives fire times
from its cron expression, creation/firing history, and optional jitter. These
public schedule fields are separate from internal registry implementation
objects, and trigger expiry or stop reasons are not part of this snapshot.
These entries never appear in the ordinary background `tasks` array. Durable tasks created through
`/scheduled-tasks` are excluded and remain owned by that CRUD surface.
`POST /session/:id/tasks/:taskId/cancel` accepts `kind: "cron"` only for these
session-owned entries; an optional `source: "cron" | "wakeup"` selects the
exact entry when those two kinds share an id. Omitting `source` preserves
legacy cancellation for a unique candidate, but multiple session-only
candidates return `{ "cancelled": false, "reason": "ambiguous" }` without
deleting either one. A durable task must be disabled or deleted through its
workspace-scoped scheduled-task route instead. As with the snapshot itself,
cancellation resolves the live-session owner and returns
`{ "cancelled": false }` without mutating another runtime or primary session
when the task is unknown, already gone, durable, or the session's cron feature
is unavailable. `reason: "disabled"` refers to that feature switch, not the
per-entry `enabled` projection. An exposed scheduler-disabled entry can still
be explicitly stopped; removing that entry does not enable it to fire again.

Agent tasks spawned by another sub-agent (nested sub-agents, bounded by
`maxSubagentDepth`) carry three optional lineage fields: `parentAgentId` (the
spawning agent task's `id`), `parentName` (the spawning agent's
`subagentType`, captured at registration so it survives the parent's eviction
from the registry), and `depth` (0-based launch depth; 0 = spawned by the
top-level session). Agents launched by the top-level session omit
`parentAgentId` and `parentName`; clients should treat all three fields as
optional and fall back to a flat list when they are absent.

Monitor tasks may carry optional `cwd`, `maxEvents`, `idleTimeoutMs`, and a
bounded `recentEvents` ring (`{ at, line }[]`, at most 50 sanitized entries).
Running monitors include `recentEvents` in the default snapshot once their
bounded ring buffer (capped at 50 events and 8 KiB aggregate UTF-8 text) is
non-empty; settled monitors omit it unless the request passes
`?includeMonitorEvents=true` (ACP `_qwen/session/tasks` parameter
`includeMonitorEvents`) so a client with an open monitor detail panel can still
inspect the final buffered events without re-sending settled rings on every
list poll.

With `?includeSubSessions=true` (capability `session_sub_session_send`), the
response also carries `subSessions`: the `sent` launches the daemon reports
back to this session, from `POST /session/:id/sub-sessions` or from the
model's `create_sub_session`, and the model's `first-turn` launches and
plain `sent` launches that report nothing back (scheduled-task runs are not
listed). A `first-turn` record can stay `running` after the tool's
five-minute wait, until the target's turn ends or the observation limit
expires.
Each is `{ kind: "session", id, sessionId,
workspaceCwd, label, status, startTime, endTime?, runtimeMs, byPerson,
waitingForInput, lostContact? }`, where `id` is the completion's task id,
`sessionId` and `workspaceCwd` name the target, and `status` changes from
`running` to `completed`, `failed`, or `cancelled`. A 30-minute observation
timeout produces `failed`, and pauses while `waitingForInput` indicates a
pending permission request or question in the target. A first-turn
observation timeout, incomplete stream, or observation-subscription failure
sets `failed` with `lostContact: true`, leaving the final status unknown
unless the foreground first-turn wait already confirmed the outcome or a
dispatch failure; a sent drain that loses contact also settles with
`lostContact: true`. The daemon keeps records in
memory and refuses another reported send while 20 are active. `first-turn`
and plain `sent` records count apart and never refuse a launch: past 20
running, such a launch runs unlisted. Settled records are dropped, oldest first,
once a caller has more than 20. A restart forgets them. When one starts, settles, or starts or stops
waiting the daemon publishes `sub_session_task_changed` with `{ sessionId }` (the caller) on
every session in the caller's workspace; clients filter by `sessionId` and
re-read this route.

### `GET /session/:id/tasks/:taskId/runtime`

On-demand detail for one shell task. `GET /session/:id/tasks` carries task
lifecycle metadata (plus bounded `recentEvents` rings for monitors as noted
above), without reading shell output files or probing shell process trees; this
route reads the captured output file and probes the process tree, so an open
shell detail panel asks for it separately.

The ACP method is `_qwen/session/task_runtime`, with `sessionId` and `taskId`
parameters and an optional positive integer `tailBytes` (HTTP query
`?tailBytes=`). Invalid `tailBytes` values return HTTP 400 or ACP
`INVALID_PARAMS` naming `tailBytes`. Both transports resolve the live session
owner; ACP also requires the connection to own the session.

The path's `taskId` is resolved against the session's own shell registry;
callers never pass a file path. When a completed, failed, or cancelled shell
has been evicted past the in-memory retention cap (32 terminal shells), the
live session owner falls back to reading that session's on-disk terminal
`.status` sidecar and `.output` file inside the session's `background-shells`
directory (refusing symlinks, FIFOs, path traversal, oversized files, and
orphaned `running` sidecars).

Live running shell (in-memory registry hit; `task` is omitted and `memoryBytes`
is sampled only while running):

```json
{
  "v": 1,
  "sessionId": "<sid>",
  "taskId": "bg_0123abcd",
  "runtime": {
    "memoryBytes": 104857600,
    "processState": "R",
    "cpuTimeMs": 14250,
    "childProcesses": [
      {
        "pid": 4012,
        "command": "node gh-pr-watch.mjs 20309",
        "state": "R"
      }
    ],
    "childProcessCount": 1,
    "processSampledAt": 1700000001200,
    "outputRedirectedTarget": "/tmp/watch.log",
    "outputBytes": 65536,
    "outputModifiedAt": 1700000000000,
    "outputAgeMs": 1200,
    "outputTail": "ready in 120ms\n",
    "outputTailTruncated": true
  }
}
```

Evicted terminal shell (reconstructed from the session's on-disk `.status` and
`.output` sidecars; `memoryBytes` is never present and `task` carries the
reconstructed `ServeSessionShellTaskStatus`):

```json
{
  "v": 1,
  "sessionId": "<sid>",
  "taskId": "bg_0123abcd",
  "runtime": {
    "outputBytes": 65536,
    "outputModifiedAt": 1700000000000,
    "outputTail": "ready in 120ms\n",
    "outputTailTruncated": true
  },
  "task": {
    "kind": "shell",
    "id": "bg_0123abcd",
    "label": "Capture review-pr completion (stage 1)",
    "description": "Capture review-pr completion (stage 1)",
    "status": "completed",
    "startTime": 1700000000000,
    "endTime": 1700000600000,
    "runtimeMs": 600000,
    "outputFile": "/tmp/.../shell-bg_0123abcd.output",
    "command": "sleep 590 && gh run view ...",
    "cwd": "/workspace",
    "exitCode": 0,
    "toolUseId": "call_stage1"
  }
}
```

For a failed shell, both the live task and the reconstructed terminal task can include the observed `exitCode` and `signal` (a signal name or number). A signal alone does not mean a user requested cancellation. Either field can be absent, for example when the process failed to start.

When the shell is found in the in-memory registry, `runtime` is populated and
`task` is omitted (the live snapshot already carries it). When the shell was
evicted from memory and its terminal on-disk sidecar resolves for this live
session, `runtime` is populated without `memoryBytes` and optional `task`
carries the reconstructed `ServeSessionShellTaskStatus` so detail panels can
render evicted tasks without widening `GET /session/:id/tasks`. `runtime` is
`null` (and `task` is omitted) when the task is unknown, has no valid terminal
sidecar on disk, or is not a shell task. `memoryBytes` is the resident set of
the shell's process tree, sampled only while the task is running; shared pages
are counted once per process, and a container sandbox may expose only the
wrapper process. `processState` is a normalized active-state code (`R`, `S`,
`D`, `T`, `Z`) chosen across the process tree; `cpuTimeMs` is cumulative
process-tree CPU time; `childProcesses` is a bounded summary (at most five
descendants) while `childProcessCount` reports the total descendant count.
Process-tree samples are cached for a short minimum interval (with in-flight
single-flight deduplication) so repeated read-only polls (for example detail
polling plus a download click) do not respawn the OS probe; `processSampledAt`
reports the epoch ms when the process sample was collected so clients can
distinguish fresh CPU samples from cached ones. `outputAgeMs` is the age of
the captured file at sample time so clients do not compare browser and daemon
clocks. `outputRedirectedTarget`
is a purely static heuristic hint derived from the command string (it never
opens or reads the target path), and `outputTail` is capped at the same 8 KiB
limit used by the completion notification unless `?tailBytes=<positive-int>`
(`tailBytes` in ACP) asks for more; requests are clamped to 64 KiB and
`outputTailTruncated` marks a tail that starts mid-file. `outputError` is set
when the file cannot be read; fields from a part that did succeed may still be
present.

### `POST /session/:id/tasks/:taskId/workflow-action`

Controls a workflow run, or starts a new one. The ACP method is
`_qwen/session/tasks/workflow_action`.

```json
{
  "action": "run-script",
  "script": "export const meta = { name: 'daily-audit', description: 'Audits yesterday' }\nreturn await agent(args.question)",
  "args": { "question": "which tables grew?" },
  "sourceRef": { "id": "definition-7", "revision": "rev-3" }
}
```

What `taskId` names depends on the action:

| `action`                             | `taskId`                                                           | Starts a run           |
| ------------------------------------ | ------------------------------------------------------------------ | ---------------------- |
| `pause`, `resume`, `retry`, `rerun`  | the run id                                                         | `retry` and `rerun` do |
| `delete-history`                     | the run id                                                         | no                     |
| `run-saved`, `run-saved-with-budget` | the saved workflow's name, `<extension>:<name>` for an extension's | yes                    |
| `preview-run`, `save-run`            | the run id                                                         | no                     |
| `save-copy`                          | the name of the project copy to create                             | no                     |
| `run-script`                         | a start key the caller chooses                                     | yes                    |

Both saved starts and `run-script` accept `args` and `sourceRef`.
`args` binds any JSON value to the script's `args` global. The caller's
`sourceRef` (`{id, revision}`) is recorded on the run, its journal and its
snapshot. Only `run-script` requires the `script` source to execute.

`save-copy` takes the new copy's source in `script`. For a completed, unnamed
run owned by the session, `preview-run` returns
`{"changed": false, "preview": {"script": "...", "digest": "..."}}`.
`save-run` takes `capture` with that digest and the new name. Both save actions
create a new project workflow in a trusted folder and return
`{"changed": false, "exists": true}` on a name collision.

Use `run-saved-with-budget` only when the session advertises `runSavedBudget`.
It requires a nonempty `budget` object separate from `args`. Other actions
reject `budget`. The optional `maxAgents`, `concurrency` and `maxOutputTokens`
fields take positive safe integers and can only tighten host limits. Reaching
the reported output limit stops new dispatches. In-flight agents can overshoot.
Choose the optional `defaultModel` from the saved definition's
`preview.defaultModels` (note that scripts exceeding the 8 KB synchronous
preview limit omit `preview`, including preflight codes and `defaultModels`,
while runtime validation on launch remains authoritative).
It applies to calls that specify neither a model nor an agent type. The limits
and model selection expire after this run.

A retry or rerun replays the original run's own `args` and
`sourceRef` — that is what makes it the same run — so those fields are ignored
alongside the control actions.

A started run is session-owned: it runs in the background without an approval
prompt, and its completion reaches the session's completion channel. It is a
`retry`/`rerun` target afterwards like any other run.

`retry` and `rerun` also accept a run restored from history (`isHistorical` in
`GET /session/:id/tasks`), such as one a daemon restart interrupted: the run is
started again from its snapshot's script, `args` and `sourceRef`, and it
registers in, and reports its completion to, the session that sent the
action. A `retry` resumes the run's journal under the same run id and applies
to a `failed` run that no process is still running; a `rerun` starts a new run
id from any finished run. A history entry carrying `argsOmitted` was launched
with `args` too large to keep, so neither action applies to it. Neither does a
snapshot written before `args` were kept, which carries neither `argsOmitted`
nor `argsRecorded`: a run's journal is keyed from a hash of its `args`, so
restarting one whose `args` its history cannot name would replay nothing and
re-dispatch every agent. Both refusals are `workflow_args_unavailable`, and
`GET /session/:id/tasks` reports both as `argsUnavailable` on the entry, so a
client can withhold the two actions instead of discovering the refusal by
making the call. `argsOmitted` stays beside it as the reason, for a client
that wants to say which. The `args` themselves are never put on the wire.

`run-script` passes no definition name, so the run is labelled by the script's own
`export const meta` — a compiled script should declare one, or the run shows
only its id.

The response is `{"changed": true, "status": "running", "taskId": "<runId>"}`
for a started run, `{"changed": true, "status": "<status>"}` for a control
action that took effect, and `{"changed": false}` when nothing happened:
Workflow is unavailable for the session (disabled, bare mode, untrusted
folder), the workspace is untrusted, the saved workflow name is unknown, the
run id is unknown, or another start is already in flight under the same
`taskId`. Only overlapping starts are deduplicated: two concurrent
`run-script` calls under one `taskId` start one run. Once that start returns,
the key is released; submitting it again can start another run, even if the
first run is still active. The key does not provide retry idempotency after
a lost response.

A rejected parameter is a `400` (`-32602` over ACP), not a started run: an
unknown `action`, a `run-script` with no `script`, a `sourceRef` that is not
`{id, revision}` of non-empty strings, or a script rejected before launch
because of invalid syntax or a determinism violation. Workflow start input
errors carry `workflow_invalid_params` and retain the rejection message.

Four refusals come from the run's stored state rather than the request. Each
is `-32602` over ACP, carrying its `errorKind` and its `data.httpStatus`.
Three are a `409`; the fourth, `workflow_not_recorded`, is a `503`, because
nothing was started and the same call may simply be made again: a `retry`
records that the run is running again before it starts — that record is what
keeps another process from starting it a second time — and the record could
not be written.

| `code` / `errorKind`           | HTTP  | When                                                                                                                                                          | What to do                                                     |
| ------------------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `workflow_journal_unavailable` | `409` | a `retry` whose run has no journal on disk, or one that cannot be read                                                                                        | `rerun` it, which starts it from the beginning                 |
| `workflow_args_unavailable`    | `409` | a `retry` or `rerun` of a history entry marked `argsUnavailable`: its `args` were too large to keep, or its snapshot predates keeping them                    | start it again with `run-saved` or `run-script` and its `args` |
| `workflow_run_live_elsewhere`  | `409` | a `retry` of a run whose checkpoint records a process that has not been seen to exit — one still running, one on another machine, or one whose pid was reused | `rerun` it, which takes a new run id                           |
| `workflow_not_recorded`        | `503` | a `retry` whose record that the run is running again could not be written, so it did not start                                                                | make the same call again; the run is untouched                 |

`workflowToolFeatures` in `GET /session/:id/supported-commands` advertises
`runSavedArgs`, `runSavedBudget`, `saveCopy`, `captureRun`, `retryHistorical`
and `runScript`. Clients should offer each action or start input only when
the session advertises the corresponding feature. Untrusted folders, SSH
hosts, and execution sandboxes disable both `saveCopy` and `captureRun`; on
SSH and execution-sandbox hosts the workflow action method is refused by the
session method guard, and in an untrusted workspace the workflow action routes
answer `{"changed": false}` for every action. Clients must not call them
without the flag. `preview-run` and `save-run` require a bound client; a
missing client ID returns HTTP 403 (`client_id_required`). Only completed,
unnamed runs with a script owned by the session can have `captureAvailable` on
the task. `retryHistorical` is advisory: an older daemon that does not report
it answers a history `retry` or `rerun` with `{"changed": false}`, so offer
those controls for a history entry only when it is reported.
`workflowToolFeatures` also carries `nameOnly`, true when the session's model
may run named workflows only (`tools.workflowNameOnly`): the model's own
`script` and `scriptPath` calls are refused. This restriction does not apply
to user-initiated starts, including `run-script`.

### `GET /session/:id/lsp`

Returns structured per-session LSP status. Enable LSP for spawned agent sessions with `--experimental-lsp` or the user/system-scoped `tools.lspEnabled` setting. Each spawned session resolves the setting itself, so a host that builds its own argv (the Desktop client) can opt in without the daemon forwarding anything; the daemon reads the same setting when it decides whether a session may run on a paired managed engine host. Otherwise the route returns `enabled: false` with no servers.

```json
{
  "v": 1,
  "sessionId": "<sid>",
  "workspaceCwd": "/canonical/path",
  "enabled": true,
  "configuredServers": 1,
  "readyServers": 1,
  "failedServers": 0,
  "inProgressServers": 0,
  "notStartedServers": 0,
  "servers": [
    {
      "name": "typescript",
      "status": "READY",
      "languages": ["typescript", "javascript"],
      "transport": "stdio",
      "command": "typescript-language-server"
    }
  ]
}
```

`status` is one of `NOT_STARTED`, `IN_PROGRESS`, `READY`, or `FAILED`.
Optional `error` is present on failed servers when available. Disabled LSP
(including bare mode) returns HTTP 200 with `enabled: false`, zero counts, and
`servers: []`. LSP enabled with no configured servers returns `enabled: true`,
`configuredServers: 0`, and `servers: []`. If initialization fails before the
client exists, the response may include `initializationError`; if a live client
cannot provide a snapshot, the response includes `statusUnavailable: true`.

This route exposes only stable client-facing fields. It intentionally omits
debug internals such as process IDs, spawn args, stderr tails, root URIs, and
workspace-folder paths.

### `GET /session/:id/resources`

```json
{
  "v": 1,
  "sessionId": "<sid>",
  "workspaceCwd": "/canonical/session/path",
  "skills": {
    "v": 1,
    "workspaceCwd": "/canonical/session/path",
    "initialized": true,
    "skills": []
  },
  "mcp": {
    "v": 1,
    "workspaceCwd": "/canonical/session/path",
    "initialized": true,
    "discoveryState": "completed",
    "servers": []
  }
}
```

This live-session-owner route reads the selected session's Config through its
own ACP connection. It does not combine the process-global or workspace-level
status routes, initialize a cold runtime, attach a client, or fall back to the
primary workspace. Unknown and persisted-only sessions return the existing
`session_not_found` response.

The nested objects use the exact `GET /workspace/skills` and
`GET /workspace/mcp` status contracts. Their `workspaceCwd` fields identify
the Config that produced the snapshot and match the top-level value. Existing
redaction rules still apply: MCP credentials and headers, environment values,
Skill bodies, and raw settings never appear in the response. MCP
authentication, pool, workspace-budget, and workspace discovery-error
enrichments are absent because their backing state is workspace-owned or keyed
only by server name rather than by session. Status, discovery, and accounting
from the selected session's own MCP manager remain available.

### `GET /session/:id/generated-ui/state/:cardId` and `PUT /session/:id/generated-ui/state/:cardId`

Saved view state for one Generated UI card, advertised by
`generated_ui_state`. Both methods require a session-bound
`X-Qwen-Client-Id` and a card id matching `^gc_[A-Za-z0-9_-]{16,64}$`
(400 `invalid_card_id`). A missing client id returns 403; a malformed client
id, or one bound to another session, returns 400 `invalid_client_id`.

`GET` returns `{ "cardId", "revision", "value" }`; a card that was never saved
has `revision: 0` and `value: null`. `PUT` takes
`{ "baseRevision": <int>, "value": <JSON> }` and answers with an `outcome`:

| Status | Body                                            | Meaning                                               |
| ------ | ----------------------------------------------- | ----------------------------------------------------- |
| 200    | `{ outcome: "saved", cardId, revision }`        | Saved; `revision` is the new revision                 |
| 409    | `{ outcome: "stale", cardId, revision, value }` | `baseRevision` is not current; current state attached |
| 413    | `{ outcome: "too_large", cardId, limitBytes }`  | The serialized value exceeds 16 KiB                   |

Other failures carry a `code`: `invalid_state` (400), `state_card_limit` (409,
128 cards per session) and `state_unavailable` (503, the transcript could not
be read or written; never reported as empty state). Saving the current value
again returns `saved` without writing.

A rewind restores the retained value and its original revision. Each changed
save receives a revision greater than any previously saved revision in the
session transcript, including those from abandoned branches.

Both are live-session-owner routes: the read follows `GET` owner routing, the
write requires strict mutation and the session's bound workspace. They never
fall back to the primary workspace. State is stored in the session transcript
and follows its branch: a rewind past a save drops it and a fork copies the
saves on the copied branch. See
[the design](../design/generated-ui-view-state.md).

### Standalone session lifecycle (`standalone_sessions_v1`)

When `/capabilities.features` contains `standalone_sessions_v1`, the daemon exposes a process-global route family for top-level standalone sessions owned by its dedicated Conversations runtime. These routes never accept a workspace selector and never fall back to the primary workspace. Direct embeds that cannot construct the complete Conversations ownership, runtime, directory, lifecycle, and deletion-journal dependency graph omit both the feature and all routes below.

| Route                                            | Request                                                                                                                                                                              | Success                                                                                                                                        |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /standalone/sessions`                      | `{ "sessionId": "<UUID>", "modelServiceId"?: string, "startupConfig"?: { "modelServiceId": string, "reasoningEffort"?: ReasoningSelection }, "approvalMode"?: ApprovalMode }`        | `200` with the standalone session, `context: { "kind": "standalone" }`, and its managed projectless output directory. Creation is prompt-less. |
| `GET /standalone/session-options`                | none; any query field is rejected with 400                                                                                                                                           | `200` with `{ v, initialized, current?, approvalMode?, providers, errors? }`; the internal workspace path and ACP-channel state are omitted    |
| `GET /standalone/sessions`                       | Query: `cursor?`, `size?` (1-100), `archiveState?` (`active` or `archived`)                                                                                                          | `200 { sessions, nextCursor?, liveMergeFailed?, truncated? }`                                                                                  |
| `GET /standalone/sessions/:id`                   | none                                                                                                                                                                                 | `202 { sessionId, state: "creating" }` while local creation is in flight, otherwise `200` with the exact summary.                              |
| `POST /standalone/sessions/:id/load`             | Existing restore options only: `historyPageSize?`, `liveReplayMode?`, `compactedReplayMode?`, `hideInheritedHistory?`, `approvalMode?`; client identity stays in `X-Qwen-Client-Id`. | `200` restored standalone session.                                                                                                             |
| `POST /standalone/sessions/:id/resume`           | Same restore options as `load`.                                                                                                                                                      | `200` restored standalone session without load-history replay.                                                                                 |
| `POST /standalone/sessions/:id/repair-directory` | Empty body or `{}`                                                                                                                                                                   | `200` with the verified or recreated managed directory.                                                                                        |
| `PATCH /standalone/sessions/:id/metadata`        | `{ "displayName": string }`                                                                                                                                                          | `200 { sessionId, displayName }`                                                                                                               |
| `GET /standalone/sessions/:id/export`            | Query: `format=html`, `format=md`, `format=json`, or `format=jsonl` (defaults to `html`).                                                                                            | Existing export content type, filename, and body.                                                                                              |
| `POST /standalone/sessions/archive`              | `{ "sessionIds": ["<UUID>", ...] }`                                                                                                                                                  | `200 { archived, alreadyArchived, notFound, errors }`                                                                                          |
| `POST /standalone/sessions/unarchive`            | `{ "sessionIds": ["<UUID>", ...] }`                                                                                                                                                  | `200 { unarchived, alreadyActive, notFound, errors }`                                                                                          |
| `POST /standalone/sessions/delete`               | `{ "sessionIds": ["<UUID>", ...] }`                                                                                                                                                  | `200 { removed, notFound, errors, fileCleanupPending }`                                                                                        |

When `POST /standalone/sessions` carries the legacy `modelServiceId`, the response includes `modelApplied`: `false` means the spawn-time model switch failed (also surfaced via the `model_switch_failed` session event) and the session is running on the agent default model — the create itself still succeeds so the caller can warn, release, or retry explicitly.

Bodies must be JSON objects with no unknown fields. IDs are RFC UUID v1-v5 values; the daemon canonicalizes them to lowercase. Batch requests contain 1-100 strings and are validated and de-duplicated before mutation. A batch failure is reported as `{ sessionId, code, message }` and does not roll back successful operations on other IDs. `fileCleanupPending` means transcript deletion committed but journal-authorized sidecar or managed-directory cleanup must be retried by reconciliation; the session is already logically removed.

Only explicit standalone transcripts and the documented top-level legacy compatibility shape are visible. Child, Live, project, worktree, ambiguous, unreadable, or deletion-journaled records fail closed. Creation continues if its HTTP response disconnects; a committed session is not deleted, and the response client is detached. Recover by exact GET followed by load/resume instead of retrying create as an attach.

Archive, unarchive, repair, rename, and delete share the same per-session lifecycle admission as load/resume and prompts. Delete uses transcript unlink as its durable commit point and a private journal plus atomic managed-directory staging for crash recovery. Recovery restores the directory when the transcript remains intact and completes cleanup when the transcript is gone; any mismatched identity, conflicting path, foreign owner, or ambiguous transcript returns a structured fail-closed error.

### `POST /session`

The optional `startupConfig` contract is described under [Capabilities](#capabilities). Unlike legacy best-effort model selection, a rejected startup selection fails creation.

Spawn a new agent or attach to an existing one (under `sessionScope: 'single'`, the default).

Request:

```json
{
  "cwd": "/absolute/path/to/workspace",
  "modelServiceId": "qwen-prod",
  "sessionId": "550e8400-e29b-41d4-a716-446655440000",
  "sessionScope": "thread",
  "worktree": { "slug": "feature-a" }
}
```

| Field            | Required | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cwd`            | no       | Absolute path matching one registered workspace. If omitted, the route falls back to the primary workspace (read it off `/capabilities.workspaceCwd`). A mismatched non-empty `cwd` returns `400 workspace_mismatch`. When `features` contains `multi_workspace_sessions`, clients may pass any trusted `workspaces[].cwd`; otherwise only the primary workspace is accepted. Workspace paths are canonicalized via `realpathSync.native` (with a resolve-only fallback for non-existent paths) so case-insensitive filesystems don't reject sessions per spelling.                                                                                                                                             |
| `modelServiceId` | no       | Selects which configured _model service_ the agent will route through (the back-end provider — Alibaba ModelStudio, OpenRouter, etc). If omitted the agent uses its default. If the workspace already has a session, this calls `setSessionModel` on the existing one and broadcasts `model_switched`. Distinct from `modelId` on `POST /session/:id/model`, which selects the model **within** an already-bound service. The `modelServices` array on `/capabilities` is reserved for advertising configured services; in Stage 1 it is always `[]` (the agent's default service is used and not enumerated over HTTP).                                                                                        |
| `startupConfig`  | no       | `{ modelServiceId: string, reasoningEffort?: ReasoningSelection }`; requires `session_startup_config`, creates a new thread and confirms the requested selection without writing shared defaults. Cannot be mixed with top-level `modelServiceId` or explicit single scope.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `sessionId`      | no       | RFC-variant UUID v1-v5 chosen by the caller. The daemon normalizes it to lowercase and always creates a fresh thread session; it never treats this field as an idempotent attach. Confirm that `caps.features` contains `session_id_override` before sending it because older daemons may ignore unknown fields. `null` is equivalent to omission.                                                                                                                                                                                                                                                                                                                                                              |
| `sessionScope`   | no       | Per-request override for session sharing. `'single'` (the daemon-wide default) makes a second same-workspace `POST /session` reuse the existing session (`attached: true`); `'thread'` forces a fresh distinct session every call. Omit to inherit the daemon-wide default. Values outside the enum return `400 { code: 'invalid_session_scope' }`. Old daemons (pre-#4175 PR 5) silently ignore the field — pre-flight `caps.features.session_scope_override` before sending. The daemon-wide default is hardcoded to `'single'` in production today; #4175 may add a `--sessionScope` CLI flag in a follow-up.                                                                                                |
| `worktree`       | no       | Create a fresh thread session in a user-named Git worktree. The optional `slug` uses the daemon's worktree-name validation. `lazy: true` is an internal hint that may appear only as the object's sole property; it asks an eligible daemon to defer materialization of the default Web Shell worktree and is ignored by older daemons. Pre-flight `session_worktree_persistence_v1`; clients must not infer durable isolation from older worktree-shaped responses. Worktree creation is not an attach operation and cannot be combined with branch creation. The route returns success only after relocation, exclusive ownership-marker creation, sidecar persistence, and a final runtime-generation check. |

Response:

```json
{
  "sessionId": "<uuid>",
  "workspaceCwd": "/canonical/path",
  "attached": false,
  "worktree": {
    "slug": "feature-a",
    "path": "/canonical/path/.qwen/worktrees/feature-a",
    "branch": "worktree-feature-a"
  },
  "worktreeState": "persisted-v1"
}
```

`attached: true` means a session for that workspace already existed and you're now sharing it.

`worktreeState` is present only for an attested worktree session. Legacy best-effort restore may return `worktree` without `worktreeState`. A cold Part 4A restore whose restore-prompt was fired rather than parked (`suppressWorktreeContextRestore` off, so the route asked the bridge for no deferral) also returns unverified `worktree` metadata until the prompt settles: the child reads active with no reported cwd, relocation is impossible under a live prompt, and the route keeps the session rather than killing the one the caller just recovered. Neither response is durable execution-root proof. A client that requested worktree isolation must require `worktreeState: "persisted-v1"` and the expected canonical path before routing a prompt; an initial load may be retried after the active prompt settles. On SDK reattach the outcome splits on whether the response still carries `worktree` metadata: a response that carries it with a missing attestation or a changed path is terminal for that client — the new attachment is detached and the prompt is not retried — while a response with no `worktree` object at all heals: the client drops its cached worktree claim, keeps the new attachment, and retries the prompt in the same call. The heal does not gate that retry, so one turn can still execute in a directory the client can no longer attest (an `exit_worktree` the client never saw is the ordinary cause, and the client cannot distinguish it from a cleared in-memory association). An isolation-aware caller must therefore re-verify the worktree attestation itself before dispatching a prompt; the dropped claim only makes that caller fail closed at its own identity gate on its next load or selection.

Caller-supplied IDs are unique across all currently registered workspace runtimes and every still-live bridge generation, including draining replacements. A live, pending, active, archived, or worktree-backed duplicate returns `409 session_id_conflict`. Invalid values return `400 invalid_session_id`; an unavailable live-owner or persisted-state check returns retryable `503 session_id_admission_unavailable`. Retry with bounded backoff after bridge or storage health changes; `retryable` means another attempt is safe, not that an immediate retry will succeed. If the downstream agent returns a different ID, the daemon removes that orphan and returns `500 session_id_not_honored`. After an ambiguous response, load or resume the known ID instead of retrying create as an attach.

Multi-client integrations that want independent conversations should send
`sessionScope: "thread"` on each `POST /session`. Use the default `single`
scope only when clients intentionally share one collaborative session; shared
sessions serialize prompts through one FIFO, visible through
`/daemon/status` as `runtime.activity.pendingPrompts` and
`runtime.activity.queuedPrompts`.

Concurrent `POST /session` calls for the same workspace are **coalesced** to one spawn — both callers get the same `sessionId`, exactly one reports `attached: false`. If the underlying spawn fails (init timeout, malformed agent output, OOM), **all coalesced callers receive the same error** — the in-flight slot is cleared so a follow-up call can retry from scratch.

> ⚠️ **`modelServiceId` rejection on a fresh session is silent on the
> HTTP response.** A bad `modelServiceId` (typo, unconfigured service)
> does NOT 500 the create — the session stays operational on the
> agent's default model so the caller still gets a `sessionId` they
> can retry the model switch against (via `POST /session/:id/model`).
> The visible failure signal is a `model_switch_failed` event on the
> session's SSE stream, fired between the spawn handshake and your
> first subscribe. **Subscribers that need to observe this event
> should pass `Last-Event-ID: 0` on their first `GET
/session/:id/events`** to replay from the ring's oldest available
> event (covers the spawn-time `model_switch_failed` even if the
> subscribe lands a few ms after the create response).

### `GET /session/:id/status`

Return the live summary from the runtime that owns the session. This route does
not load a persisted-only session and never falls back to the primary runtime.
Pre-flight `caps.features.session_status`.

```json
{
  "sessionId": "<sid>",
  "workspaceCwd": "/canonical/path",
  "createdAt": "2026-09-10T08:00:00.000Z",
  "clientCount": 1,
  "hasActivePrompt": true,
  "isWaitingForPermission": false,
  "isWaitingForUserQuestion": false,
  "pendingInteractionCount": 0,
  "pendingInteractions": []
}
```

The response is the `DaemonSessionSummary` wire shape. Optional fields include
display and source metadata, `activeWorkState`, `updatedAt`, `recencyAt`, `lastUserPromptAt`, `turnError`,
`retryStatus` (the live model-retry backoff state emitted as `retry_status`, omitted outside an active retry wait), worktree or branch metadata, and PR bindings. `404` means
no live owner exists; a bootstrapping, draining, or unavailable owner returns
`503` instead of falling back. An untrusted non-primary owner returns
`403 untrusted_workspace`, and an id live in more than one workspace returns
`500 ambiguous_session_owner`. The TypeScript SDK method is `sessionStatus()`.

### ACP `session/new` caller-supplied ID

ACP clients request the same behavior through the extension metadata field:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "session/new",
  "params": {
    "cwd": "/absolute/path/to/workspace",
    "_meta": {
      "qwen-code/sessionId": "550E8400-E29B-41D4-A716-446655440000"
    }
  }
}
```

The response contains the normalized lowercase ID. Primary and workspace-qualified ACP mounts share admission with REST, including `session/load` and `session/resume`. Invalid IDs use ACP `INVALID_PARAMS` with `data.httpStatus=400` and `data.errorKind="invalid_session_id"`; conflicts use `data.httpStatus=409`; unavailable live-owner or persisted-state checks use `data.httpStatus=503` and `data.retryable=true`.

An ACP-created session that never receives a prompt leaves no persisted trace, and the daemon reaps it when its owning connection closes with zero attached sessions. After that reap the same ID can be created again — that is connection lifecycle, not ID reuse: while the connection (or any attachment) is live, admission rejects the duplicate.

### `POST /session/:id/load`

`liveReplayMode` and `compactedReplayMode` accept `full` (default) or `summary`.
They project `liveJournal` and `compactedReplay` respectively without changing
stored history. Page selection precedes filtering, so visible items may be fewer
than `historyPageSize`. Invalid values return `400 invalid_live_replay_mode` or
`400 invalid_compacted_replay_mode`. Standalone load accepts both options but
reports invalid values as `400 invalid_request`.

Restore a persisted ACP session by id and replay its history through SSE. The path id is authoritative; any `sessionId` field in the body is ignored. Pre-flight `caps.features.session_load` — older daemons return `404` for this route.

Request:

```json
{
  "cwd": "/absolute/path/to/workspace"
}
```

| Field                 | Required | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cwd`                 | no       | Same canonicalization as `POST /session`, with a stricter absence contract for restore: an explicit `cwd` with NO registry entry (removed, or never registered) returns `404 workspace_not_found` — a permanent absence callers may classify as gone — while a workspace whose entry exists in a reversible state (draining, transitioning, blocked) still returns `400 workspace_mismatch`. Omit to inherit `/capabilities.workspaceCwd`. When `features` contains `multi_workspace_sessions`, callers may pass any trusted registered `workspaces[].cwd`; untrusted non-primary workspaces return `403 untrusted_workspace`. `mcpServers` is intentionally NOT accepted here — daemon-wide MCP is settings-driven (matches `POST /session`). |
| `workspaceGeneration` | no       | The generation the caller expects, from the workspace's `GET /capabilities` entry. The restore is refused with `409 workspace_changed` unless the runtime it resolves still has this generation. Web Shell sends it when it opens a sub-session that another daemon started here.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Response:

```json
{
  "sessionId": "persisted-1",
  "workspaceCwd": "/canonical/path",
  "attached": false,
  "state": {
    "models": { ... },
    "modes": { ... },
    "configOptions": [ ... ]
  }
}
```

`state` mirrors ACP's `LoadSessionResponse` — `models` is a `SessionModelState`, `modes` a `SessionModeState`, `configOptions` an array of `SessionConfigOption`. Missing fields are agent-decided. Late attachers (the `attached: true` paths below) get the SAME `state` snapshot the original load caller saw — the daemon caches it on the entry; runtime mutations (e.g. `model_switched`) are delivered on the SSE stream, not on subsequent attach responses.

`attached: true` means the session was already live (either from a prior `session/load`/`session/resume`, or because a coalesced concurrent caller raced just ahead).

When the persisted session owns a Part 4A worktree, load/resume validates its sidecar, canonical containment, and exact checkout marker. An idle child is relocated before the response; an active child is attested only when its reported cwd already equals the worktree, and an active child whose reported cwd is absent or elsewhere fails closed instead of being moved under its prompt — except for a cold restore that could not defer its restore-prompt (`suppressWorktreeContextRestore` off — any restore whose effective source is not Channel-owned — or a bridge without the deferral API): that shape still returns `worktree` without `worktreeState`, unrelocated, and the session survives. The relocated and attested responses return `worktree` plus `worktreeState: "persisted-v1"`. Restore-side typed 409 classifications (advertised by `session_worktree_reset_v1`): `worktree_session_superseded` when the session's sidecar carries a `supersededBy` link — the classification reads that link alone, under the per-checkout ownership lock and before any marker read, so a transfer that rolls back while the load waits cannot redirect the caller to a session the same daemon is deleting; the link is written before the marker flips, though, so the body's `replacementSessionId` is a redirect to verify rather than proof that ownership moved: after a committed transfer callers should load that id instead and update their bookkeeping, but in a pre-commit interrupted state it names a replacement that is not the marker owner, whose own restore returns `worktree_reset_interrupted`, and that the retried reset then reaps — so `replacementSessionId` must not be persisted as the task's session id until a load of it succeeds; `worktree_reset_interrupted` when the restored session's `supersedes` link and the named session's `supersededBy` link agree but the marker never moved or is absent — a previous reset crashed mid-transfer and a retried reset is the repair; and `worktree_marker_missing` when the checkout marker is absent without that agreeing link pair — resetting the task is the repair, because no restore path recreates a marker and a restore retry returns the same 409. The interrupted classification is checked first, so an agreeing link pair never surfaces as `worktree_marker_missing`. The restore keys the per-checkout ownership lock from its first sidecar read, before the bridge restore. A later route read of the session's own sidecar that finds a Part 4A sidecar naming another checkout, or any Part 4A sidecar when the first read took no lock because the sidecar was then missing, legacy, or invalid, fails the restore closed with a `500` instead of a classification or attestation from that read; a checkout that, by the time its marker is read, resolves to a path other than the one locked fails the same way. If the failure follows the bridge restore, the route detaches this request's client from an already-live session or closes a cold-restored one (`requireZeroAttaches`); the persisted session remains. That `500` carries no `code`, and a retry re-reads the sidecar and classifies under the lock once its reads agree (the **Errors** list below covers the other worktree `500`s); a later read that finds a legacy sidecar is not refused by this check. Whenever the effective restore source is Channel-owned, the route suppresses the agent's best-effort cleanup for Part 4A or unclassifiable sidecar state, so stale, foreign, ambiguous, or ownership-mismatched persisted state is preserved and fails the request. Persisted source metadata takes precedence; when it is absent, the load/resume request supplies the effective source. A structurally valid legacy sidecar without the Part 4A `workspaceCwd` field retains the existing best-effort agent restore, may be cleaned up by that path, and may return `worktree` without `worktreeState`; clients must not infer isolation from that compatibility metadata. Apart from that explicit legacy compatibility case, only sessions whose effective restore source is not Channel-owned retain the existing best-effort cleanup before route validation. A missing sidecar returns no worktree attestation; isolation-aware clients must reject that response rather than rebinding the session to the shared workspace.

**History replay over SSE.** While `loadSession` is in flight on the agent side, the agent may emit `session_update` notifications for persisted turns, or return bulk replay updates in the response metadata. The daemon seeds those events into the session's bounded replay snapshot window before the route response returns. For live sessions, `POST /session/:id/load` only promises that bounded window (`compactedReplay`, `liveJournal`, optional `lifecycleReplay`, `lastEventId`), not the full transcript. When an idle live session is refreshed from a bounded persisted page, `lifecycleReplay` supplements that page with up to 1024 metadata-only `session_update` frames carrying `_meta.executionLifecycle` or `_meta.toolLifecycle` from the in-memory window. The supplement can overlap persisted lifecycle records; clients must reduce it idempotently and must not infer that replayed starts are still running. `lifecycleReplayIncomplete: true` reports unavailable, degraded, or truncated in-memory coverage; `false` does not promise a complete transcript. These optional fields are not a separately persisted store, and older daemons may omit them. The window is byte-capped by `--compacted-replay-max-bytes` (default 4 MiB, maximum 256 MiB); if older replay entries were dropped, `compactedReplay[0]` is an id-less `history_truncated` marker. The in-flight `liveJournal` is separately capped by `--max-journal-events` (default 10 000 replay entries) and `--max-journal-bytes` (default 8 MiB of serialized source events). These are per-session **baseline** caps. When an in-flight turn outgrows them, the daemon first tries adaptive growth: it raises that session's caps toward double (up to a per-session hard cap of 256 MiB, entries scaled proportionally, limited by the remaining pool headroom) while the growth granted across every live session fits in one daemon-wide growth pool sized at 5% of the daemon's effective memory budget — the `--memory-budget-mb` value when passed, capped at resolved available memory, otherwise 50% of auto-detected memory — capped at `1024` MB. Accounting is daemon-wide — a multi-workspace daemon runs one bridge per workspace and all of them share the single pool. Growth is on demand and only as far as the pool allows; an operator-pinned `--max-journal-events` or `--max-journal-bytes` disables it, as does a host whose effective budget falls below the 1024 MB minimum (`insufficientMemory`): the pool is 0 and adaptive growth is disabled outright. Consecutive compatible `agent_message_chunk` or `agent_thought_chunk` source events share a replay entry, up to 256 source events per entry, while tool, attribution, provenance, and discrete-message boundaries remain intact. When the journal still exceeds its (possibly grown) caps after the growth the pool allows — including when no headroom is granted or a grant covers only part of the overshoot — the oldest entries are dropped whole (so the retained tail can be much smaller than the byte cap) and a `history_truncated` marker with `scope: 'live_journal'` is prepended; its `truncatedEvents` and `retainedEvents` fields count source events, not replay entries, and its `maxBytes` / `maxEvents` reflect the caps in force (which may already have grown). Clients should render that marker as status and continue applying retained events. Full persisted transcript access is exposed separately through `GET /session/:id/transcript`.

The replay-window byte caps apply after the child has reconstructed the persisted transcript; they do not cap the on-disk JSONL read. A restore that exceeds the daemon budget returns `504` with a `Retry-After` derived from the restore budget (clamped to 5-120s) and `{code: "session_restore_timeout", errorKind: "restore_timeout", retryable: true, sessionId, action, timeoutMs}`. The daemon fences the still-running ACP request and cleans up any late session instead of registering it. A retry for the same id returns `409 restore_in_progress` with `reason: "awaiting_abandoned_cleanup"` and a `Retry-After` of the restore budget (clamped to 5-120s) until that cleanup settles. If late restore cleanup is uncertain, or the abandoned restore has still not settled a full restore budget after its deadline, new sessions on that workspace return `503 acp_channel_unavailable` with `reason: "restore_cleanup_failed"` or `"restore_settlement_overdue"`. A timed-out session initialization follows the same fail-closed admission policy for an older ACP child that settles late: inconclusive cleanup returns `reason: "new_session_cleanup_failed"`, while a request that remains unsettled for one further initialization budget returns `reason: "new_session_settlement_overdue"`. A settlement-overdue state clears immediately after a late failure settles, or after a late success completes its exact-ID cleanup; inconclusive cleanup transitions to the corresponding cleanup-failed state instead. Cleanup-failed states last until the workspace channel drains and is recycled. Already-live sessions remain usable in either case.

**Errors:**

- `404` — persisted session id doesn't exist (`SessionNotFoundError`).
- `404` — `workspace_not_found` when an explicit `cwd` has no registry entry at all (removed, or never registered): a PERMANENT absence, distinct from the reversible states below. Body: `{ error, code: "workspace_not_found", boundWorkspace, requestedWorkspace }` — no `workspaceCount`. A client that read the old "404 means the session is gone" contract should treat this code as a routing failure it can route around (e.g. re-register the workspace), not as evidence the session was deleted.
- `400` — `workspace_mismatch` (same shape as `POST /session`), including the reversible lifecycle states: a workspace whose registry entry exists but is draining, transitioning, or blocked. Retry once the workspace settles; do not classify it as gone.
- `403` — `untrusted_workspace` when `cwd` targets an untrusted non-primary workspace.
- `503` — `session_limit_exceeded` (counts against `--max-sessions`; in-flight restores are accounted for too).
- `503` — `system_overloaded` while load admission pauses fresh child spawns (cold `load`/`resume`; warm re-attaches are never gated). Body is `{ error, code, reason, loadRatio, eventLoopLagP99Ms }` with `Retry-After: 15`; already-live sessions stay usable, so retry after the header.
- `504` — `session_restore_timeout`; retryable, with a `Retry-After` derived from the restore budget (clamped to 5-120s) because the same session id stays fenced until late cleanup settles.
- `504` — `init_timeout`; NOT retryable, no `Retry-After`, no `sideEffectPossible`, no fence installed. Emitted when channel initialization times out before the restore request is dispatched (the `ensureChannel` stage); the restore was never attempted, so no session id is fenced and no cleanup is pending.
- `503` — `acp_channel_unavailable` when the workspace channel is closed to new session work. `reason` says why: `restore_cleanup_failed` when an abandoned restore could not be cleaned up conclusively; `restore_settlement_overdue` when an abandoned restore has still not settled one full restore budget after its deadline; `new_session_cleanup_failed` when a session created after the public initialization timeout could not be closed conclusively; or `new_session_settlement_overdue` when the timed-out initialization has still not settled one further initialization budget after its deadline. Existing sessions remain available. On a workspace runtime with more than one execution engine, any of these quarantines that engine's channel instead: its sessions take no new work either (prompts, continuations, side requests, shell commands, mid-turn messages, and Goal or workflow starts return the same `503`), settled sessions are closed, and fresh sessions of that engine stay refused until the channel's process tree is gone, with `channel_exit_unverified` while that cannot be confirmed. There, `workspace_change_unacknowledged` means the channel did not acknowledge a session-affecting workspace change (permission rules, settings reload, the Session Workflow gate, model providers or Skills); a late acknowledgement of every missing change ends that quarantine early. A settlement-overdue state clears after a late failure settles or a late success completes its exact-ID cleanup; inconclusive cleanup transitions to the matching cleanup-failed state, which requires the workspace channel to drain and recycle. The body carries `retryAfterSeconds` and the header a matching budget-derived `Retry-After` so clients use an operation-budget-scale backoff instead of polling at the ordinary 5-second cadence.
- `409` — `restore_in_progress` (a `session/resume` for the same id is already in flight, or a fresh spawn supplied an id a restore owns). `Retry-After: 5` while the restore is active; a budget-derived hint once it is fenced as `awaiting_abandoned_cleanup`. Same-action races (two concurrent `session/load` for the same id) coalesce — exactly one returns `attached: false`, the rest return `attached: true` with the same `state`.
- `409` — `session_workspace_conflict` when the same session id is already live or being restored by another workspace runtime.
- `409` — `session_archived` when the id exists only under `chats/archive/`; call `POST /sessions/unarchive` before `load` or `resume`.
- `409` — `session_archiving` when archive or unarchive is in flight for the same id. `Retry-After: 5`.
- `409` — `session_conflict` when the id exists in both `chats/` and `chats/archive/`; delete the session with `POST /sessions/delete` before loading.
- `409` — `workspace_changed` when the request named a `workspaceGeneration` that the resolved runtime no longer has, or whose runtime is closed. Not retryable: the generation never returns.
- `500` — a worktree check of the restore failed closed (the checks, and the typed worktree `409`s, are described in the Part 4A paragraph above; a legacy sidecar whose checkout carries an invalid or foreign marker fails the same way). If the failure follows the bridge restore, this request's client is detached from an already-live session, or a cold-restored one is closed unless another client attached meanwhile (`requireZeroAttaches`); the persisted session remains, so a retry is safe. These `500`s carry no daemon-defined `code` — the body is `{ error }`, plus any `code` or `data` forwarded from an underlying error — so a client cannot reliably tell them apart. A retry re-reads the sidecar before taking the ownership lock, so a restore whose reads disagreed with the lock it took, or that took none (`error`: `Worktree ownership lock does not cover the restored checkout`, diagnostic text rather than a contract), then classifies under the lock once its reads agree, and an already-live session refused because its reported cwd is outside its worktree can be relocated by a retry once its in-flight work ends; most other causes recur until the sidecar, workspace, checkout, or marker changes.

### `GET /session/:id/transcript`

Return one page of id-less `session_update` replay frames reconstructed from the active persisted JSONL transcript. Pre-flight `caps.features.session_transcript` — older daemons return `404` for this route.

Query parameters:

| Field                 | Required | Notes                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cursor`              | no       | Opaque base64url cursor returned by the previous page. Omit for the first page. The cursor is daemon-issued and tamper-checked; modifying it returns `400 invalid_transcript_cursor`. It binds to the transcript file identity, frozen first-page byte size and mtime; deleting, truncating, replacing, archiving, or an equal-length in-place rewrite that changes the mtime invalidates it and returns `409`. |
| `limit`               | no       | Target number of active `ChatRecord`s in a page. Defaults to `100`, maximum `500`. A backward page may expand to at most `3 * limit` records to preserve turn and tool-call/result boundaries. One record can produce multiple replay frames, so `events.length` may be larger still. Invalid values return `400 invalid_transcript_limit`.                                                                     |
| `direction`           | no       | The only accepted value is `backward`, which starts a page at the newest records. Omit the parameter to page forward on a first page, or to continue the direction frozen in `cursor`. Cannot be combined with `cursor`, `beforeRecordId`, `atRecordId`, or `snapshot`.                                                                                                                                         |
| `beforeRecordId`      | no       | Start a backward page before this record id. Implies backward, so do not also send `direction`. Cannot be combined with `cursor` or `atRecordId`; may be paired with `snapshot`.                                                                                                                                                                                                                                |
| `compactedReplayMode` | no       | `full` (default) or `summary`. Projects `events` after page selection, so visible count may be smaller than `limit`. Does not change stored history or cursor selection. Also accepted by the workspace-qualified transcript route. Invalid values return `400 invalid_compacted_replay_mode`.                                                                                                                  |

Response:

```json
{
  "v": 1,
  "sessionId": "persisted-1",
  "events": [
    {
      "v": 1,
      "type": "session_update",
      "data": {
        "sessionUpdate": "user_message_chunk",
        "content": { "type": "text", "text": "..." }
      }
    }
  ],
  "nextCursor": "opaque",
  "hasMore": true,
  "startTime": "2026-07-08T00:00:00.000Z",
  "lastUpdated": "2026-07-08T00:01:00.000Z"
}
```

`events` are replay frames only: `{ v: 1, type: "session_update", data: SessionUpdate }`. They do not carry EventBus ids, and the response never includes `lastEventId`. Calling this route does not call `/load`, attach a client, seed the live EventBus, create a live session, or change the current live replay window. Live and inactive active sessions are both reconstructed by a daemon-local read-only replay that shares the workspace-qualified route's reader and index cache, so the index survives ACP child exit instead of rebuilding in a fresh child. The replay passes no full `Config`: it does not load workspace settings or consult the project tool registry, and replayed tool calls fall back to the persisted tool name with `kind: "other"` and empty `locations` — an accepted trade, the same fallback the workspace-qualified route has always used. Ownership is still resolved through live bridge state, and a cursor-less `direction=backward` first page of a live session is flushed through the bridge before reading (forward, `beforeRecordId` and `atRecordId` pages do not flush). Replay does not mutate daemon session state, with one storage exception: an over-cap snapshot may first be compacted as described below, which rewrites the transcript file and its attribution sidecar and changes the file's inode before the replay runs against the replaced file. The `GET /session/:id/turn-index` sibling reads daemon-local the same way, flushes an already-live recorder before a snapshot-less page, and mints its anchor snapshot with the same file-backed per-workspace key this route consumes.

The first page freezes the current JSONL snapshot size. Later pages read only that byte prefix, so appends after page 1 do not change the result set. If the file disappears, is truncated below the frozen size, is replaced with a different inode, or is moved to archive, the next page returns `409` and the client should restart from page 1 or ask the user to reopen the transcript.

To protect daemon memory and latency, snapshots above the transcript indexing cap are healed first when reclaimable redundancy (inline attribution snapshots, redundant re-anchor records) provably brings the transcript back under the cap: the daemon streams the JSONL to plan, rewrite, and verify it, migrates the newest attribution snapshot to the session sidecar, replaces the file (changing its inode and mtime), and retries the read once. The first over-cap read is therefore slow and is not read-only. When the heal is refused (a live writer or busy archive fence, an unsafe rewrite, or a projection that still exceeds the cap) the route returns `413 transcript_too_large` and clients should fall back to export/offline processing or ask the user to shorten/archive older history. Cursors and snapshots issued before a heal describe the replaced file and are rejected with `409`; clients must restart from page 1.

`partial: true` and `replayError` may appear if replay conversion fails after producing some frames. Partial responses never include `nextCursor`, so clients cannot silently paginate past records that were not converted.

**Errors:**

- `400` — invalid `limit`, `cursor`, `direction`, `beforeRecordId`, or session id shape. The paging parameters are mutually exclusive: `cursor` cannot be combined with `beforeRecordId`, `atRecordId`, or `snapshot`; `snapshot` requires `atRecordId` or `beforeRecordId`; `atRecordId` requires `snapshot`; and `backward` cannot be combined with a cursor or any record anchor.
- `404` — active persisted session id does not exist on the first page request.
- `409` — `session_archived`, `session_archiving`, or `session_conflict` from the same loadability checks as `/load`.
- `409` — transcript snapshot is unavailable because the file was deleted, truncated, replaced, or archived after the cursor was issued; this also applies when preflight can no longer find the active file for a cursor request.
- `413` — `transcript_too_large` when the frozen transcript snapshot exceeds the daemon indexing cap and read-side compaction was refused (busy writer or archive fence, unsafe rewrite) or could not bring the projection under the cap.
- `413` — `transcript_page_too_large` when one aggregate record exceeds the workspace-qualified page budget or the serialized page exceeds its response budget.

### `GET /session/:id/export`

Download the primary workspace's active persisted session transcript. The
optional `format` query is `html` (default), `md`, `json`, or `jsonl`.
Pre-flight `caps.features.session_export`.

Successful responses are attachments with a sanitized filename,
`Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`. The content
type is `text/html`, `text/markdown`, `application/json`, or
`application/jsonl` according to the selected format. The route reads
persisted storage only: it does not resolve a live owner, start ACP, or attach
a client. Use the workspace-qualified route below when the target may be in a
non-primary workspace. Invalid formats return `400 invalid_export_format`;
missing active sessions return `404`; archived, transitioning, or conflicting
storage returns `409`. The TypeScript SDK method is `exportSession()`.

### `GET /session/:id/report`

Read the persisted analysis-report draft for a session from its owning runtime storage. Scope: `persisted-workspace`. Responses use `Cache-Control: no-store`. `200` returns `{ revision, document }`, where `document` is a versioned v1 report snapshot or `null` after deletion. A recoverable v1 draft that needs replacement returns `422` with `{ code: "report_replacement_required", revision }`; drafts this daemon cannot read return `500` without exposing content. Conflicting active/archived transcripts return `409 session_conflict`. The TypeScript SDK method is `DaemonClient.sessionReport.get(id)`.

### `PUT /session/:id/report`

Save a report draft with compare-and-swap. Scope: `persisted-workspace`. The JSON body is `{ expectedRevision, document }`; `expectedRevision` must match the stored revision, and `document` is a v1 report snapshot. A successful save returns `200 { revision, document }` with the new revision and `Cache-Control: no-store`. Stale revisions return `409 report_revision_conflict` with the current revision. A held draft lock can return retryable `409 report_busy`. A runtime that denies writes returns `403`. Invalid payloads return `400`, capacity violations return `413`, and an unreadable saved draft returns `500`. The TypeScript SDK method is `DaemonClient.sessionReport.put(id, request)`.

### `DELETE /session/:id/report`

Delete a report draft with compare-and-swap. Scope: `persisted-workspace`. Send exactly one of `{ expectedRevision }` or `{ discard: true }`. The first clears a readable draft at the matching revision and returns `200 { revision, document: null }`. The second clears a recoverable unreadable draft and writes a new deletion revision without exposing the corrupt body. Supplying `discard: true` for a readable saved draft returns `409`. Future schema versions, drafts above the read limit and unreadable storage that cannot be safely replaced return `500` for either request. Treat revisions as equality tokens. The server starts a new numeric sequence when the old counter is unavailable or has reached the safe integer limit. The TypeScript SDK methods are `DaemonClient.sessionReport.delete(id, expectedRevision)` and `DaemonClient.sessionReport.discard(id)`.

### `POST /session/:id/report/preview`

Render the saved report revision as the final self-contained HTML document. Scope: `persisted-workspace`. Send `{ expectedRevision }`; a matching `200` returns `{ revision, html }` with `Cache-Control: no-store`. A stale revision returns `409`, missing or deleted drafts return `404`, a recoverable legacy draft returns `422 report_replacement_required`, and rendered HTML above the output limit returns `413`. Preview does not mutate the draft or create a live session. The TypeScript SDK method is `DaemonClient.sessionReport.preview(id, expectedRevision)`.

### `GET /workspaces/:workspace/session/:id/transcript`

Return the same `DaemonSessionTranscriptPage` projection as the singular route from the selected registered workspace's active persisted JSONL. Pre-flight `workspace_persisted_transcript`; this capability is independent of `multi_workspace_sessions` and works for a trusted single-workspace primary selected by id or cwd.

The selector and query parameters follow the existing plural workspace and transcript rules. Trusted primary and secondary runtimes and untrusted secondary runtimes may read. An untrusted primary returns `403 untrusted_workspace`. Archived content is not returned.

For this workspace-qualified route, `limit` is the maximum record count for forward pages. A backward page may expand to at most `3 * limit` records so turns and tool-call/result pairs stay intact. A page may stop earlier at the 4 MiB persisted-source budget and return a continuation cursor. Serialized responses are capped at 32 MiB and cursors at 64 KiB. If replay state would exceed the cursor cap, the page returns its successfully converted events with `partial: true`, `hasMore: false`, and no `nextCursor`.

Forward pages and cursor pages are implemented entirely inside the daemon process. A backward first page for a live session first crosses a one-record workspace-bridge flush barrier so the persisted tail is current; that barrier drains an already-live recorder and neither starts ACP nor loads workspace settings. The persisted page read itself does not parse project-defined agents or skills or create/repair `session-transcript-cursor-key`. Tool frames use persisted tool names and descriptions without consulting the runtime tool registry. Its HMAC cursor key exists only in daemon memory, is isolated per workspace, and rotates on restart; a cursor from a previous daemon process returns `400 invalid_transcript_cursor`.

### `GET /workspaces/:workspace/session/:id/export`

Export the selected registered workspace's active persisted session as an attachment. Pre-flight `workspace_session_export`; do not infer support from `session_export` or `workspace_qualified_rest_core`. The selector resolves as exact workspace id first, then as a URL-encoded absolute cwd after canonicalization. Both primary and secondary runtimes must be trusted. An untrusted runtime returns `403 untrusted_workspace` before session or format validation.

The optional `format` query is `html` (default), `md`, `json`, or `jsonl`. The body, MIME type, filename sanitization, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and attachment disposition match `GET /session/:id/export`. The legacy route remains bound to primary storage.

The plural route reads only the selected workspace's active persisted JSONL under the existing shared archive coordinator. It does not scan other workspace stores, fall back to primary, resolve a live owner, call the workspace bridge, start ACP, attach a client, or load settings. A session id that exists only in another workspace returns `404 { code: "session_not_found" }`; archived sessions return `409 session_archived`. Invalid formats return `400 invalid_export_format`, and storage races retain the existing `session_archiving` and `session_conflict` errors.

### `GET /workspaces/:workspace/session/:id/archive/export`

Export the selected registered workspace's archived persisted session as an attachment. Pre-flight `workspace_archived_session_export`; support cannot be inferred from active export or plural core capabilities. Workspace selector resolution and trust checks run before session-id and format validation.

TypeScript SDK callers use `WorkspaceDaemonClient.exportArchivedSession(sessionId, options)`. The method always uses native REST and returns the existing `DaemonSessionExportResult` attachment projection.

The optional `format` query, response body, MIME type, sanitized filename, cache policy, security header, and attachment disposition are identical to the active workspace export. Archived source JSONL is capped at 256 MiB before reconstruction; a larger file returns `413 transcript_too_large` with `sessionId`, `snapshotSize`, and `maxBytes`. The active export keeps its existing size behavior.

The route reads only `chats/archive/<id>.jsonl` in the selected trusted workspace under a shared archive-coordinator lease. It does not inspect active content for fallback, scan another workspace, resolve a live owner, call a bridge, start ACP, attach a client, or load settings. An active-only id returns `409 { code: "session_not_archived" }`; a missing id returns `404 { code: "session_not_found" }`; simultaneous active and archived files return `409 session_conflict`; and an archive transition returns `409 session_archiving` with `Retry-After: 5`.

### `POST /session/:id/resume`

Restore a persisted ACP session by id WITHOUT replaying history through SSE. The model context is restored internally on the agent side (via `geminiClient.initialize` reading `config.getResumedSessionData`); the SSE stream stays clean for clients that already have history rendered. Pre-flight `caps.features.session_resume`; `unstable_session_resume` remains a deprecated compatibility alias for older clients.

Accepts the same `cwd`, `approvalMode`, `sourceType`, `sourceId`, and
`workspaceGeneration` fields as `/load`. The load-only replay fields `historyPageSize`, `liveReplayMode`,
and `compactedReplayMode` are not parsed, validated, or forwarded here — they
are silently ignored, matching the published resume request schema. Same
response shape — `state` mirrors ACP's
`ResumeSessionResponse`. Same error envelope, including
`409 restore_in_progress` (which fires when a `session/load` is in flight;
`session/resume` racing behind another `session/resume` coalesces).

Use `/load` when the client has no history rendered (cold reconnect, picker → open). Use `/resume` when the client already has the turns on screen and only needs the daemon-side handle back.

> ⚠️ **Why is `unstable_session_resume` still advertised?** The daemon's HTTP route and `session_resume` capability are stable for v1, but the bridge still calls ACP's `connection.unstable_resumeSession`. The old tag remains only so SDKs that shipped before `session_resume` can keep working.

### `POST /session/:id/worktree-reset`

Transfer a persisted Part 4A worktree session's checkout ownership to a fresh replacement session. Pre-flight `session_worktree_reset_v1` — older daemons return `404` for this route. The route is how Channel named-task `/clear` resets a worktree task without discarding its files: the replacement gets a brand-new conversation, and the superseded session keeps its transcript in the catalog but can never be restored again.

Request body (all fields optional):

```json
{
  "cwd": "/canonical/path",
  "modelServiceId": "service-id",
  "approvalMode": "plan",
  "sourceType": "channel",
  "sourceId": "dingtalk-main"
}
```

`cwd` follows the same resolution as `POST /session/:id/load` and may be omitted for the daemon's primary workspace. The metadata fields stamp the replacement session with the same thread-scope and source conventions as a worktree creation.

On success the route returns `200` with the replacement session's create-shape response — the new `sessionId`, `workspaceCwd`, `currentCwd` equal to the verified canonical worktree path, `worktree` metadata, and `worktreeState: "persisted-v1"`. Callers discard their handle on the old id and use the replacement id from then on; the old id's later restore returns `worktree_session_superseded` with `replacementSessionId`, which clients may also use to self-heal stale bookkeeping — but only once a load of that id has succeeded. The classification is decided from the sidecar link alone, and that link is written before the marker flips, so an interrupted pre-commit transfer hands back a replacement that is not the marker owner, whose own restore returns `worktree_reset_interrupted`, and that the retried reset then reaps.

The route accepts an optional `X-Qwen-Client-Id` client-id hint; the header value itself is never registered. A fresh transfer always mints an owner-style `clientId` (`client_<uuid>`) for the replacement spawn, registers that minted id on the replacement, and reports it in the `200` body; an idempotent resume of a committed transfer reports none. A `qwen-channel-worker:<pid>` hint marks the minted registration as a channel-worker role id, and the replacement must also carry `sourceType: "channel"` in the request body (source metadata is not inherited from the superseded session) to be treated as a channel session — without it it does not qualify for worker-only capacity eviction and a pump-bearing replacement is not idle-reapable; the in-repo channel worker sends both. The minted id is not an attachment (the replacement's attach count is unchanged, so `killSession` with `requireZeroAttaches` still sees it as unattached), but a non-empty client registration holds immediate idle cleanup off: detach the response's minted `clientId` if you do not keep using it (detaching the hint is a no-op). A channel replacement can still be reaped at the idle TTL even with its pump attached; a replacement that stays live with no marker is the shape a later reset refuses to dismantle. Treat the response as the replacement's identity — use its `clientId` for detach or reuse, not the hint — and attach it through the normal `POST /session/:id/load` or `/resume` surface when an attached client is required.

The transfer is serialized per checkout against worktree restores and other resets, refuses to run while either session is busy (a prompt in flight, a queued prompt, a pending interaction, or a running side request such as a shell command), and arms an admission barrier on the superseded session: while it is armed, nine writers are refused with `worktree_reset_active` at admission — `POST /session/:id/prompt`, `/rewind`, `/cd`, `/branch`, `/fork`, `/shell`, `/goal`, `/tasks/:taskId/workflow-action`, and `/messages/delete`. The other eight are fenced because each moves the session cwd or starts work in it without passing prompt admission: a shell command runs in the session's effective cwd, which for a relocated worktree session is the checkout itself; a fork agent runs its tools in that cwd; a rewind restores files relative to it; a cd moves it, including into a subdir of the checkout; a branch mutates the superseded session's persisted history and spawns a derivative session while ownership is in flux; a goal `resume` promotes a queued turn and queues a continuation; message deletion rewrites persisted history; and a workflow action runs a saved workflow or a caller-supplied script, or restarts a live run, through the session's own tool registry. `POST /session/:id/continue` is not a tenth gate: it drives an accepted continuation through the fenced prompt admission and is refused there. That list is the whole fence, and the fence is not everything that reaches the child — the release and stop paths stay usable mid-transfer by design (cancelling a task, clearing a goal, detaching a client, killing the session), and the daemon-internal background-notification enqueue — a sub-session's completion acknowledgement to its parent, which no HTTP route calls — is unfenced as well, because it enqueues a notification rather than starting a turn. The transfer's last step severs the superseded session's client registrations, clears its in-memory worktree association, and reports whether the superseded session is actually gone. A survivor — a child that still holds background work, so the idle close the last detach triggers is refused and deferred — is surfaced rather than papered over: the daemon logs it, the barrier stays armed on that entry as the only fence left, and the `200` body carries `supersededSessionLive: true` so the caller knows the superseded id is still live and re-attachable inside the checkout whose ownership just moved. Crash safety is per window, and the write order defines the windows: the old sidecar's `supersededBy` link is written first, then the replacement's sidecar carrying `supersedes`, and the marker flips last. A crash before the flip therefore leaves the old session authoritative in one of three shapes a retry tells apart — no links at all (the replacement is an ordinary orphan and a retry simply starts a fresh transfer), the backward link alone with the replacement's sidecar missing (a retry fails closed with `worktree_reset_invalid_state` and leaves the interrupted state untouched for operator repair), or both links present (a retry rolls the partial transfer back and completes a fresh one — unless the interrupted replacement cannot be removed because a client is still attached to it, in which case the rollback fails closed with `worktree_reset_invalid_state` and keeps both links, so a later retry converges once that client is gone). A crash after the flip leaves the replacement authoritative and a retry resumes as a no-op. The old session is never deleted and the worktree checkout is never removed by reset.

**Errors:**

- `400` — `invalid_client_id` when `X-Qwen-Client-Id` is malformed.
- `404` — `session_not_found` when the session record does not exist.
- `409` — `worktree_reset_unsupported` when the session has no valid Part 4A sidecar (not a worktree session).
- `409` — `worktree_reset_active` when a session involved in the transfer is busy; retry once it settles. Admission of any writer the barrier covers — a prompt, rewind, cwd change, branch, fork, shell command, goal control, or workflow-task action — on a session mid-transfer fails with the same code.
- `409` — `worktree_reset_invalid_state` for corrupt sidecar, invalid marker, containment failure, or an inconsistent supersede link pair. Non-destructive for what this request started: any partial transfer this request began is rolled back before the caller sees it, while the fail-closed resume branches — an invalid marker, a supersede link pair that does not agree (including a backward link whose replacement sidecar is missing), an ambiguous marker owner, and a replacement that is still live on this daemon while the marker is absent — leave the pre-existing interrupted state untouched for operator repair, so that shape stays visible to a later reset or restore. A retry against one of those states re-reads it and returns the same 409: it does not converge, so the state needs operator repair rather than a retry loop. The specific reason is written to the daemon log rather than the wire.
- `500` — fail-closed internal errors (for example a bridge without reset support, or a relocation rejection after rollback); not retryable as-is. One `500` differs in kind: a marker transfer whose own post-commit tail failed _after_ the flip durably committed reports that ownership moved, never runs the destructive rollback, and is repaired by retrying the reset, which resumes the committed transfer idempotently.

### `GET /workspace/:id/session-info` and `GET /workspaces/:workspace/session-info`

Return aggregate persisted session counts for the selected workspace without changing the paginated session-list path:

```json
{
  "active": 450,
  "archived": 30,
  "total": 480,
  "live": 2,
  "expensive": true,
  "cost": "disk_scan"
}
```

`active`, `archived`, and `total` count user-visible local JSONL sessions; internal daemon host sessions and workspace-agent task sessions (`sourceType` `agent-host` and `agent`) are excluded from these counts and from every session listing; a person still opens an agent session by id. `live` is the matching user-visible in-memory bridge count and is omitted for a registered untrusted secondary workspace because that persisted-only read must not query live state. `expensive` is always `true` and `cost` is always `"disk_scan"`; clients must call this endpoint infrequently rather than poll it. If the scan reaches its safety limit or cannot classify every candidate file, the response adds `"truncated": true` and the persisted counts are lower bounds. Missing storage returns zero persisted counts. The plural route uses the same workspace selector and trust policy as the plural session catalog; an untrusted primary still returns `403 untrusted_workspace`.

The TypeScript daemon SDK exposes the plural route through `workspaceById(...)` or `workspaceByCwd(...)`, followed by `getWorkspaceSessionInfo()`.

### Delegated sessions in Sources

When `session_source_sessions` is advertised, the daemon records accepted workspace delegations on the calling session. Use `GET /session/:id/sources?includeSessions=true` or the TypeScript SDK's `session.listSources({ includeSessions: true })` and refresh on `source_changed` or reconnect. The default list keeps the same revision and only returns files, attachments and URLs.

For linked first turns, the `accepted` event opens the stream even if the prompt is still queued. The caller records the source after the target sends `dispatched` on write confirmation. With an older target, a completed first turn also confirms the write. A `sent` follow-up is accepted on enqueue.

Session entries have `kind: "session"` and a `locator` with `type: "session"`, a target `sessionId` and one of the following scopes.

- `local` carries the target `workspaceCwd`.
- `remote` carries `daemonLink`, `workspaceId` and `workspaceGeneration`. Verify the current binding before opening. A new accepted follow-up can refresh the generation without creating another entry.
- `external` carries an opaque `targetKey`. Leading and trailing whitespace is rejected. The host decides whether the viewer may open this session. Display the entry without a link when no authorized opener is available.

Hosts may register an accepted external session through `POST /session/:id/sources` using the **parent’s** bound `X-Qwen-Client-Id`. Only the daemon can register local and remote sessions. Use a stable target key and a distinct session ID for each conversation. Send the original UTC `acceptedAt` timestamp on retries and a newer timestamp on follow-ups. Omit credentials and navigation URLs.

```json
{
  "title": "Code review",
  "locator": {
    "type": "session",
    "scope": "external",
    "targetKey": "reviewer",
    "sessionId": "review-42"
  },
  "acceptedAt": "2026-01-01T12:00:00.000Z"
}
```

All entries share the 200-source limit. Existing entries can still be updated at capacity. Automatic registration runs in the background. A failed write never resends the task. Forking a session omits delegated sessions because the new parent has no verified binding to them.

Mixed source snapshots use version 2. Registration is enabled by default. The temporary rollout switch `QWEN_DISABLE_SESSION_SOURCE_SESSIONS=1` hides the capability and session entries and pauses registration. Set it on new daemons before sharing transcripts with version 1 readers. Remove it once all readers and rollback builds support version 2. Disabling registration preserves existing references during ordinary edits and does not convert mixed snapshots back to version 1.

### Session artifact turn attribution

`POST /session/:id/artifacts` accepts an optional `turnId`. When omitted, a
client registration uses the daemon turn active when the request arrives, if
any. The existing session and client ownership requirements still apply.

`GET /session/:id/artifacts` accepts `turnId` and up to 100 `turnIds` values.
Repeat the parameter for multiple IDs, for example
`?turnId=turn-a&turnIds=turn-b&turnIds=turn-c`. Values are opaque (commas
are not separators). The corresponding ACP method
`_qwen/session/artifacts` and the TypeScript SDK take `turnIds` as an
array. The filters are ORed and match either the artifact's latest turn or
a retained historical attribution. Omitting the filters lists all artifacts
visible to that caller. Invalid filters return REST `400 VALIDATION_FAILED`
or JSON-RPC invalid params.

Artifact responses may include `turnId`, `revision`, and
`turnAttributions`. A revision starts at 1 and changes when a write changes
the recorded content or descriptor, or removes the artifact. Re-recording
an unchanged artifact in a new turn adds a `referenced` attribution at the
same revision. The history may also contain `created`, `updated`, and
`removed` actions and retains up to 100 entries. These are attribution
records, not stored copies of older file contents. An `artifact_changed`
event's `promptId` identifies the mutation's daemon turn, which can differ
from the artifact's latest `turnId`; an unscoped mutation has no prompt ID.
See the [design note](../design/daemon-session-artifacts/artifact-turn-attribution.md)
for restore, fork, and hook correlation behavior.

### Workspace session artifact library

`workspace_artifact_library` additionally advertises workspace-wide queries and
batch operations:

| Method | Route                                            | Input                                                                           |
| ------ | ------------------------------------------------ | ------------------------------------------------------------------------------- |
| GET    | `/workspaces/:workspace/artifact-library`        | All live, unloaded, and archived sessions in the workspace                      |
| POST   | `/workspaces/:workspace/artifact-library/query`  | `{ "sessionIds": ["session-id"] }`                                              |
| POST   | `/workspaces/:workspace/artifact-library/delete` | `{ "artifacts": [{ "sessionId": "session-id", "artifactId": "artifact-id" }] }` |

Both POST bodies are strict objects containing 1–100 entries. Duplicate IDs or
pairs are processed once. Query responses are
`{ "v": 1, "sessions": [<session artifact envelope>], "errors": [<member error>] }`.
Each member error contains `sessionId`, `status`, `code`, and `message`. Full
discovery omits absent/foreign sessions; an explicit query reports them. Other
member failures remain explicit while successful sessions are returned.

With `workspace_artifact_library_stream`, every artifact-library session
envelope (including the existing single-session GET) additionally contains:

```json
{
  "session": {
    "displayName": "Task title",
    "createdAt": "2026-10-26T00:00:00.000Z",
    "archiveState": "archived",
    "sourceType": "scheduled_task",
    "sourceId": "task-id"
  }
}
```

`displayName` and `sourceId` are optional. `createdAt` is the original session
creation time, including after resume; it is not an artifact timestamp.
`archiveState` is `active` or `archived`. Source types are open strings and
missing attribution becomes `default`. Sources such as `resource_inspection`
are preserved so clients can explicitly exclude them. A source ID is paired
with its original source type. Names follow the current live title or persisted
custom title/first prompt. The generic `/session/:id/artifacts` response is
unchanged.

The full GET and selected-session POST also accept `Accept: text/event-stream`.
Without that negotiation they return the JSON response above. Use fetch-based
streaming for POST; check the capability and response content type on older
daemons. The finite SSE sequence is:

| Event           | Data                                                                             |
| --------------- | -------------------------------------------------------------------------------- |
| `start`         | `{ "v": 1, "total": <candidate sessions> }`                                      |
| `session`       | One complete artifact-library envelope including `session`                       |
| `session_error` | `{ "v": 1, "sessionId": "...", "status": 404, "code": "...", "message": "..." }` |
| `complete`      | `{ "v": 1, "total": 10, "succeeded": 8, "failed": 1, "skipped": 1 }`             |
| `error`         | Fatal `{ "v": 1, "status": 503, "code": "...", "message": "..." }`               |

Results arrive in completion order with up to four concurrent session reads;
a slow session does not block other workers. JSON retains selection order.
Full-query absent/foreign sessions count as `skipped`; explicit-query failures
emit `session_error`. `total` counts candidates, not artifacts. Only `complete`
marks a finished scan. Fatal `error` or disconnection without `complete` means
partial results; there is no replay cursor, automatic reconnect, or subscription.
Heartbeat comments may occur while waiting. Initial failures use ordinary HTTP
status codes; after SSE headers, fatal errors are stream events. A disconnected
request stops dispatching new reads; already running shared cache loads may
finish. Backpressure bounds pending result frames and does not hold archive
barriers while waiting for the client.

Batch removal returns `{ "v": 1, "results": [...] }`. Each result contains
`sessionId` and `artifactId`, plus either the existing mutation envelope
(`v`, `changes`, optional `warnings`/`warningDetails`) or
`error: { status, code, message }`. Missing artifacts are idempotent empty
changes. Clients must inspect every result and persistence warning; a 200 batch
response does not mean every member succeeded. Removal is grouped by session,
is not transactional across sessions, preserves actual files, and requires
the same strict operator authority as single-artifact removal. Invalid input
returns 400 `invalid_artifact_library_request`; workspace-level errors retain
ordinary HTTP status codes.

Live artifacts and titles come from the bridge; bounded persisted identity
metadata preserves original creation time and source attribution. Unloaded
metadata, including empty results, is
cached per runtime with a 32 MiB serialized-size budget. Unchanged files are not
replayed on repeated queries or after a TTL. Transcript and ownership metadata
identities are checked on each read; changed entries are rebuilt. Candidate
discovery is cached by directory identity and refreshed on the first query at
least two seconds after a completed scan, including when directory timestamps
do not change. This filename-only refresh preserves unchanged artifact caches.
Concurrent cold reads share a load; each request processes up to four sessions
at a time.
Admitted unchanged entries are retained; new results exceeding the budget are
returned uncached so repeated full scans do not evict the whole cache. Those
uncached sessions, or a daemon restart, require reconstruction. This avoids
repeated JSONL parsing for cached entries, but filesystem checks and response
size still scale with the workspace. Cold file availability retains the existing
metadata-only semantics.

The existing single-session artifact-library GET shares this same cache with
full and batch queries, adding only the `session` summary to its response and
retaining existing error shapes. Warming one
route benefits the others; single and batch removal invalidate the shared
entry. Title-only transcript appends and archive moves also refresh metadata;
live titles are read on each request without waiting for disk persistence. Live
persisted metadata and cold envelopes share the same 32 MiB budget, and live/cold
transitions rebuild the entry. A cached envelope's `generatedAt` is its projection
creation time.

`session_artifact_library` advertises these persisted-workspace-scoped endpoints:

| Method | Route                                                             | Result                                                                                               |
| ------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| GET    | `/workspaces/:workspace/session/:id/artifact-library`             | The session artifact envelope, including persisted registrations for unloaded and archived sessions. |
| DELETE | `/workspaces/:workspace/session/:id/artifact-library/:artifactId` | The artifact mutation result. An already-absent registration returns `changes: []`.                  |

The workspace selector resolves to a trusted runtime. Both routes reject ambiguous live owners and a live owner in another runtime before accessing artifacts. They participate in the internal runtime activity barrier; reads hold the shared session archive barrier and removals hold it exclusively. Neither route loads an agent or unarchives the session. Deletion requires daemon operator authority through the strict mutation gate; it does not require `X-Qwen-Client-Id`. The existing client-owned artifact endpoints keep their authorization rules.

Cold reads replay persisted artifact records and return metadata and locators such as workspace-relative `workspacePath`, `managedId` or `url`. They preserve recorded timestamps and report per-artifact compatibility warnings without marking successful persistence unavailable. `limits.maxArtifacts` describes the live store's registration limit; a cold projection does not evict historical registrations to enforce that limit.

Cold deletion appends a durable explicit tombstone. It preserves workspace files and releases unreferenced daemon-managed web-preview snapshot references using the existing best-effort cleanup. Live deletion can return HTTP 200 with `changes: []`, `warnings` and `warningDetails` if persistence fails; callers must inspect the result and retain the registration. Cold write failures are returned as errors.

Both routes return `409 artifact_library_unavailable` when artifact persistence is disabled. Unknown sessions return `404 session_not_found`; foreign-project storage is treated as not found, and ambiguous or non-regular storage returns `409 session_storage_conflict`. Incomplete conversation records or a non-authoritative mutation journal return `409 session_transcript_corrupt`, distinct from a concurrent writer's `session_transcript_changed`. Reads above 64 MiB return 413. Cold managed-execution mutation returns `409 artifact_mutation_requires_managed_authority`. Existing workspace ownership and lifecycle error responses also apply.

### `GET /workspace/:id/sessions` and `GET /workspaces/:workspace/sessions`

List sessions whose canonical workspace matches `:id` or `:workspace`. The path parameter first resolves as an exact workspace id and then as a URL-encoded absolute cwd. Primary workspaces include the existing persisted/live merge: the default list is active sessions from `chats/`; pass `archiveState=archived` to list archived sessions from `chats/archive/`. Trusted non-primary workspaces include active persisted sessions from their own `chats/` store and merge matching live summaries without duplicates; if no active persisted sessions exist, the route preserves the previous live-only cursor behavior. Trusted non-primary workspaces also support `archiveState=archived`, the organized `view=organized` list, and `group` filters, reading from their own `chats/`, `chats/archive/`, and session-organization stores; a combined `view=organized&archiveState=archived` query returns only archived sessions without a live merge. Registered untrusted non-primary workspaces support the same list, filter, and pagination shapes but return persisted entries only: the daemon does not query the live bridge or populate pending interactions, turn errors, or client state from the runtime. Persisted defaults such as `clientCount: 0` and `hasActivePrompt: false` remain present for wire compatibility. Missing storage returns an empty list. The plural route still returns `403 { code: "untrusted_workspace" }` for an untrusted primary; legacy primary routes keep their existing compatibility behavior. `archiveState=all` is not supported in v1. The legacy recent list of a primary or persisted-backed workspace — the default list and `archiveState=archived` — accepts a legacy numeric `cursor` (a bare mtime position) and answers with an opaque persisted cursor `"<mtime>|<name>"` on every page that has more results, whether or not the page ends inside a group of files sharing an mtime; a bare numeric mtime is accepted only as legacy input. Callers must round-trip the returned token verbatim rather than parse it. The `view=organized` list and the `parentSessionId` / `sourceType` filtered lists page with their own opaque activity cursors, described below, and reject a numeric `cursor` with `400 { code: "invalid_cursor" }`. The no-persisted trusted non-primary live fallback keeps its existing opaque live cursor.

```bash
curl http://127.0.0.1:4170/workspace/$(jq -rn --arg c "$PWD" '$c|@uri')/sessions
curl http://127.0.0.1:4170/workspace/$(jq -rn --arg c "$PWD" '$c|@uri')/sessions?archiveState=archived
curl http://127.0.0.1:4170/workspaces/<workspace-id>/sessions
```

When `workspace_qualified_rest_core` is advertised, workspace-scoped session batch operations, group CRUD, and session organization mutation are available under `/workspaces/:workspace/sessions/{delete,archive,unarchive}`, `/workspaces/:workspace/session-groups`, and `/workspaces/:workspace/session/:id/organization`. For an untrusted secondary, group GET remains available; every group, session, and organization mutation remains trust-gated. Workspace-less batch and organization mutation routes remain primary-workspace-only for compatibility.

The `liveOnly=1` list reads the workspace bridge instead of `chats/`, so closed persisted history cannot crowd live sessions out of the first page. It requires a trusted workspace and does not accept the persisted-only filters: combining it with `view`, `archiveState=archived`, `groupByParent=true`, `parentSessionId`, `sourceType`, `sourceId`, or `sortBy=lastUserPromptAt|recencyAt|archivedAt|alphabetical` returns `400 { code: "invalid_session_live_only_filter" }`. Any value other than `1` returns `400 { code: "invalid_session_live_only" }`.

Query parameters:

| Field           | Required | Notes                                                                                                                                                                                                                                                                                                                                                        |
| --------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `archiveState`  | no       | `active` (default) or `archived`. Any other value returns `400 { code: "invalid_archive_state" }`.                                                                                                                                                                                                                                                           |
| `cursor`        | no       | Pagination cursor from the previous response.                                                                                                                                                                                                                                                                                                                |
| `size`          | no       | Page size (default 20, clamped to 1–500). Invalid values return `400 { code: "invalid_cursor" }` or the existing page-size validation.                                                                                                                                                                                                                       |
| `view`          | no       | Omit for the legacy recent list. `organized` opts into server-side pinned/group ordering and adds optional organization fields. Any other value returns `400 { code: "invalid_session_view" }`.                                                                                                                                                              |
| `group`         | no       | Only meaningful with `view=organized`. `all` (default), `pinned`, `ungrouped`, or a custom group id. Unknown group ids return `404 { code: "group_not_found" }`.                                                                                                                                                                                             |
| `groupByParent` | no       | `true` ranks active parents by the latest activity among visible descendants before pagination; requires `session_parent_activity_sort`. Returns derived `groupSortAt` on promoted rows without changing stored times. Not applied to archived lists or `createdAt`/`archivedAt`/`alphabetical` sorting; `groupByParent=true` is rejected with `liveOnly=1`. |
| `liveOnly`      | no       | `1` lists only sessions currently live in the workspace bridge, ignoring persisted history. Requires a trusted workspace and rejects the incompatibilities described above.                                                                                                                                                                                  |

Response:

```json
{
  "sessions": [
    {
      "sessionId": "<uuid>",
      "workspaceCwd": "/canonical/path",
      "createdAt": "2026-05-17T08:30:00.000Z",
      "displayName": "My Session",
      "clientCount": 2,
      "hasActivePrompt": false,
      "isArchived": false
    }
  ],
  "nextCursor": "1772251200000|<uuid>.jsonl"
}
```

Session summaries may include `lastUserPromptAt`, the ISO 8601 recorded time of the latest genuine user input on the effective main transcript branch. This includes persisted human mid-turn input, attachment-only questions and voice input. Assistant output, system notifications, cron/Goal execution, sidechains and inherited fork history do not advance it. It is independent of `updatedAt` activity and is omitted when no qualifying record has a valid timestamp; absence must not be replaced with creation time or current time. Cold metadata recovery omits the field when the transcript exceeds the canonical 256 MiB index limit; that case does not scan the full history or fail the catalog page, and absence must not be interpreted as proof that no user input exists. The single-session status route and batch catalog expose the same optional metadata from the owning persisted workspace. The memory-only live-state route does not read or expose it. Default cold enrichment reads only returned rows and reuses canonical transcript projection. Successful persisted human inputs update owner-scoped daemon memory through ACP notifications; ordinary assistant/automatic appends preserve the hot scalar, independently of catalog cache TTL. File replacement/truncation, rewind/deletion and new owner registration trigger recovery. On filesystems reporting no verifiable inode, a changed warm snapshot omits the optional value without rescanning until a human notification or cold recovery re-establishes it. Workspace session-list queries, standalone session-list queries and batch catalog options accept `sortBy=updatedAt|lastUserPromptAt|recencyAt|createdAt|archivedAt|alphabetical` (optional, default unchanged). `lastUserPromptAt` requires the advertised `session_last_user_prompt_sort` capability, sorts the complete eligible candidate set descending before pagination, places unknown times last, and breaks ties by session id. Organized views retain pinned-first placement. Cursors are bound to the selected sort and cannot be reused across sorts. Unknown sort values return 400. Question sorting cold-recovers the full eligible time index with two concurrent reads and reuses retained scalars without per-row file reads on warm requests; scope eviction (100,000 scalars, 64 scopes maximum) evicts complete least-recently-used scopes. Warm sorting reflects observed writer updates; unobserved external changes require explicit recovery, owner registration or eviction. The Web Shell retains host-scoped sort preferences; its default recent-session order uses recency when the host advertises `session_recency_sort`, with the older activity order available explicitly.

`session_created_at_sort` enables `sortBy=createdAt` for workspace, standalone and batch catalogs, including live-only workspace lists. Sort by descending creation time before pagination, with zero for missing or invalid values and session ID for ties. Organized lists retain pinned-first order. Activity updates do not change this order. See the [creation time design](../design/session-created-at-sort.md).

`session_archived_at_sort` advertises durable `archivedAt` timestamps on archived session summaries (recorded in `<chatsDir>/archive/archive-meta.jsonl` and compacted generation files `<chatsDir>/archive/archive-meta.gen-<N>.jsonl`, forwarded on REST, batch catalog, standalone, and ACP `session/list` summaries; omitted for active and pre-upgrade legacy archived sessions without fabricating from file mtime) and enables `sortBy=archivedAt` (archived queries only) and `sortBy=alphabetical` across workspace, standalone, and batch session catalogs. `sortBy=archivedAt` sorts recorded archive times descending before legacy archived sessions (which fall back to `updatedAt`/`createdAt` descending) with `sessionId` ties; `sortBy=alphabetical` sorts titled sessions case-insensitively A–Z ahead of untitled sessions with `sessionId` ties. Requests combining `sortBy=archivedAt` with `archiveState !== 'archived'`, or `sortBy=archivedAt|alphabetical` with `liveOnly=1`, return `400`. Cursors remain bound to the requested `sortBy` and cannot be reused across sorts. See the [archived conversations design](../design/2026-11-25-web-shell-archived-conversations.md).

`session_recency_sort` advertises the optional ISO 8601 `recencyAt` field and the explicit `sortBy=recencyAt` query for workspace, standalone, and batch session catalogs. The field records the start of the latest logical turn, rather than the latest mutation. A new user or automatic turn advances it; retries, question/permission continuations, restore, streamed output, tool results, completion, and metadata maintenance do not. Session creation initializes it. See the [recency design](../design/session-recency.md) for turn boundaries and compatibility details.

Recency sorting enriches all eligible candidates before pagination, uses descending recency with session-id ties, preserves organized pinned-first order, and binds the cursor to its sort selection. It never falls back to file mtime: historical sessions use the latest canonical user-input timestamp floored at creation time, or creation time when no reliable user timestamp is available. Trusted reads checkpoint that fallback once; read-only workspace inspection does not write sidecars. This is a historical approximation, not a claim to recover old automatic turns exactly. Updating to an older writer that does not maintain recency cannot keep the new field current.

The default API sort and `updatedAt` semantics remain unchanged. Default list and search responses enrich only returned rows with recency; the recency sort resolves the full candidate set. Runtime status and the memory-only live-state response also carry the optional field. A new-turn notification makes the same persisted timestamp visible to live clients; clients must not derive recency from `updatedAt` or completion events. Older daemons omit the capability, and clients should keep their existing sorting instead of sending an unsupported option.

`session_parent_activity_sort` enables `groupByParent=true` on workspace session lists and batch catalog options for `recencyAt`, `updatedAt`, and `lastUserPromptAt` ordering. The daemon computes each visible family's maximum activity across the parent and descendants in the same workspace and source scope, promotes ancestors before pagination, and sets derived `groupSortAt` only on promoted rows without changing stored timestamps. Pinned-first placement is preserved; archived lists and `createdAt`/`archivedAt`/`alphabetical` ordering leave the query ungrouped. Cursors are bound to grouping and reject reuse across modes. See the [sidebar family activity design](../design/2026-12-17-sidebar-family-activity.md).

With `view=organized`, the daemon reads `<Storage.getProjectDir(cwd)>/session-organization.v1.json`, returns pinned sessions first, then activity time descending, and then `sessionId` for stable ties. The organized cursor is opaque base64url JSON and must not be reused with the legacy recent list. `pinned` is a virtual filter, not a group. `groupId: null` means ungrouped. Archived sessions keep their organization metadata, but `archiveState=archived&view=organized` still returns only archived sessions.

Activity-ordered cursors — the organized view and the `parentSessionId` / `sourceType` filtered lists — are not snapshot-isolated, and a trusted active list orders rows by the later of the transcript mtime and the live activity watermark. A live watermark is in-memory only, so a session's key can regress to its mtime when the live entry retires between two page fetches. The cursor compensates: it carries the identities already emitted at a live-derived key — retaining them while the row is absent from a page's collection and while a pin flip could re-admit them — and excludes them for the rest of the pass, so live-derived key movement returns a session at most once per pass. The guarantee is scoped to the carry: it is bounded at 64 identities (excess identities in one pass degrade to an at-most-once duplicate rather than an error), and a persisted-only row emitted before its pin state changed is never carried, so an unpin between fetches can return that row a second time exactly as before this field existed. Callers that accumulate pages should therefore always key rows by `sessionId`, not only in the over-64 case. Rows can still move or be skipped under concurrent activity, exactly as before; a caller that needs a coherent view reloads from the first page after an activity change.

Additional fields may appear on each session when `view=organized`:

```json
{
  "isPinned": true,
  "pinnedAt": "2026-07-04T12:00:00.000Z",
  "groupId": "018f..."
}
```

Trusted active lists include live daemon overlay fields such as `clientCount`, `hasActivePrompt`, `activeWorkState`, and `retryStatus` (the ephemeral model-retry backoff state emitted as `retry_status`, omitted when no retry wait is active). Untrusted-secondary and archived lists are storage-only: live overlay fields remain absent or false, and archived entries set `isArchived` to `true`. Empty array (not 404) when no sessions exist — a session-picker UI shouldn't error just because the workspace is idle.

### `POST /sessions/catalog`

Read independently paginated session catalogs for several registered workspaces in one request. Pre-flight `session_catalog_batch` once; older daemons retain the workspace-qualified session-list and group endpoints. Each batch member has persisted-workspace ownership: authentication and request admission are process-global, while each entry resolves and reads only its owning workspace. It never registers a workspace, creates a session, starts ACP, or falls back to the primary runtime.

```json
{
  "workspaces": [
    {
      "workspace": "workspace-a",
      "cursor": "previous-a-cursor",
      "etag": "W/\"sl-previous-a\""
    },
    { "workspace": "/canonical/workspace-b" },
    { "workspace": "/canonical/workspace-c" }
  ],
  "options": {
    "size": 20,
    "archiveState": "active",
    "view": "organized",
    "group": "all"
  },
  "includeGroups": true
}
```

`workspaces` is an ordered array of 1–64 `{ workspace, cursor?, etag? }` entries, or `"all"` to select all public registered workspaces. Selectors resolve as exact ids before canonical absolute paths. `all` excludes internal Conversations and removed entries, includes temporarily unavailable entries, and fails if more than 64 entries would be selected; callers must then split explicit selections. An empty public registry returns an empty result. Explicit internal selectors return an entry error without booting the internal runtime. The optional `etag` is the weak validator returned by the previous full response for the same workspace, cursor, filters, page size, sort, archive state, and `includeGroups` value; it is limited to 256 characters. The validator hashes the canonical member representation independent of whether `workspace` was addressed by id or canonical cwd, and wildcard `"*"` is ignored rather than emitting a synthetic 304. Omit it when that exact member representation has not been read before. Older daemons reject the additive field, so clients learning validators must not send them speculatively to a daemon that has never returned one.

Shared `options` accept `size` (integer 1–100, default 20), `archiveState`, `view`, `group`, `sortBy`, `groupByParent`, `parentSessionId`, `sourceType`, and `sourceId` with the existing list filters and combinations. `group` and `parentSessionId` are limited to 256 characters. `includeGroups` defaults to false. Each workspace has its own cursor. Batch default pages use activity ordering and opaque cursors, including for live-only sessions; these cursors are not interchangeable with the persisted list cursors described above. Continue with that entry's returned `cwd` and `nextCursor`, preserving the filters. There is no global sort or global pagination cursor.

```json
{
  "workspaces": [
    {
      "workspace": "workspace-a",
      "workspaceId": "workspace-a",
      "cwd": "/canonical/workspace-a",
      "ok": true,
      "status": 304,
      "notModified": true,
      "etag": "W/\"sl-previous-a\""
    },
    {
      "workspace": "/canonical/workspace-b",
      "workspaceId": "workspace-b",
      "cwd": "/canonical/workspace-b",
      "sessions": [],
      "etag": "W/\"sl-current-b\"",
      "groups": {
        "groups": [],
        "colorOptions": ["red", "orange", "yellow", "green", "blue", "purple"]
      }
    },
    {
      "workspace": "/canonical/workspace-c",
      "error": {
        "code": "workspace_not_found",
        "message": "Workspace is not registered with this daemon.",
        "status": 404
      }
    }
  ]
}
```

The result preserves selection order and the original selector as `workspace`. Successful full entries include canonical `cwd`, `workspaceId`, the existing page fields (`sessions`, optional `nextCursor`, `truncated`, and `liveMergeFailed`), and an optional `etag`. The validator hashes the canonical member: the full member without the echoed `workspace` selector and without the `etag` property itself. It is therefore independent of whether the selector addressed the workspace by id or by canonical cwd, and two full members differing only in the echoed selector share one validator while differing in bytes. A matching conditional entry instead returns `{ workspace, workspaceId, cwd, ok: true, status: 304, notModified: true, etag }` without `sessions`, `groups`, or `nextCursor`. This member-level `status` is a compact replay instruction, not an HTTP 304: the batch envelope remains HTTP 200, and every catalog response emitted by the route or its JSON body parser — the `200` envelope, the `400` rejections, and a `413` oversized request body — carries `Cache-Control: no-store`, while different members can independently return full pages, `notModified`, or errors. Clients must retain the previous full member and its cursor/options to replay it; if that cached representation is unavailable, retry the member without `etag` rather than interpreting `notModified` as an empty page. Every returned session's `workspaceCwd` is normalized to its enclosing entry's canonical `cwd`. When requested, `groups` contains the complete group catalog; group identities are scoped to their enclosing workspace. Group reads retain the existing normalization and warn-and-empty fallback for malformed or unreadable organization stores. Failed entries contain `error: { code, message, status }` and resolved identity when available, without a successful empty `sessions` list. Valid batches return HTTP 200 even when some entries fail. Malformed request envelopes return HTTP 400 before storage reads.

Unknown, internal, and removed workspaces produce `404 workspace_not_found`; unavailable or changed runtime generations produce `503 workspace_runtime_unavailable`; an untrusted primary produces `403 untrusted_workspace`. Untrusted secondaries keep the existing persisted-only catalog policy without live bridge reads, repair writes, or debug-session logging. Thrown cursor and group failures retain their existing codes; other thrown read failures become `500 session_catalog_failed`. Trusted active entries can merge existing live bridge state; archived entries remain storage-only.

The daemon runs at most four workspace reads concurrently per batch, limits selectors to 4096 characters and cursors to 16384 characters, and caps each serialized successful entry at 512 KiB. An oversized entry returns `413 catalog_response_too_large`; reduce `size` or omit groups before retrying. This bounds a batch response to approximately 10 MiB plus envelope/error overhead. Client disconnect cancels pending reads and prevents additional workspace reads from starting. The existing daemon JSON body limit and persisted scan limits also apply. Catalog requests use the read rate-limit tier.

### `POST /sessions/recovery`

List sessions whose recovery classification is interrupted, without loading them: a session is listed when an undismissed prompt is still `in_flight` and unsuperseded, or when no such `in_flight` remains and the newest undismissed terminal is a lifecycle interruption. A session dismissed through `POST /sessions/recovery/dismiss` is omitted even while its newest prompt record remains unsettled, until a newer prompt id is admitted and interrupted. Suppression is bounded by the same 64 KiB classification tail as the rest of the scan: the scan is single-read, so once further traffic pushes the watermark out of that window, a later cold-load reconciliation that appends a lifecycle terminal for an already-dismissed prompt id can list the session again. Pre-flight `caps.features.includes('restart_recovery')`. The strict body is `{ "workspaces": ["workspace-id", "/absolute/workspace/path"], "sinceMs": 86400000 }`; `sinceMs` is optional and defaults to 24 hours, clamped to 30 days. The response is `{ "workspaces": [...] }` in request order.

Each successful entry contains the original `workspace` selector, canonical `workspaceId` and `cwd`, `v: 1`, `items`, and `truncated`. `items` is ordered newest first and carries `sessionId`, `lastActivityAt` (ISO timestamp of the newest undismissed prompt record in the bounded tail, including a superseded orphan), and `interruption`: `in_flight` when an undismissed prompt's latest record in the bounded tail has no terminal and was not superseded by a later prompt's `completed` terminal, otherwise the newest undismissed terminal's `code` (`daemon_shutdown`, `daemon_lost`, `channel_closed`, ...) when it is a short lowercase identifier, or `interrupted` when no code was recorded or the code does not match that shape. Records are reduced per `promptId` within the bounded 64 KiB tail, so a queued prompt still `in_flight` behind an earlier completing prompt stays listed, while a historical orphan `in_flight` whose admission preceded a later prompt that reached `terminal: 'completed'` under single-session FIFO execution is treated as superseded and does not keep the session stuck. A `recovery_dismissed` watermark suppresses every `promptId` that appeared before it in the tail (including any terminal appended for those same prompt ids by later cold-load reconciliation, even when that prompt's admission has already aged out of the tail); only brand-new prompt ids admitted after the watermark surface the session again. Suppression is bounded by the same 64 KiB classification tail as the rest of the scan: the scan is single-read, so once further traffic pushes the watermark out of that window, a later cold-load reconciliation that appends a lifecycle terminal for an already-dismissed prompt id can list the session again. An `in_flight` record older than the tail is not recovered by this scan. A record whose timestamp cannot form an ISO value is treated as unreadable. A terminal `error` with `code: 'daemon_shutdown'`, `'daemon_lost'`, or `'channel_closed'` is treated as an interruption; when no unsuperseded undismissed `in_flight` remains, settled, cancelled, dismissed, other errored, archived, and unreadable sessions are omitted. The scan also consults only the in-memory live summary and omits a session whose prompt is active or queued; it never loads one. At most 200 items are returned per workspace; `truncated` reports that more than 200 visible interrupted items survived project and source filtering. Enumeration lists `<sessionId>.ledger.jsonl` sidecars directly from the active chats directory (one directory read, no file-count cap, no transcript reads), filters out ledgers whose modification time is older than the requested window, and reads the bounded tail of each in-window ledger. To avoid repeating directory listings and historical `lstat` sweeps across workspaces on every batch call, the daemon maintains a bounded per-chats-directory in-memory mtime-ordered ledger index storing window-independent ledger verdicts. Each request validates the directory's device, inode, mtime and ctime, reconciles by listing whenever they changed or the last mutation still falls inside the coarse-clock window, and re-reads only ledgers whose inode, size, mtime or ctime changed, ledgers whose mtime still falls inside the coarse-clock window, and ledgers a previous request's narrower window left without a verdict; a non-empty ledger whose tail read yields no evidence is retried on the next request and then on a bounded backoff instead of being cached as unreadable. Daemon ledger appends invalidate that single session synchronously, while archive, unarchive, delete and move are detected from the directory's own timestamp change. Non-persistent `fs.watch` shortens detection where supported, a short TTL bounds it elsewhere, and entries survive TTL expiry so an unchanged ledger is not re-read after an idle gap. Workspace trust, runtime generation, live-active suppression and bounded transcript visibility checks are still evaluated fresh per request; batch members run with bounded concurrency and return in request order. Bounded transcript and creation-metadata reads run only on interrupted candidates to verify project membership, active regular-file identity, and exclusion of live or persisted `agent` / `agent-host` sources. It never loads a session or replays history, and the response carries no prompt text, tool names, or `canContinue`. For a legacy session with no explicit creation source, the fallback fully recovers every non-empty physical line in the bounded transcript tail with the shared canonical JSONL reader. Complete `}{`-glued object records remain eligible; torn or otherwise incomplete records make the source indeterminate and cannot be continued. When a clipped first fragment leaves no complete record, one additional 64 KiB prefix is read to locate and validate that record's boundary. Failure to establish complete evidence in that bounded context remains `metadata_unreadable`, so a complete large final record is not confused with a clipped-only tail.

Each failed entry contains `workspace`, optional resolved `workspaceId` and `cwd`, and `error: { code, message, status }`. Unknown, internal, or removed selectors return `404 workspace_not_found`; unavailable or replaced runtime generations return `503 workspace_runtime_unavailable`; untrusted workspaces return `403 untrusted_workspace`; unexpected read failures return `500 restart_recovery_failed`. Invalid envelopes, extra keys, empty arrays, more than 20 selectors, non-positive `sinceMs`, and selectors longer than 4096 characters return HTTP 400 `invalid_restart_recovery_batch_request`. Valid batches return HTTP 200 and `Cache-Control: no-store` even when some entries fail.

### `POST /sessions/recovery/continue`

Continue selected restart-interrupted sessions in one request. Pre-flight `caps.features.includes('restart_recovery')`. The strict body is `{ "sessions": [{ "workspace": "workspace-id-or-cwd", "sessionId": "..." }], "confirmToolTurn": false }`; at most 10 sessions are accepted. The route processes entries serially and returns `{ "results": [...] }` in request order.

Each result contains `workspace`, `sessionId`, and `status`: `accepted`, `not_continuable`, `confirmation_required`, `rejected`, or `error`. Accepted results carry `kind` (`interrupted_prompt` or `interrupted_turn`), `promptId`, and optional `lastEventId`/`eventEpoch`. `not_continuable` carries `already_moved` when the recovery classifier answers `settled` — no unsuperseded undismissed `in_flight` remains and the newest undismissed terminal is completed, cancelled, or an unrelated error, or an earlier dangling `in_flight` was superseded by a later completed prompt, or the session was dismissed through `POST /sessions/recovery/dismiss` (both of the latter keep their on-disk records), `no_evidence` when no readable ledger exists, `virtual_subagent` when the id names a virtual subagent session, `invalid_session_id` when the id does not match the persisted session-file shape, or `hidden_session` when the persisted, live, or restored source is the machine-owned `agent` or `agent-host` type, and `metadata_unreadable` when creation metadata cannot be read and the source is indeterminate; a known `kind` is included when available. Undismissed lifecycle terminals `daemon_shutdown`, `daemon_lost`, and `channel_closed` remain recoverable. A classifier veto, such as `degraded_history` or an active turn, carries `kind` and no `code`. `confirmation_required` carries `cancellation_confirmation` when the turn may have been cancelled intentionally, or `tool_turn` when `kind` is `interrupted_turn` and `confirmToolTurn` was not `true`. A `cancellation_confirmation` result cannot be confirmed by this batch; continue that session from the conversation. `rejected` means the live bridge refused admission after the pre-check. `error` carries `workspace_not_found`, `untrusted_workspace`, `workspace_runtime_unavailable`, `session_not_found`, `daemon_draining`, `session_archiving`, `session_id_conflict`, `session_workspace_conflict`, `session_id_admission_unavailable`, `restore_in_progress`, or `continue_failed`; the draining, archiving, and `restore_in_progress` codes are transient and can be retried when the condition clears. `restore_in_progress` means the restore core fenced the id: an in-flight restore of the same session, or an abandoned registration whose cleanup has not settled. It carries the same `reason` discriminator as the single-session mappers (`restore_in_progress` or `awaiting_abandoned_cleanup`), `retryable: true`, and `retryAfterSeconds`. On this route `session_id_conflict` is always a pending caller-supplied-id create for the same id, answered by the shared admission layer before the restore core's fence, and it clears once the create finishes — retry the member then. A live owner in another runtime is reported as `session_workspace_conflict` instead, and a concurrent restore of the same id is the `restore_in_progress` fence above, not a conflict. `retryable` is set only on `restore_in_progress`; `daemon_draining` and `session_archiving` are retryable in nature but carry no flag, matching the single-session mappers, so a client must not gate its retry loop on that field alone. The single-session `409 restore_in_progress` carries `reason`, `retryable`, `activeAction` and `requestedAction` in its body and sends the hint as a `Retry-After` header; the batch member carries the hint inline as `retryAfterSeconds` because one response covers many sessions.

The route cold-loads each selected session through the same restore core as `POST /session/:id/load` when it is not live. That cold load is unpaged first, so an ordinary session seeds its whole replay into the in-memory replay window an unpaged attach and rewind both read, rather than a 100-record page; the window itself stays byte-capped by `--compacted-replay-max-bytes` and carries a `compactedReplay[0]` `history_truncated` marker when the replay does not fit, so this is not a completeness guarantee. Only a transcript the unpaged envelope refuses — the all-replay ceiling, or the envelope's own byte/update budget reported as `transcript_page_too_large` — retries once with a bounded recent page, which seeds recent history plus a pagination anchor. It resolves the runtime only from the request's workspace selector, applies workspace trust, runtime-generation, and archive-coordination guards, holds the archive shared lock around the ledger re-read, restore, and dispatch, and never falls back to the primary runtime. Unlike `POST /session/:id/continue`, it does not resolve ownership from the session id or divert a standalone session through `standaloneSessionService`. It releases the cold load's temporary restore attachment when the continuation request returns, whether accepted or rejected. An accepted request admits the prompt first, so the pending prompt keeps the session open; the route does not keep a client attached or create an SSE subscription. Continuation runs through ordinary prompt admission, so a session with an active prompt is rejected. The bridge revalidates the route-authorized interruption classification and the selected runtime generation after its asynchronous pre-check, and forwards the generation assertion to the queued prompt's `assertCanDispatch` boundary. This keeps a changed tool-turn classification or a closed generation from being admitted from a stale route snapshot. `degraded_history` is never continued. A selection larger than 10, empty sessions, missing fields, or extra keys return HTTP 400 `invalid_restart_recovery_continue_request`. Valid batches return HTTP 200 and `Cache-Control: no-store`; one failed entry does not stop the rest.

### `POST /sessions/recovery/dismiss`

Persistently dismiss selected restart-recovery inbox entries in one request without loading or continuing them. Pre-flight `caps.features.includes('restart_recovery_dismiss')`. The strict body is `{ "sessions": [{ "workspace": "workspace-id-or-cwd", "sessionId": "..." }] }`; at most 10 sessions are accepted. The route processes entries serially and returns `{ "results": [...] }` in request order.

Each result contains `workspace`, `sessionId`, and `status`: `dismissed`, `already_settled`, `rejected`, or `error`. `dismissed` means a non-terminal `{"v":1,"kind":"recovery_dismissed","at":...}` watermark was appended to the existing regular ledger file via no-follow append (never creating a missing file or following a symlink) and the recovery cache was invalidated synchronously so subsequent `POST /sessions/recovery` calls omit the session until a newer prompt id is admitted and interrupted. The final live-session guard and the synchronous watermark append run in one event-loop turn, so a prompt admitted concurrently can only write its `in_flight` record after the watermark and surfaces the session again if it is later interrupted. Suppression is bounded by the same 64 KiB classification tail as the rest of the scan: the scan is single-read, so once further traffic pushes the watermark out of that window, a later cold-load reconciliation that appends a lifecycle terminal for an already-dismissed prompt id can list the session again. `already_settled` carries `already_moved` when the ledger is already settled or dismissed, or `no_evidence` when no readable ledger exists. `rejected` carries `session_active` when the live bridge has an active or queued prompt for the session, `virtual_subagent` or `invalid_session_id` when the id is not a persisted session-file id, `hidden_session` when the persisted or live source is `agent` or `agent-host`, or `metadata_unreadable` when creation metadata cannot be verified. `error` carries `workspace_not_found`, `untrusted_workspace`, `workspace_runtime_unavailable`, `daemon_draining`, `session_archiving`, or `dismiss_failed`. The route resolves runtime only from each member's workspace selector, enforces workspace trust, current runtime generation, and archive shared coordination, never falls back to the primary runtime, and never cold-loads the session transcript (so sessions whose transcripts exceed the 1 GiB replay/index ceiling can still be dismissed immediately). Invalid envelopes, empty arrays, selections larger than 10, missing fields, or extra keys return HTTP 400 `invalid_restart_recovery_dismiss_request`. Valid batches return HTTP 200 and `Cache-Control: no-store`; one failed entry does not stop the rest.

### `POST /sessions/live-state`

Read live-state snapshots for 1–100 explicitly selected registered workspaces in one request (advertised via `GET /capabilities` as `limits.maxSessionLiveStateBatchWorkspaces`; older daemons cap at 20). The strict body is `{ "workspaces": ["workspace-id", "/absolute/workspace/path"] }`; selectors resolve as exact workspace ids before canonical absolute paths. The response is `{ "workspaces": [...] }` in request order. Each successful entry includes its original `workspace` selector, canonical `workspaceId` and `cwd`, plus the same `v: 1`, `catalogVersion`, and complete `sessions` snapshot as the single-workspace route below. The snapshots are independent; there is no cross-workspace atomicity or merged session feed. Both routes share catalog-version exposure and cache invalidation, so alternating between them preserves the single-workspace catalog reconciliation contract. A valid batch returns HTTP 200 and `Cache-Control: no-store` even if some entries fail.

Each failed entry contains `workspace`, optional resolved `workspaceId` and `cwd`, and `error: { code, message, status }` without a successful empty `sessions` list. Unknown, alias, or removed selectors return `404 workspace_not_found`; unavailable or replaced runtime generations return `503 workspace_runtime_unavailable`; untrusted primary or secondary workspaces return `403 untrusted_workspace`; unexpected bridge failures return `500 session_live_state_failed`. Exact workspace ID or exact workspace cwd selectors of a trusted active internal live-conversation runtime are accepted so clients can read Live workspace live state; aliases of internal entries remain `404 workspace_not_found`. A successful entry exceeding 512 KiB returns `413 live_state_response_too_large`. Invalid envelopes, extra keys, empty arrays, more than 100 selectors, and selectors longer than 4096 characters return HTTP 400 `invalid_session_live_state_batch_request` before any bridge reads. The route reads only each selected active runtime's in-memory bridge, never persisted catalogs or ACP children; member reads run sequentially, and the POST is charged to the daemon read rate-limit tier.

### `GET /workspaces/:workspace/sessions/live-state`

Return the selected workspace runtime's memory-only live-session snapshot plus an in-memory catalog version, so clients can stop polling the persisted catalog at `GET /workspaces/:workspace/sessions` for volatile state such as `hasActivePrompt`, waiting flags, and `clientCount`. Pre-flight `workspace_session_live_state`; the tag is independent of `workspace_qualified_rest_core`, so older daemons advertising the broader workspace REST capability do not implement this route. The selector resolves as exact workspace id first, then as a URL-encoded absolute cwd after canonicalization, matching the other plural session routes. Exact selectors of a trusted internal live-conversation runtime are also accepted through the workspace live-compatibility seam so trusted clients can read Live workspace live state; non-exact aliases remain rejected with the ordinary workspace-mismatch error, and an inactive internal runtime returns `503 conversation_runtime_unavailable`. The route is trusted-only for primary and secondary runtimes alike: it never falls back to the primary runtime, and it does not use the permissive persisted-catalog policy that grants an untrusted secondary bounded catalog reads. The endpoint has no query parameters and performs no session storage, settings, external command, or ACP round trips, so its cost is independent of persisted session count and JSONL size; the default live-session cap keeps the response bounded, and with the cap disabled cost stays proportional only to the number of live sessions.

Response:

```json
{
  "v": 1,
  "catalogVersion": {
    "generation": "7eca3164-bce1-4f50-94d8-c842c480f213",
    "revision": 17
  },
  "sessions": [
    {
      "sessionId": "session-123",
      "clientCount": 1,
      "hasActivePrompt": true,
      "activeWorkState": "active",
      "isWaitingForPermission": false,
      "isWaitingForUserQuestion": false,
      "updatedAt": "2026-08-18T08:12:30.123Z",
      "retryStatus": {
        "attempt": 1,
        "maxRetries": 7,
        "delayMs": 15000,
        "retryAt": 1797486960000,
        "statusCode": 503,
        "phase": "http"
      }
    }
  ]
}
```

`v` is the response schema version. Every successful response includes `Cache-Control: no-store`. `sessions` is the complete, unpaginated, unordered set of sessions currently live in the selected runtime; an empty live runtime returns `200` with `sessions: []`. `clientCount`, `hasActivePrompt`, `isWaitingForPermission`, and `isWaitingForUserQuestion` are required wire fields, and missing optional bridge values project to `0` or `false`. `retryStatus` is an optional live-only model-retry backoff object (same shape as the `retry_status` SSE event and `GET /session/:id/status`); it is omitted outside an active retry wait, never persisted, and changes to it do not advance `catalogVersion` because the live snapshot already carries it. `activeWorkState` is wire-additive and absent on older daemons: `active` means the daemon owns unsettled work or the child sent a fresh non-empty hold snapshot; `idle` is emitted only for a fresh empty snapshot covering every required category; `unknown` means negotiated reporting is stale or incomplete; and `unsupported` means the child did not negotiate reporting. It does not change `hasActivePrompt`: a background shell, cron turn, or pending terminal notification is active work without becoming a foreground prompt. Static catalog fields such as display name, creation time, organization, and source metadata are deliberately excluded and remain owned by the full catalog. An absent live-state row only clears a known catalog row's volatile fields; it never deletes a persisted catalog row.

`updatedAt` is an optional daemon-observed activity watermark, present when a prompt that reached the running state has published a formal terminal in the current bridge. Except for unanswered question-restoration turns described below, it advances exactly once per such terminal — success, error, cancellation, and deadline alike — is written before the terminal event is published, and is strictly increasing per live session even when two terminals land in one wall-clock millisecond or the wall clock moves backward; a forward clock jump therefore persists until wall time catches up. It is never earlier than the session's `createdAt`: the first advance floors at creation time, so a wall-clock rollback between creation and the first terminal cannot key a row behind the `createdAt` it was already listed at. Prompt admission, queue waits, streamed updates, queue-only cancellation, heartbeats, and interaction waits never advance it. Re-presenting a persisted `ask_user_question` is also excluded: its restored prompt does not advance the watermark on completion, failure, cancellation, or timeout unless an explicit user answer or decline has resolved the restored question. Automatic abandonment on disconnect, delivery failure, or session-agent shutdown is not a user decline and preserves any existing watermark. After an explicit response, the continuing execution uses the ordinary terminal rule. Clients using the default/`updatedAt` ordering can use it to refresh the activity time of a catalog row they already hold instead of reloading the full catalog after a completed turn. Clients using `sortBy=recencyAt` must preserve the separate `recencyAt` sort key described in the session recency section; this activity watermark never advances that key. It is not a persistence acknowledgement: the recorder writes turn results asynchronously, so the value proves only that the daemon observed a running attempt settle. It is absent before the first eligible running terminal in a bridge generation — including for a session restored from disk — so absence is not a support probe, and it disappears when a daemon restart or workspace runtime replacement installs a new bridge. When both a live and a persisted summary exist for one session, full catalog responses report the later valid timestamp, so `GET /session/:id/status`, which does not perform that activity merge, may report an earlier value than a list response.

`catalogVersion` is an equality token for daemon-observed catalog changes. `generation` is a random UUID created with each bridge instance and changes on daemon restart or workspace runtime replacement; `revision` starts at zero and increases monotonically within a generation. The only supported operation is equality over the whole pair: same generation and revision means no daemon-observed catalog change, and any difference means reload the full catalog. Clients must not perform revision arithmetic or compare revisions across generations, and conservative extra increments are allowed. The version covers catalog membership and static metadata changes observed by the daemon; ordinary turn activity, prompt admission and queueing, attach/detach, and waiting-state transitions do not advance it because the live snapshot already carries the corresponding volatile fields. A successfully persisted human prompt is the exception: it advances the revision, and so does a persisted rewind or message-group deletion that clears the value, because `lastUserPromptAt` is catalog metadata the live snapshot deliberately omits. Clients that reconcile by version equality therefore reload the catalog after a persisted question, not only after membership or title changes. A changed `updatedAt` under an unchanged version is still valid and expected, and it does not invalidate the daemon's persisted-list caches. Two volatile overlay values are deliberately outside both signals: turn-error state (`hasTurnError`/`turnError`) and the pending-interaction count/content (`pendingInteractionCount`/`pendingInteractions`) neither advance the version nor appear in the snapshot, so a client that needs them must keep reading the per-session event stream or the full catalog rather than relying on this route; either field can be added wire-additively when a concrete consumer requires it. Mutations written directly by another daemon, a TUI, or an external process are not observed, so once a client stops periodic full-catalog polling those writes have no bounded discovery time and surface only after an explicit full reload, another observed catalog mutation, reconnect, or daemon/runtime replacement.

Clients reconcile a catalog bundle with a two-read handshake: read live-state A, load the full session list (plus `GET /workspaces/:workspace/session-groups` when the client consumes `session_organization`), then read live-state B. Equal A and B versions accept the bundle; differing versions mark the catalog stale and coalesce at most one trailing reload rather than entering a tight retry loop. Every accepted catalog request must be initiated after A — a request or deduplicated promise that began before A cannot satisfy the reconciliation. Version-driven reloads are single-flight per workspace and obey a non-zero background minimum interval, so sustained catalog churn cannot drive one full catalog scan per live-state poll; explicit local mutations may still request an immediate refresh through the same single-flight operation.

**Errors:**

- `400` — existing selector-validation or `workspace_mismatch` behavior for an unknown, malformed, nested, or unregistered selector; the route never resolves an unknown selector to the primary runtime.
- `403` — `untrusted_workspace` for any untrusted runtime, including an untrusted primary.
- `503` — `workspace_runtime_unavailable` with `Retry-After` for a bootstrapping, transitioning, draining, blocked, or removed runtime, or a runtime generation that closes mid-request.
- `500` — unexpected local errors use the existing bridge error mapping.

### `GET /workspace/:id/session-groups`

List user-defined session groups for a workspace. The singular GET selector accepts any registered workspace id or URL-encoded canonical cwd. The plural GET alias is also available to an untrusted secondary and reads only the organization sidecar. Plural group mutations remain trust-gated, while singular group mutations retain their primary-only compatibility behavior. Pre-flight `caps.features.includes('session_organization')`.

Response:

```json
{
  "groups": [
    {
      "id": "018f...",
      "name": "Frontend",
      "color": "blue",
      "order": 0,
      "createdAt": "2026-07-04T12:00:00.000Z",
      "updatedAt": "2026-07-04T12:00:00.000Z"
    }
  ],
  "colorOptions": ["red", "orange", "yellow", "green", "blue", "purple"]
}
```

Colors are protocol tokens only; clients localize display names. No default color-named groups are created.

### `POST /workspace/:id/session-groups`

Create a custom session group. Strict mutation gate. Pre-flight `caps.features.includes('session_organization')`.

Request:

```json
{ "name": "Frontend", "color": "blue" }
```

`name` is trimmed, must be 1-64 characters, cannot contain control characters, and is unique within the workspace by case-insensitive trimmed comparison. Duplicate names return `409 { code: "group_name_conflict" }`. `color` must be one of the returned `colorOptions`.

Response:

```json
{
  "group": {
    "id": "018f...",
    "name": "Frontend",
    "color": "blue",
    "order": 0,
    "createdAt": "...",
    "updatedAt": "..."
  }
}
```

### `PATCH /workspace/:id/session-groups/:groupId`

Update a custom session group. Strict mutation gate. Pre-flight `caps.features.includes('session_organization')`. Body fields are optional: `{ "name"?: string, "color"?: string, "order"?: number }`. Unknown group ids return `404 { code: "group_not_found" }`; duplicate/invalid names and colors use the same errors as create.

### `DELETE /workspace/:id/session-groups/:groupId`

Delete a custom session group. Strict mutation gate. Pre-flight `caps.features.includes('session_organization')`. Sessions referencing the group are cleared to `groupId: null`; pinned state is preserved. Response is `{ "deleted": true }` when a group was removed and `{ "deleted": false }` when the id did not exist.

### `POST /sessions/delete`

Hard-delete one or more persisted session JSONL files. The daemon first best-effort closes live sessions, then removes the active or archived JSONL. If both active and archived copies exist for the same id, both are removed. Worktree sidecars on both sides are cleaned; file history, subagent transcripts, and runtime sidecars are intentionally preserved.

Request:

```json
{ "sessionIds": ["<uuid>"], "requireIdle": true, "includeChildren": false }
```

`requireIdle` is optional and defaults to `false`. Clients must pre-flight `session_delete_idle_guard` before sending it. With `requireIdle: true`, a live owner whose active-work state is active, unknown, or unsupported returns that session in `errors`; the daemon does not close it, delete its transcript or attachments, or clean its worktree. `includeChildren` is optional and defaults to `false`; clients must pre-flight `session_delete_include_children` before sending it. With `includeChildren: true`, the owning runtime discovers same-workspace descendants (active, archived, and live on the bridge) for the requested `sessionIds` and enforces `requireIdle: true` on every auto-expanded descendant; active, transitioning, or active Live Voice descendants are skipped into `errors` without aborting explicit seeds. A descendant transcript whose catalog head is unreadable falls back to creation metadata to recover `parentSessionId`; transcripts whose parent cannot be determined emit a daemon warning rather than failing an unrelated parent delete. Scanned `chats` / `archive` directories must resolve within the owning project directory. Missing directories are empty; other directory errors or escapes disable automatic expansion with a warning because deletion by id can affect both locations. Two whole-request refusals occur before any per-session deletion runs: an active Live Voice session refuses the whole request with `409 live_session_active` on all three routes and must be excluded before batching; a batch whose ids are already in an archive transition when the request is admitted fails without deleting any session — returning `409 session_archiving` (`Retry-After: 5`) on the two REST delete routes (`POST /sessions/delete` and `POST /workspaces/:workspace/sessions/delete`), and a JSON-RPC error carrying `data.errorKind: "session_archiving"` (without `httpStatus` or `Retry-After`) on `_qwen/sessions/delete`. If an archive transition begins after that admission pre-check (for example, while a sibling session awaits worktree cleanup preclassification), that session is reported in the `200` response's `errors` array while earlier ids in the batch may already have been deleted — retry only the ids in `errors`, not the whole batch. A persisted session whose live child has already been reaped remains eligible for deletion.

Response:

```json
{
  "removed": ["<uuid>"],
  "notFound": [],
  "errors": []
}
```

### `POST /sessions/archive`

Archive one or more sessions. Archive is a state transition, not deletion: the JSONL moves from `chats/<id>.jsonl` to `chats/archive/<id>.jsonl`. File history, subagent transcripts, and runtime sidecars stay in place. If a session is live, the daemon first performs a strict close and requires the ACP agent's close handler to flush the chat recording; if close or flush fails, the JSONL is not moved. Pre-flight `caps.features.session_archive`.

Request:

```json
{ "sessionIds": ["<uuid>"], "resolveConflicts": true, "requireIdle": true }
```

`sessionIds` must be a non-empty string array with at most 100 ids. Duplicates are collapsed.

Response:

```json
{
  "archived": ["<uuid>"],
  "alreadyArchived": [],
  "resolvedConflicts": ["<uuid>"],
  "notFound": [],
  "errors": []
}
```

`resolveConflicts` is optional and defaults to `false`. By default, active and archived files with the same id are reported in `errors`, and neither copy is moved, removed, or overwritten. Archiving a live session still performs the strict close described above before classifying the conflict, so that close may flush queued records to the active transcript. With `resolveConflicts: true`, archive repairs the conflict only when both copies are regular transcript files that the selected workspace may maintain, including owned empty or damaged transcripts. It keeps the archived copy, removes the active copy, and reports the id in both `archived` and `resolvedConflicts`. The option does not bypass ownership checks; mixed local/foreign or otherwise ambiguous ownership is reported in `errors`, and neither copy is moved. `errors` entries have `{ "sessionId": "<uuid>", "error": "message" }`.

`requireIdle` is optional and defaults to `false`. Clients must pre-flight `session_archive_idle_guard` before sending it. With `requireIdle: true`, a live owner whose active-work state is active, unknown, or unsupported returns that session in `errors`; the daemon does not close it or move its transcript. The check and transition into closing occur in one owning-runtime control-plane turn, so new work cannot enter between them. A persisted session whose live child has already been reaped remains eligible for archive.

An archived-only session is returned in `alreadyArchived` after the daemon acquires a writer or maintenance lease to reconcile pending sidecar cleanup. If another process still holds the writer lease, the archived-only id is reported in `errors` until the lease becomes available.

The transcript move or conflict repair is not rolled back if a later cleanup ownership check fails. In that case the id may appear only in `errors`, even though the archive state already changed, and may be omitted from `archived` and `resolvedConflicts`. Retry the same lifecycle request for the same workspace before treating the error as proof that the active copy or conflict remains. When the service can verify the stored transcript identity and acquire the required writer or maintenance lease, the retry reports the authoritative `alreadyArchived` state even for empty or damaged transcripts that session listing omits, and resumes pending sidecar cleanup. Transcripts whose stored identity cannot be verified continue to report `errors` on retry and require manual inspection; retries that cannot acquire the required lease remain in `errors` until it becomes available.

Lifecycle conflicts are batch item outcomes: the workspace-less and workspace-qualified routes return HTTP `200` with the conflict in `errors`. This replaces the earlier workspace-qualified HTTP `409 session_conflict` envelope; clients that called that route must inspect the batch response. Internal-runtime REST batches preserve the safe conflict message while continuing to redact other per-session failure details.

### `POST /sessions/unarchive`

Restore archived sessions to the active directory. This does not resume the session by itself; it only moves `chats/archive/<id>.jsonl` back to `chats/<id>.jsonl`. After unarchive succeeds, clients may call `POST /session/:id/load` or `POST /session/:id/resume`.

Request:

```json
{ "sessionIds": ["<uuid>"], "resolveConflicts": true }
```

Response:

```json
{
  "unarchived": ["<uuid>"],
  "alreadyActive": [],
  "resolvedConflicts": ["<uuid>"],
  "notFound": [],
  "errors": []
}
```

`resolveConflicts` is optional and defaults to `false`. By default, simultaneous active and archived JSONL files produce a conflict in `errors`, and neither copy is moved, removed, or overwritten; an active-only session is returned in `alreadyActive` after the daemon acquires a writer or maintenance lease to reconcile pending sidecar cleanup. If a live session still holds the writer lease, the active-only id is reported in `errors` until that session closes. With `resolveConflicts: true`, unarchive repairs the conflict only when both copies are regular transcript files that the selected workspace may maintain, including owned empty or damaged transcripts. It keeps the active copy, removes the archived copy, and reports the id in both `unarchived` and `resolvedConflicts`. The option does not bypass ownership checks; mixed local/foreign or otherwise ambiguous ownership is reported in `errors`, and neither copy is moved. Archive or unarchive in flight for the same id returns `409 session_archiving` before starting the batch.

The transcript move or conflict repair is not rolled back if a later cleanup ownership check fails. In that case the id may appear only in `errors`, even though the archive state already changed, and may be omitted from `unarchived` and `resolvedConflicts`. Retry the same lifecycle request for the same workspace before treating the error as proof that the archived copy or conflict remains. When the service can verify the stored transcript identity and acquire the required writer or maintenance lease, the retry reports the authoritative `alreadyActive` state even for empty or damaged transcripts that session listing omits, and resumes pending sidecar cleanup. Transcripts whose stored identity cannot be verified continue to report `errors` on retry and require manual inspection; retries that cannot acquire the required lease, including because an active session still holds it, remain in `errors` until the lease becomes available.

ACP-over-HTTP uses the same request and response bodies through vendor methods `_qwen/sessions/archive` and `_qwen/sessions/unarchive`. The REST route table maps `POST /sessions/archive` and `POST /sessions/unarchive` to those methods for ACP transports.

### Moving a session between linked daemons

Use `workspace_session_transfer_v1` on a trusted local source workspace. These routes require the same strict authorization as bundle import. The operator configures a separate `qwen daemon link --session-transfer` grant. A sub-session link cannot receive a move.

1. Call `GET /workspaces/:workspace/session-transfer-targets` for `{ "links": ["peer"] }`. Call `GET /workspaces/:workspace/session-transfer-targets/:link` for the receiver ID and authorized workspaces. Pick the destination by its returned ID and generation. The SDK methods are `listSessionTransferLinks` and `discoverSessionTransferTarget`.
2. Call `POST /workspaces/:workspace/session-transfers` with an `Idempotency-Key` of 1–128 letters, digits, underscores or hyphens. Use the current source workspace generation from `/capabilities`. The SDK exposes `moveSessionToDaemon(sessionId, options)` and accepts the key as `options.operationId`.

```json
{
  "sessionId": "<session UUID>",
  "workspaceGeneration": "<source generation>",
  "linkName": "peer",
  "receiverId": "<grant UUID>",
  "targetWorkspaceId": "<destination workspace ID>",
  "targetWorkspaceGeneration": "<destination generation>",
  "includeArtifacts": false
}
```

3. After a disconnect, use `GET /workspaces/:workspace/session-transfers/:operationId` or `getSessionTransferStatus`. A query never removes source data. Repeat the POST with the original selection and operation ID to resume. Refresh workspace generations after a restart. If no receipt exists, the sender checks the identities of the destination workspace directory and its transfer journal directory before uploading again. The active chats directory can be recreated within that workspace before receipt. After delivery the receiver verifies the published transcript and restored files on every confirmation. The sender requests an additional check of the title and bookmarks with `?verifyMove=1` on the daemon-link receipt GET. Only a successful move check returns a receipt with `moveVerificationVersion`. Later title or bookmark edits do not invalidate ordinary copy receipts. The result identifies the operation, session, source workspace, link, receiver and resolved destination `workspaceId`. Each artifact reports its destination status and whether its source was retained, released or is still pending.

A concurrent move POST with the same operation ID returns `409 operation_in_progress` with `retryable: true`. After an unexpected sender exit the lock can take up to 60 seconds to expire. Retry with the same operation ID. A status query while the lock is held can temporarily report `awaiting_confirmation`.

A move requires `moveVerificationVersion: 1` in both the receiver's preflight and successful receipt. Preflight returns `409 target_move_unsupported` for a move to an older receiver. If a pending move receives an old receipt, it stays at `awaiting_confirmation` and preserves the source. Upgrade the receiver and retry the same operation. Copy transfers continue to work with older receivers.

| Status                               | Meaning                                                                                      |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `awaiting_confirmation`              | The destination has not been confirmed. Keep the source and check again.                     |
| `cleanup_pending`                    | The receiver verified its copy. Repeat the move to finish source cleanup.                    |
| `completed`                          | The source session was removed. Repeating the operation returns the recorded result.         |
| `source_changed` or `target_changed` | Review both copies. Automatic cleanup has stopped.                                           |
| `failed`                             | The receiver rejected the transfer. Check the destination before starting another operation. |

Both modes move the active conversation after any rewind, the display title and saved turn bookmarks. A rename in the transcript takes precedence over a separately stored manual or automatic title. Labels derived from the first prompt can be rebuilt. A later change to the original title or bookmarks or to the delivered copy stops automatic cleanup.

History-only moves retain every source file. With files selected the destination must restore every eligible file. The sender can release its reference to a verified managed webpage snapshot. Shared snapshots remain available to other sessions. Workspace files stay on disk because registration does not prove exclusive ownership.

The sender rejects moves with an unfinished Goal (`409 session_goal_unsupported`). Finish or clear the Goal before moving the session.

The sender rejects moves with PR bindings (`409 session_pr_bindings_unsupported`). Remove the bindings before moving the session. The sender checks again before source cleanup when retrying after a receipt.

The sender rejects moves with any saved report state, including a deletion revision. The receiver checks for report state at the destination before upload and again during import. A conflict returns `409 session_artifact_snapshot`. Use a different destination for a linked transfer. For direct import, select a fresh session ID if the bundle supports regeneration. Otherwise the operator must inspect and resolve the saved report state in the destination runtime store before retrying with the original ID.

A pin, group or color belongs to the source workspace. Clear those assignments before moving the session (`409 session_organization_unsupported`). Moving a session never edits the shared workspace organization store.

The sender checks for pending restart recovery before upload and before removing the source. Resolve or dismiss the interrupted work before retrying a move rejected with `409 session_recovery_pending`. A move requires a complete, readable prompt ledger when one exists. A malformed ledger or one larger than 16 MiB stops the move without deleting the ledger.

After confirmation the sender clears the active session's local caches, follow-up suggestions, settled prompt ledger and runtime status. Usage accounting remains local. The move leaves file-history backups, video tasks, worktree data and archived-session files alone.

The sender parks the original transcript during its final destination check. If the check fails, the sender restores the original transcript. After a sender restart, repeat the original POST with the same operation ID to restore a parked transcript even if a status query reports `source_changed` or `target_changed`. A replacement session with the same ID keeps its data.

#### Recovering a moved session

The sender saves the upload ZIP under `session-portability/` in its runtime directory before sending it. Find the JSON journal by `item.operationId` and use the file with the same basename and the `.recovery.zip` extension. A rejected transfer can also leave a ZIP. Each ZIP can use up to 512 MiB and contains the exported history and any included files.

To restore a copy, use `POST /workspaces/:workspace/session-imports` or the SDK `importSessions` method with `idPolicy: "preserve"` and the desired `includeArtifacts` setting. Use this direct import for packages with bookmarks because Web Shell preview does not support `session_bookmarks_v1`. The original session ID must be free. When restoring workspace files, choose a workspace with unoccupied destination paths. Even identical files left in the source workspace can cause `file_already_exists`.

Recovery ZIPs have no automatic expiry. Keep the ZIP while confirmation, cleanup or recovery is pending. After verifying that the destination can reopen the completed session and its selected files, or that the original is intact after a failed transfer you have abandoned, you can delete that operation's ZIP. Keep the JSON journal so retries still recognize the operation.

### `POST /session/:id/move`

Move an idle session into another registered workspace. After the move the session is listed, loaded and run only in the target workspace; its tools run in the target root. Check `caps.features.includes('session_move_v1')` before calling. Moving a worktree-bound session also requires `caps.features.includes('session_move_worktree_v1')`; older daemons refuse it with `409 session_move_unsupported` and reason `worktree`.

Request:

```json
{ "cwd": "/path/to/source", "targetCwd": "/path/to/target" }
```

`cwd` names the source workspace exactly as for `POST /session/:id/load`. Omit it for a session of the primary workspace. `targetCwd` must resolve to a registered, active, trusted workspace other than the source. An unregistered target returns `workspace_mismatch`, an untrusted target returns `untrusted_workspace`, and an unavailable target returns `workspace_runtime_unavailable`. A target equal to the source returns `400 invalid_target`. Sessions of internal or SSH workspaces and virtual subagent sessions return `400 unsupported_action`.

Response `200`:

```json
{ "sessionId": "<uuid>", "workspaceCwd": "/path/to/target" }
```

The selected session moves with its active descendants in the same workspace. Ancestors, siblings, archived sessions and sessions in other workspaces stay in place. When more than one session moves, the response also includes `movedSessionIds`, an array of all moved IDs including the selected session. A client can use it to reopen the same child in the target. Older daemons move only the selected session and omit this field.

When the requested session has a worktree binding, the response may also include `worktree` (`slug`, `path`, `branch`, and optional `baseCommit`, `baseBranch`, and `dependsOnSessionIds`) and `worktreeOutcome` (`migrated`, `detached_cleaned_source`, `detached_kept_source`, or `detached_missing_source`). When the requested session has no worktree binding but a moved descendant does, those two fields are omitted; `preservedWorktreePath` may come from any migrated member of the group when a dirty, locked, or otherwise protected source worktree was kept on disk. With `session_move_worktree_v1`, moving between workspaces that share a Git common directory or are separate clones of the same repository migrates the source branch, exclusive commits, staged and unstaged edits, and untracked files into a new target worktree; moving to a different repository lands the conversation at the target root, removing a clean unlocked source worktree or preserving it with `preservedWorktreePath`. A worktree-bound session whose checkout was already removed lands at the target root with `worktreeOutcome: 'detached_missing_source'`.

If a source transcript cannot be read, the daemon cannot determine the complete set of descendants. It refuses the move with `409 session_move_unsupported` and reason `unreadable_session`.

Each live member is closed with the same strict, idle-only close as `POST /sessions/archive` with `requireIdle: true`. Active or unconfirmed work returns `409 session_busy` and prevents the whole move. A session closed before a later refusal may need to be reopened in the source. The route does not open sessions in the target. Call `POST /session/:id/load` with the returned `workspaceCwd`.

The transcript is copied into the target workspace with its first readable record's `cwd` set to the target root (or the relocated target worktree path for a worktree migration; that record decides workspace membership), then removed from the source. Title, goal, PR binding, branch point, prompt ledger, artifact summary and subagent transcripts move with it; the session's sidebar group and pin in the source workspace are dropped. The transcript keeps its modification time, so the move does not reorder session lists. Background shell outputs, truncated tool outputs, checkpoints and workflow runs stay in the source workspace's storage. History is not rewritten: earlier turns still mention source paths, and file checkpoints that refer to source files are not usable in the target.

The daemon returns `409 session_move_unsupported` with a `reason` for archived (`archived`), managed (`managed`), channel (`channel`), and scheduled-task-bound (`scheduled_task`) sessions; `reason: worktree` is returned for worktree-bound sessions on daemons without `session_move_worktree_v1`, or when the worktree binding cannot be read, its registered branch cannot be resolved, or target worktree creation fails at runtime; migration conflicts such as dirty/uncarried state or active filters use `session_move_conflict` with reason `worktree_conflict`. It also refuses sessions with uploaded attachments (`attachments`), moves across filesystems (`cross_device`), and moves of sessions with saved webpage versions between different runtime storage roots (`artifact_snapshot`). An existing target transcript (`target_exists`), a target subagent directory for the same session ID (`subagent_conflict`), or a worktree move that cannot preserve source state (`worktree_conflict`, such as an unmerged index, ignored or uncarried files, active repository-configured filters on tracked files, an unattested sidecar path, a nested Git checkout under a tracked directory, or an option-like branch name on a separate clone), or whose checkout is claimed by another session or lacks an owned marker (`worktree_occupied`), returns `409 session_move_conflict`. An unknown session returns `404 session_not_found`. An active Live Voice session returns `409 live_session_active`, as for delete and archive.

If a crash during a move left both transcripts, session deletion can reclaim resources shared by the two copies. Follow the [offline recovery procedure](../design/2026-11-30-move-session-between-workspaces.md#recovering-from-an-interrupted-move) before retrying the move.

### Multi-workspace live-session routing

When `multi_workspace_sessions` is advertised, live-session operations identify their workspace from the `sessionId`; clients do not add a workspace selector to the URL. In addition to the existing owner-routed lifecycle operations, this applies to `PATCH /session/:id/metadata`, `POST /session/:id/recap`, `POST /session/:id/mod-row`, `POST /session/:id/generate`, `POST /session/:id/btw`, `POST /session/:id/btw/stream`, `DELETE /session/:id/btw/stream/:requestId`, `POST /session/:id/mid-turn-message`, `GET /session/:id/mid-turn-messages`, `POST /session/:id/mid-turn-messages/send-now`, `POST /session/:id/mid-turn-messages/reorder`, `DELETE /session/:id/mid-turn-messages/:messageId`, `POST /session/:id/tasks/:taskId/cancel`, `POST /session/:id/goal/clear`, `POST /session/:id/continue`, `POST /session/:id/language`, `POST /session/:id/artifacts`, `DELETE /session/:id/artifacts/:artifactId`, `GET /session/:id/sources`, `POST /session/:id/sources`, `DELETE /session/:id/sources/:sourceId`, `GET /session/:id/generated-ui/state/:cardId`, and `PUT /session/:id/generated-ui/state/:cardId`. The daemon routes each request to the trusted runtime that owns the live session. An untrusted non-primary owner returns `403 untrusted_workspace`, a missing live owner returns `404 session_not_found`, and an ambiguous owner fails closed with `500 ambiguous_session_owner`.

This rule is live-session-only and does not make every workspace-less session route multi-workspace-aware. Persisted or archived operations use their documented workspace-qualified routes. `POST /session/:id/branch`, `POST /session/:id/fork`, and `POST /session/:id/cd` intentionally remain primary-only and return `non_primary_session_route_not_supported` for non-primary owners.

### Asynchronous user questions

With `session_async_user_questions`, an attached interactive client can send
`_meta["qwen.asyncUserQuestions"] = true` on a prompt. Render the questions
in the completed `ask_user_question_async` tool call's input. The tool result
acknowledges publication only. Use the normal mid-turn message queue for a
reply during execution, or a regular prompt after the session becomes idle.
Send the following user text with the original tool call ID and zero-based
question index. Escape `<` as `\u003c` inside the JSON so answer text cannot
close the envelope. A reply never approves a tool or a plan.

```text
<ask_user_reply>{"toolUseId":"call_1","answers":[{"questionIndex":0,"answer":"Customers"}]}</ask_user_reply>
```

`wait_for_user_input` waits up to 30 seconds for user input. The ordinary
tool boundary delivers it. A timeout supplies no answer.

### Mid-turn messages

`POST /session/:id/mid-turn-message` accepts `{ "message": "...", "messageId": "<optional-message-id>" }`. A successful admission returns `{ "accepted": true, "messageId": "<id>" }` and transfers ownership to the daemon: the message is drained into the active turn or promoted into the normal prompt FIFO when the session becomes idle. Clients using `session_mid_turn_message_query` send a stable `messageId`; repeating it is idempotent while it remains queued, pending, or in the bounded reconciliation rings. A rejection of a request the daemon validated returns `{ "accepted": false }` and never transfers ownership: an open session with no prompt admitted to its prompt FIFO and no active Goal turn reports `{ "accepted": false, "reason": "session_idle" }` so the client can resubmit the message as an ordinary prompt instead of surfacing a failure. For a genuinely new admission, a `content` block referencing an attachment the session no longer holds — or an invalid reference — is declined before the idle and queue verdicts: the request is answered `410 session_attachment_gone` (or `400 invalid_session_attachment_reference`) with an `{ "error", "code" }` body, which carries no `reason` even when the session is idle. Two earlier gates preempt it: a repeated `messageId` whose payload still matches settles idempotently with `{ "accepted": true, "messageId" }` even if the attachment has since been removed, and a session that is closing or authorizing a close is refused with a reasonless `{ "accepted": false }`. The verdict describes only what can drain a mid-turn message, not everything the session may hold — a session snapshot can still report `hasActivePrompt: true` for it, for example while a deferred restore prompt is parked. A reasonless rejection has another cause — the queue is full, the session is closing or authorizing a close, the queued inline-attachment budget is exhausted, or a repeated `messageId` no longer matches the payload the daemon holds. The daemon keeps the payload it already admitted rather than replacing it, but that is not a delivery promise: a promoted message the client removed disappears from pending-prompt snapshots at once — one that had not started is dropped where it stands, one already running is hidden until its aborted turn settles — so the removal response is the only `removed = true` a client ever observes. A closing session never promotes what remains queued, and a turn that settles while a close is still being authorized hands the queue to the admission gate, which refuses it, so those messages are dropped rather than promoted and land in no ring. A close the child then refuses leaves the session live with whatever remained queued still listed and nothing scheduled to promote it until some later turn ends. Those messages are still the daemon's, so the default recovery is to wait: the next turn's settle promotes the backlog, nothing is lost and nothing is delivered twice. A client that cannot wait — no further turn is coming and the user is watching a queue that will not drain — may force the drain instead, and the only supported way is to release each payload before sending it again. Both paths start from the same set: build it from the client's own record of what it enqueued during that window minus whatever it has positive delivery evidence for, not from the listing's silence. The query is not an inventory of what the daemon holds — it omits a prompt already marked removed, both rings are bounded, and an enqueue sent without a client id is not tracked on this surface at all — so an id reported nowhere may have aged out after delivery, been dropped undelivered, or never been listed. Positive delivery evidence is a `mid_turn_message_injected` echo, a `pending_prompt_started` for that id, or membership in either ring.

The mid-turn POST also accepts optional `eventDetailMode`: `full` (default) or
`summary`; invalid values return `400 invalid_event_detail_mode`. The daemon
retains this mode with the message and uses it if an undrained message becomes
a new prompt. Draining into an existing turn does not change that turn's mode.
While queued or promoted-and-pending, a retry under the same `messageId` must
match text, media and effective mode (omitted equals full). Web Shell sends its
current Provider mode. The REST route still rejects new idle admissions with
`reason: "session_idle"`; callers then submit an ordinary prompt.

To force the drain, `DELETE /session/:id/mid-turn-messages/:messageId` every id in that set which the query still reports as queued, and only then post the text again under a new `messageId`, because a repeated id is acked idempotently and re-arms nothing. The order matters and applies to the whole set rather than one id at a time: a still-queued payload the daemon owns is promoted by the next settle, so re-posting an id whose payload was never released delivers that message twice — once from that promotion and once from the resend. Where `session_mid_turn_message_mutation` is not advertised there is no way to release a payload, so waiting is the only safe option. No DELETE verdict establishes delivery on its own. `{ "removed": false }` covers an id already injected or completed — delivered, so it must not be re-posted — and, per the DELETE route below, two more cases. One is an id a drain still holds, which must not be re-posted either. A later query lists it in `settledMessageIds`, but that is not final: if the drain fails, the id leaves the ring and returns to the queue without an event. The send-now paragraph below describes when a timed-out drain's messages are lost. The other is an id not found, which for one the query had just listed as queued means it left the queue between the two calls and may have been dropped undelivered by the close-authorization path above; decide that case from the client's own evidence. `{ "removed": true }` releases the payload, but for an id a settle promoted in that window it covers both a FIFO entry spliced before it ever dispatched, which is safe to re-post, and an abort of a promoted prompt that had already started, which a re-post then sends a second time. A promoted id also stays deletable through the same route until it settles, even though the listing no longer reports it as queued. The re-post itself is a mid-turn admission and can be refused `{ "accepted": false, "reason": "session_idle" }`; that is not a failure but the signal described above that the session now takes an ordinary prompt, and submitting through the ordinary route starts a turn whose settle promotes whatever is still queued — which is the same reason every id in the set has to be released first.

A missing `reason` is therefore not evidence of a busy session. Daemons that predate `reason` omit it in every case, so clients keep their own idle detection alongside it. New clients connected to an older daemon detect the missing capability and retain their legacy local fallback.

`GET /session/:id/mid-turn-messages` returns the session-wide daemon-owned queue plus bounded `settledMessageIds` and `promotedMessageIds` rings. Settled ids were injected or explicitly deleted; promoted ids entered the normal prompt FIFO. An id in either ring must not be resent.

When the daemon advertises `session_mid_turn_reorder`, send `POST /session/:id/mid-turn-messages/reorder` with `{ "messageId": "c", "targetId": "a", "position": "before" }` to move C before A. Use `"after"` to move a message down past the target. The IDs must be distinct non-empty strings of at most 128 characters each. Invalid input returns HTTP 400. A successful move returns `{ "reordered": true }` and publishes `mid_turn_messages_reordered` with `{ sessionId }` so clients can refresh the queue. If either ID is no longer queued or the source is already on the requested side of the target, the daemon leaves the queue unchanged and returns `{ "reordered": false }`. Both outcomes use HTTP 200. A move never triggers delivery.

When a queued message is drained into the active turn, the daemon publishes `mid_turn_message_injected` carrying aligned `messages` and `messageIds` arrays (and the running turn's `promptId` when known). It is a transient dedupe signal, not a transcript item: clients settle completion callbacks registered under those message ids and drop any local pending rows for them. Older daemons additionally carry `originatorClientId` in the payload. A missed echo is recovered from the settled ring via the query above.

The agent drains the queue whenever a tool batch finishes, so a message admitted while a model response streams waits for that response and its tool batch. When `session_mid_turn_send_now` is advertised, an attached session client may call `POST /session/:id/mid-turn-messages/send-now` to have the queued messages delivered now: if a foreground turn, including a goal continuation, is streaming a model response, the agent drains the queue at once, cuts that response short, keeps the part already streamed in the conversation, and continues the same turn with the messages. The agent moves running top-level foreground shell commands to the background when their local runtime supports that operation. Calls nested in `exec`, simulated edits, and Managed runtime calls follow the interrupt behavior below. A moved command keeps running, its tool result includes the background task ID and output path, and the agent reports the task when it ends. A move is refused when the command has already exited, and that call then finishes with the command's own result. Once the moved shells' calls finish, if no other top-level executable call is pending, the batch ends and the messages are delivered at that tool boundary in the same turn. An explicit Stop cancels the commands a turn moved until that turn has settled, including after Send now or a new prompt has ended it. If `PostToolUse` rejects the result of a moved shell, the agent requests cancellation of that background task. Any other end of the turn, such as a new prompt superseding it, leaves the moved commands running, and their tool results still give the background task ID and output path even though the calls are recorded as cancelled. Once the response has started a tool call the provider has announced, even one whose arguments are still streaming, or while other tools it called run or wait for approval, the agent ends the turn instead, after the results of any commands it moved are recorded: the prompt settles as `cancelled`, the unfinished tool call is dropped and running tools are cancelled as on a cancel, the messages stay queued, and the daemon cancels any approval request still pending under the ending turn. If no ordinary prompt is already waiting in the session FIFO, the daemon promotes the queued messages as the turn settles. When an ordinary prompt is already queued, it runs in FIFO order and can drain the messages at a tool boundary. Messages still queued can be promoted when the last ordinary prompt settles. Unlike a cancel, this leaves cron jobs, background notifications and an active goal running; an interrupted goal turn hands off while the goal stays active. When the queue can be promoted immediately, the promoted prompt runs as the next goal turn. Earlier ordinary prompts keep their FIFO order. When a drain is already out at that moment, it carries the messages into the same turn and the turn goes on. While a drain that took messages is still resolving their attachments, the daemon holds the send-now request and forwards it once that drain has answered, if user messages are still queued. Some providers announce a tool call only once its arguments are complete, and such a call can still be cut short. In a few cases the messages have already left the queue but get no answer in that turn. When the send-now drain is already out as the provider announces a tool call that then ends the turn, or as the turn is stopped, the messages are kept in the conversation and transcript but are not promoted. When the send-now drain itself times out (the agent waits 2 s, and the daemon may still be reading attachments), messages the daemon hands over afterwards cut the response if it still streams without a tool call, and are otherwise delivered with a later drain, possibly in a later turn; as with any timed-out drain, they are lost if the daemon answers more than 30 s after the timeout, or if the turn is stopped while that later drain resolves their attachments. In every case their ids are settled like those of any drained message: resending one is acknowledged without queuing it again, and a client that wants an answer to messages kept in the conversation sends a new prompt. Queue-only internal steering never triggers a cut and is not taken by the send-now drain; it goes out with the next request to the model, or through the settle path its caller drives when the turn ends first. Channel, cron and background turns keep tool-boundary delivery. The response is `{ "requested": true }` when user messages were waiting and the agent was asked to deliver them, and `{ "requested": false }` when none were waiting (they were already delivered, removed, or promoted). An agent that predates the request answers it with `-32601` and keeps tool-boundary delivery.

When `session_mid_turn_message_mutation` is advertised, an attached session client may call `DELETE /session/:id/mid-turn-messages/:messageId`. It removes the message from either the mid-turn queue or its promoted pending-prompt state; removing a promoted message that is already running aborts that turn, matching ordinary pending-prompt removal. Daemon-owned queue additions and removals publish the existing `pending_prompt_added` and `pending_prompt_completed` session events so attached clients refresh both authoritative queue snapshots. `{ "removed": false }` means the message was already injected, completed, or not found. A message a drain has taken but not yet handed to the agent also answers `{ "removed": false }`. If that drain fails, the message goes back to the queue without a queue event and its id leaves the settled ring. A later drain or the turn's settle then takes it, but when the drain fails after its turn has settled, the message stays queued until the next turn.

### `GET /session/:id/pending-prompts`

Return the currently running prompt and the prompts waiting in the live
session's FIFO. The request may include `X-Qwen-Client-Id`; when present it must
identify an attached client.

```json
{
  "pendingPrompts": [
    {
      "promptId": "<prompt-id>",
      "text": "Explain the failure",
      "queuedAt": 1700000000123,
      "state": "running",
      "originatorClientId": "<client-id>"
    }
  ]
}
```

`state` is `running` for the prompt being dispatched and `queued` for waiting
prompts. `content` appears when the prompt includes structured content such as
images. This is a live-session-owner route: `404` means no live owner and
`503` means the owner is temporarily unavailable. An untrusted non-primary
owner returns `403 untrusted_workspace`, and an id live in more than one
workspace returns `500 ambiguous_session_owner`. There is no dedicated
capability tag; older daemons return `404`. The TypeScript SDK method is
`getPendingPrompts()`.

### `POST /session/:id/prompt`

`eventDetailMode` accepts `full` (default) or `summary`; invalid values return
`400 invalid_event_detail_mode`. Summary filters nested subagent details before
ring retention and SSE delivery, and removes Agent prompts, embedded tools and
in-progress token counters while preserving root content and main-model usage.
Settled Agent results retain `tokenCount` and `executionSummary` token totals
(including failure/cancellation) for turn metrics; nested usage frames remain
filtered. The same rule applies to summary load/transcript responses. The mode is
captured at admission, applied only at dispatch, and resets to full on settlement.
Late subagent events use the mode at publication: full while idle, or the active
prompt's mode when a subsequent prompt is running. They do not inherit the mode
of the prompt that originally launched the subagent.
It applies to all subscribers of the session; filtered details cannot later be
retrieved from the ring. The daemon's `/acp` `session/prompt` accepts the same
optional top-level extension with the same scope (invalid values are JSON-RPC
`-32602`); it is not a standard ACP field and is not forwarded to the child.

Forward a prompt to the agent. Multi-prompt callers FIFO-queue per session (ACP guarantees one active prompt per session).

Request:

```json
{
  "prompt": [{ "type": "text", "text": "What does src/main.ts do?" }],
  "delivery": {
    "kind": "channel",
    "target": {
      "channelName": "dingtalk",
      "type": "user",
      "id": "platform-user-id"
    }
  }
}
```

`delivery` is optional and requires the `channel_delivery` capability. The
daemon still returns `202 {promptId,lastEventId}` when the prompt is admitted.
After a successful `end_turn`, the session submits the visible final text to
the exact workspace's already-running Channel Worker. The payload is only the
last tool-free assistant response block; tool-call preambles, inter-tool
narration, superseded retries, and earlier automatic-continuation blocks are
excluded. An empty or whitespace-only final still produces a correlated
`channel_delivery_result` with `status: "skipped"` after authorization is
consumed, but it does not contact a worker. Delivery success or failure arrives
later through the same replayable event and never changes `turn_complete` into
`turn_error`. Cancellation, Agent failure, and token-limit termination do not
send or publish a delivery result.

Validation: `prompt` must be a non-empty array of objects. Other failures return `400` before reaching the bridge.

To override follow-up suggestions for this prompt, send
`"_meta": {"qwen.daemon.followupSuggestionCount": 3}` alongside `prompt`.
The supported values are integers from `0` to `3`. The value `0` suppresses
generation. The value `1` requests a single hint in `suggestion`, and `2` or
`3` requests up to that many entries in `suggestions`. Counts `1`–`3` take
precedence over `ui.enableFollowupSuggestions: false` for that turn. An omitted
or unrecognized value falls back to workspace settings without an HTTP 400
for the override. PLAN mode, cancelled turns, and other turn-level suppression
rules still apply.
Any result arrives asynchronously as `followup_suggestion` on the session SSE
stream. Match its `daemonPromptId` to the `promptId` from the 202 receipt.

Clients that assign an ID before dispatch must check for `caller_prompt_id`
in `GET /capabilities` first. Older daemons may silently ignore `promptId`.
Omit it to keep server-generated IDs. Otherwise choose a fresh lowercase
UUID v4 per logical turn and keep it across retries in the same session.
The supplied ID doubles as the idempotency key. Omit `idempotencyKey` or
set it to the same value. An invalid ID returns `400 invalid_prompt_id`
and conflicting keys return `400 invalid_idempotency_key`.

```json
{
  "promptId": "b6d907a6-f0ab-44e0-8f45-86ddfa28ba68",
  "prompt": [{ "type": "text", "text": "Summarize the report" }]
}
```

The `202` response echoes the supplied ID. While the receipt is cached,
an identical retry returns the original cursor and `deduplicated: true`.
Changing the serialized prompt, switching between explicit ID and key-only
requests on the same key, or replaying an explicit ID across event epochs
returns `409 prompt_id_conflict`. Keep all other options unchanged.
A replay does not publish a second terminal event. Use the original cursor
or query `GET /session/:id/turns/:promptId` to reconcile. In the TypeScript
session client use `DaemonSessionClient.submitPrompt()` for explicit IDs.
`DaemonSessionClient.prompt()` rejects them before dispatch because its
shared live subscription cannot replay an earlier terminal event.

On a receipt miss, a turn visible to the runtime status lookup returns
`409 prompt_id_conflict`. Visibility depends on the runtime. The CLI checks
the live queue, a 64-entry terminal overlay and up to 10 backward pages
of up to 500 records each on the active branch. This read can be expensive.
Older, interrupted or removed turns can be invisible. A lookup miss does
not establish non-execution. Keep durable admission state where required
and do not automatically resubmit uncertain work after a restart.

For requests without `promptId`, `idempotencyKey` is an optional non-empty string of at most 200 characters
(invalid values return `400 invalid_idempotency_key`). It identifies the
caller's EVENT, not the HTTP request: the first admission remembers the key
per session, and a repeat POST with the same key returns the original
admission — `202 { promptId, lastEventId, eventEpoch, deduplicated: true }`
with the FIRST prompt's `promptId` and a fresh cursor/epoch — without
enqueueing a second turn. This lets a relay that marks acceptance durably
after the `202` (or loses the response) retry safely. Dedupe is best-effort
within a daemon's lifetime: the ring is in-memory and bounded (128 keys per
session, 1024 sessions, FIFO eviction at both levels). Either cap can evict
a key while its event's queue entry is still live — the per-session cap in
the ordinary case of one long-lived session admitting more than 128 distinct
events, the session cap when more than 1024 sessions hold keys — and a retry
after such an eviction re-injects. The ring also dies with the in-memory
prompt queue it protects, so a daemon restart loses both together and
re-injection becomes the correct recovery. Keys are scoped per session; the
field is admission metadata and is never forwarded to the agent.

Channel relays ride three `_meta` keys that the route strips before
forwarding: `qwen.channel.prompt` (channel-turn classification),
`qwen.daemon.channelBoundRelay: true` (cross-workspace bound-delivery
intent), and `qwen.daemon.channelPromptAuthorization` (the channel-worker
authorization token; the reference worker sends it only when it holds a
credential). `qwen.channel.prompt` requires a registered channel-worker
authorization token — the per-workspace registration for the target
workspace, or, for a CROSS-workspace bound delivery, any registered worker
token plus the explicit `qwen.daemon.channelBoundRelay: true` marker and a
primary/trusted target. A relay that sends only the two markers without the
credential gets no channel classification: it is admitted as an ordinary
interactive prompt (loop-detected rejection, live PR-binding backfill on the
relayed text). A plain prompt carrying a foreign worker token likewise gets
no channel classification and no caller-supplied display projection.

Response:

```json
{ "promptId": "session-id########1", "lastEventId": 42 }
```

The `202` response acknowledges admission, not Agent completion. Observe the
session SSE stream after `lastEventId` and correlate `turn_complete` or
`turn_error` by `promptId`. Every reachable pre-enqueue admission check —
including the reserved standalone working-directory guard — throws
synchronously, so the route answers a non-202 error BEFORE any acceptance:
the guard answers `409 working_directory_missing` (`retryable: true`,
`Retry-After: 5`) while the session's managed conversation binding has not
released yet, and a channel relay defers the event instead of consuming a
phantom acceptance. Should a bridge still reject deferred before admission,
the route drops the request's `idempotencyKey` so a subsequent retry is
admitted fresh instead of deduping into a phantom admission — a
defense-in-depth for that case, whose CURRENT delivery is already consumed
by the caller.

`turn_complete.data.stopReason` carries the ACP `StopReason` the agent
returned — `end_turn`, `max_tokens`, `max_turn_requests`, `refusal` or
`cancelled`. The daemon can also emit `cancelled` for a prompt aborted without
the agent running it, including queued-prompt removal, caller disconnect, or
drain/teardown; that value does not prove the agent ran the prompt. **Treat the
field as an open string**: it is typed `string` on the wire, the ACP set can
grow, and a client that exhaustively switches on it will break on the next
addition.

Two daemon-side outcomes do **not** arrive on this field. A turn that fails
inside the daemon — deadline expiry, teardown flush, child crash — is published
as a `turn_error` event, never as a `turn_complete` stopReason. Its `data`
always carries `message`; `code` is present only when the daemon classified the
failure (deadline expiry → `prompt_deadline_exceeded`, teardown flush →
`channel_closed`, `session_closed`, `session_killed` or `daemon_shutdown`), and
the frame for a prompt rejected because the ACP child died mid-request carries
neither `code` nor `errorKind`. Treat both as optional and branch on `message`.

A turn recovered from persisted history after a restart is not re-published on
the stream at all; it surfaces in `promptTerminals[]` in the
`POST /session/:id/load` response body — as
`{ terminal: "completed", stopReason: "reconstructed_from_transcript" }` when
the persisted tail shows the turn finished, or
`{ terminal: "interrupted", code: "daemon_lost" }` with **no** `stopReason` when
the daemon died mid-turn. Match the entry by `promptId` and branch on
`terminal`; `promptTerminals` is omitted from the response entirely when the
ledger holds no evidence for the session.

If the HTTP client disconnects mid-prompt, the daemon sends an ACP `cancel` notification to the agent, which winds the prompt down with `stopReason: "cancelled"`.

When `prompt_absolute_deadline` is advertised, `deadlineMs` may shorten the
configured server deadline. Expiry emits a correlated `turn_error` with
`code: "prompt_deadline_exceeded"`. The deadline releases the caller without
killing the agent; if the agent later settles, turn-status polls for that
`promptId` return the settled transcript outcome instead of the deadline error.

#### Managed extension generations

For a trusted local session, check for both `turn_extension_store_lease` and
`turn_extension_lease_only`. Read the workspace extension catalog, verify the
active generation and artifacts, then submit a nonblocking prompt.

```json
{
  "pinExtensions": true,
  "expectedExtensionGeneration": 7,
  "idempotencyKey": "live-7",
  "prompt": [{ "type": "text", "text": "Review" }]
}
```

Verify `extensionGeneration` in the HTTP 202 response. A matching retry
returns the original receipt and replay cursor. Reusing a key for a different
generation or prompt returns HTTP 409 `turn_extension_receipt_conflict`.
With an explicit `promptId`, a prompt mismatch takes precedence and returns
`409 prompt_id_conflict` even when extensions are pinned.
If the generation cannot be acquired, HTTP 409
`turn_extension_generation_unavailable` includes the session ID and
`definitivelyNotStarted: true`. Refresh the catalog before resubmitting.

Skills run from their installed paths. A script can change after its
instructions have loaded, including during approval. The lease coordinates
managed extension writes only. Normal trust, permission and hook rules apply.

**Migration.** Serve no longer advertises `turn_skill_file_snapshot` or
`turn_skill_session_effects_check`. Remove `pinSkills`, `expectedSkillDigest`
and `requireSessionSkillEffects` from prompt requests. Requests that require
these guarantees fail before admission with HTTP 400
`invalid_turn_skill_options`. Neither `skillDigest` nor
`sessionSkillEffectsChecked` is returned. Clients that require immutable
Skill files must stop if the capability is absent. Upgrade clients before
upgrading the daemon and drain existing pinned turns before restarting.

An unverified transaction journal, including a quarantined corrupt record,
prevents admission of a new protected generation. Inspect the Store recovery
logs and verify the installed artifacts and transaction state before clearing
the quarantined record. A retry alone does not establish that the Store is
consistent.

Every participating local Store writer checks live readers under the artifact
commit lock. An install, removal, or Store-wide policy change against a held
Store fails with `extension_store_in_use` by default. Setting or clearing the
override for one installed extension through the workspace-qualified activation
endpoint may proceed alongside readers from other workspaces. Readers in the
target workspace and older readers without a workspace scope still block it.
These activation edits still share the Store revision and persist under the
same commit lock. On a global managed mutation
such as `POST /extensions/:extensionId/update?waitForTurnDrainMs=30000`, the
original operation waits for the turn and its dependent work to drain and
rechecks before its first transaction. Poll its original operation ID.
The optional wait is bounded to 300000 ms and uses the operation's existing
deadline and ownership checks. After the bound expires, a fresh request can
retry. The wait is in-memory and does not survive a daemon restart. A separate Store and Serve can
run the newer revision concurrently. Shared homes with older writers, linked
development sources, direct filesystem edits and arbitrary external services
cannot provide this contract. This reservation does not freeze general settings,
model selection, caller credentials or service availability. All Store writers
must run the lease-aware binary and use the same Store directory. The pinned
session refuses an extension-owned full tool-graph refresh; administrative MCP,
hook, or LSP management outside that path and external provider failures have
their own lifecycle. An active package without a managed artifact generation
is rejected before admission with `409 turn_extension_component_unsupported`,
`sessionId` and `definitivelyNotStarted: true`. Retrying the same unmanaged artifact
on the same runtime cannot change that result. A package's independently running channel
plugin or an external daemon started by a hook owns its own lifecycle. Extension-owned
MCP and LSP process configurations include the installed artifact generation to replace
the old process even when its command and arguments stay the same. A Qwen-managed
background command hook retains its turn's files until its execution settles.
Readers are owned by the native execution
process. Cancellation or a disconnected client alone does not release them.
A local UNIX-domain socket held by the process proves it is alive. After
process exit, even SIGKILL or a reboot, the writer reclaims the stale socket.
An inaccessible owner conservatively blocks writes. The lease requires a
supported local filesystem on Linux or macOS; network filesystems and homes
shared between hosts cannot provide this contract. External processes that outlive a crashed native execution must
arrange their own resource lifetimes.

### `PUT /session/:id/retirements/:operationId`

When `session_retire_if_idle` is advertised, obtain the owning session's
`eventEpoch` from `GET /session/:id/status`. Send an operation UUID and
`{"expectedEventEpoch":"<eventEpoch>"}` to retire that exact native generation.
This is a terminal source-side operation for integrations that archive and
restore to a different runtime.

The daemon records a source workspace fence before sending the strict close
request. It admits the operation only when queued prompts, runtime holds,
permission requests, and native attachment activity are absent. Committed
attachments in the native attachment store are also a refusal because the
workspace export does not transport that store. The owning ACP child must negotiate operation-bound retirement receipts. An older child receives no close request. A live session can explicitly decline before close if its recorder is absent or its initial flush fails. Files managed directly in the
workspace remain the integrator's responsibility. An external writer must be
fenced by that integrator before treating an archived workspace as consistent.

The response identifies `sessionId`, `operationId`, `eventEpoch`, and
`state`. `200 retired` confirms the native recorder flushed and closed.
If a `202 retiring` receipt includes `awaitingFenceSync: true`, the live owner
confirmed it has not sent the native close and may retry syncing the same
fence. Repeat the identical PUT to resume. Polling alone only reads the
receipt. A restarted owner cannot make that assertion.
`202 retiring` and `202 result_unknown` prohibit migration or replay. Poll
`GET /session/:id/retirements/:operationId` for that exact receipt. An unknown
outcome retains the source fence, including across daemon restart. The owning
daemon can record a delayed strict close confirmation for up to 120 seconds.
Only an acknowledgement for the same session and operation, from the owner that flushed and closed the live recorder, confirms retirement. Its late explicit refusal reopens the live source. Transport loss, restart
before that acknowledgement, and expiry of that observation window leave the
source fenced for reconciliation. A `404`
means no matching receipt is available. It does not certify an attempted
operation's failure.

`409 session_retire_busy` with `definitivelyNotStarted: true` confirms that
the source stayed open and the same operation may retry against the same
epoch. An epoch mismatch or an operation identity conflict is also returned
as a `409`. The source daemon rejects new Prompt, explicit same-ID Create,
Load, Resume, and native attachment mutations when the retirement fence exists.
Use a distinct runtime workspace to restore a retired native session.

### `POST /session/:id/cancel`

Cancel the **currently active** prompt on the session. ACP-side this is a notification, not a request — the agent acknowledges by resolving the active `prompt()` with `cancelled`.

```bash
curl -X POST http://127.0.0.1:4170/session/$SID/cancel
# → 204 No Content
```

> **Multi-prompt contract:** cancel only affects the active prompt. Any prompts the same client previously POSTed and are still queued behind the active one will continue to execute. Multi-prompt queueing is a daemon-introduced behavior (not in ACP spec); the contract for queued prompts is "they keep running unless you cancel each, or kill the session via channel exit".

If queued prompts are unexpected in a multi-client deployment, first confirm
whether callers are sharing a default `sessionScope: "single"` session. For
independent per-thread conversations, create sessions with
`sessionScope: "thread"` so prompts serialize only within that thread.

### `POST /session/:id/retry-now`

Skip the active model-retry backoff wait on the live session so its next attempt runs immediately. Idempotent: an idle session, or a runtime whose child does not support the extension, returns `{ "skipped": false }` instead of failing.

```bash
curl -X POST http://127.0.0.1:4170/session/$SID/retry-now
# → 200 {"skipped":true}
```

Response (200):

```json
{ "skipped": true }
```

Errors: `404` when the live session does not exist. The route is scoped to the owning live session runtime and never falls back to the primary workspace.

### `POST /session/:id/sub-sessions`

A person sends a prompt from the page of session `:id` using `session_sub_session_send`. A send queues a turn and reports its result to the open session. On the same daemon, a person can select any other active session in a trusted workspace or start a new session. Choosing the workspace approves that local send, the target keeps its own approval mode and the delegation depth limit does not apply.

```bash
curl -X POST http://127.0.0.1:4170/session/$SID/sub-sessions \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"Summarize the open issues","workspace":"/work/other"}'
# → 202 {"sessionId":"…","workspaceCwd":"/work/other"}
```

- `prompt` (required): non-empty, at most the `create_sub_session` prompt limit.
- `daemon` names a link configured on the sending daemon. Omit it for a local send.
- `workspace` names a trusted workspace by path or ID. A linked send requires a workspace on the target daemon. A local send defaults to the caller's workspace.
- `targetSessionId` requests a follow-up. On a linked daemon, use the full UUID of a child started with the same grant and caller session.
- `managedSubSessionBinding` is optional for direct callers and required from provider-bound Web Shell callers. For a `managed:<workspaceId>` target it must match the `managedSubSessionBinding` currently published by both `/managed/boot` and `/capabilities`.

For `workspace: "managed:<workspaceId>"`, never resolve a local name or combine with `daemon`. Check `session_sub_session_send_managed` live before each send. Provider-backed callers must match the public `managedSubSessionBinding` from `/managed/boot` to `/capabilities` and echo it in the request; a stale binding returns 409. Direct callers can omit it. This per-start identifier is not authorization.

Before sending `daemon`, check that the sending daemon advertises `session_sub_session_send_daemon` in `GET /capabilities`. Older daemons can ignore the field and send locally. Use a TypeScript SDK that supports the option. Its `sendToSubSession` method checks the capability on each remote send. The target daemon applies the caller's approval mode and its own limits as for a linked tool call. Only the caller records that a person initiated the send.

```ts
const destination = { daemon: 'devbox', workspace: '/work/other' };
const first = await client.sendToSubSession(sessionId, {
  ...destination,
  prompt: 'Summarize the open issues',
});
await client.sendToSubSession(sessionId, {
  ...destination,
  targetSessionId: first.sessionId,
  prompt: 'Group them by priority',
});
```

The `202` response includes `sessionId`, the destination `workspaceCwd` for cross-workspace sends and a distinct `taskId` for a follow-up. A linked send always returns `daemonLink`, `workspaceId`, `workspaceCwd`, `workspaceGeneration`, `sessionId` and `taskId`. The first task ID equals the child session ID. Use the task ID to match each subsequent notification to its turn.

Malformed inputs return `400` with `invalid_sub_session_prompt`, `invalid_sub_session_daemon`, `invalid_sub_session_workspace` or `invalid_sub_session_target` — this includes an invalid `managed:<workspaceId>`, combining `managed:` with `daemon`, or supplying `managedSubSessionBinding` on a non-Managed target. A supplied stale or mismatched `managedSubSessionBinding` returns `409 managed_sub_session_binding_mismatch`. A refused launch returns `409 sub_session_send_refused` with the reason. A runtime that cannot start sub-sessions returns `501 sub_session_send_unavailable`. The usual owner checks apply, including the restriction on standalone sessions. If the connection drops, the target may already have received the prompt. Check its session before sending again.

Use `GET /session/:id/tasks?includeSubSessions=true&includeRemoteSubSessions=true` to include linked sends. Omitting `includeRemoteSubSessions` keeps the list local.

A destination workspace using the `consensus` permission policy returns `409 sub_session_send_refused` before launching work. Send the message directly from the destination session to use its consensus approvals.

The caller records an `agent_mention` with `_meta.qwenAgentMessage.sentTo` containing `{ sessionId, workspaceCwd, title? }` without starting a turn. A linked destination's title includes the link name. When the target finishes, the caller receives a completion notification and runs a turn to relay the response. Local notifications use `backgroundTask.fromSession` to identify the target. Linked notifications use a remote session link with the workspace ID and generation.

The target receives the caller's `{ type: "source", sessionId, workspaceCwd, title? }` among `_meta.inputAnnotations` on its `user_message_chunk`, live and on replay. The model's `create_sub_session` launches carry it too. The TypeScript SDK exposes the sender on normalized delta metadata as `sourceAnnotation` and keeps `inputAnnotations` for reference annotations.

### `DELETE /session/:id`

Explicitly close a live session. Force-closes even when other clients are attached — cancels any active prompt, resolves pending permissions as cancelled, publishes `session_closed` event, closes the EventBus, and removes the session from daemon maps. On-disk persisted sessions are NOT deleted — they can be reloaded via `POST /session/:id/load`. Pre-flight `caps.features.session_close`.

```bash
curl -X DELETE http://127.0.0.1:4170/session/$SID
# → 204 No Content
```

Returns `404 session_not_found` for unknown sessions. A concurrent close can return `404 session_closing`: the request is already in progress, but the session's termination is not confirmed. The Java SDK accepts this as an idempotent acknowledgement, not proof of exit. If the route already resolved the runtime and the bridge has since started shutting down, the close can return `503 workspace_draining`.

> **`session_closed` event.** SSE subscribers receive a terminal `session_closed` event with `{ sessionId, reason: 'client_close', closedBy?: '<clientId>' }` before the stream ends. SDK reducers treat this identically to `session_died` (sets `alive: false`, clears `pendingPermissions`).

### `PATCH /session/:id/metadata`

Update mutable session metadata. Pre-flight `caps.features.session_metadata`.
Grouping and pinning are intentionally not part of this route; use
`PATCH /session/:id/organization` under `session_organization`.

Request:

```json
{
  "displayName": "My Investigation Session",
  "pr": {
    "number": 123,
    "url": "https://github.com/QwenLM/qwen-code/pull/123",
    "state": "open"
  }
}
```

| Field         | Required | Notes                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `displayName` | no       | String. Values longer than 256 UTF-16 code units are truncated, and the cut is not surrogate-pair aware, so a name ending in a non-BMP character can lose a lone surrogate half. An empty or whitespace-only value is rejected with `400 invalid_metadata`; omit the field to leave the name unchanged.                                                                               |
| `pr`          | no       | Bind one pull request. Requires a positive integer `number`, an HTTP(S) `url` of at most 2,048 characters without control characters, and optional `state`: `open`, `merged`, or `closed`. Mutually exclusive with `unbindPr`.                                                                                                                                                        |
| `unbindPr`    | no       | Remove one bound pull request (pre-flight `caps.features.includes('session_pr_unbind')`). Requires a positive integer `number` and optional HTTP(S) `url` (at most 2,048 characters, no control characters; matches canonically when supplied). Mutually exclusive with `pr` (`400 invalid_metadata`). Rejects with `400 invalid_metadata` when the PR sidecar is corrupt/unreadable. |

Response:

```json
{
  "sessionId": "<uuid>",
  "displayName": "My Investigation Session",
  "prs": [
    {
      "number": 123,
      "url": "https://github.com/QwenLM/qwen-code/pull/123",
      "state": "open"
    }
  ]
}
```

`prs` is the effective bounded binding history (including an explicit empty array
`[]` after removing the final binding) and may include refreshed issue links.
When `unbindPr` matched and removed a binding, the response also includes
`unboundPr` carrying that removed entry; when nothing matched, `unboundPr` is
omitted. Removing the final binding writes an explicit `{"prs": []}` tombstone on
disk so downstream PR Watch and channel scans observe the unbind. Publishes a
`session_metadata_updated` event on the session's SSE stream carrying only the
field group that changed: a rename emits `displayName` (plus `titleSource` when
the name is set) and leaves `prs` absent, while a PR bind or unbind emits `prs`
(including `[]`) and echoes the current `displayName` when one is set. Treat a
field absent from the event as unchanged, not cleared, and re-read the `200` body
or the session list when you need the full metadata.

### `PATCH /session/:id/organization` and `PATCH /workspaces/:workspace/session/:id/organization`

Update local session organization state through the existing mutation gate. Pre-flight `caps.features.includes('session_organization')`; the plural route additionally requires `workspace_qualified_rest_core`. On the plural route, `:workspace` resolves as an exact registered workspace id first and then as a URL-encoded canonical absolute cwd. The selected runtime must be trusted. Session existence and non-null `groupId` validation are scoped to that runtime's active persisted, archived persisted, and live session state and group store, with no fallback to the primary or another workspace. The legacy route remains primary-workspace-only.

Request:

```json
{ "isPinned": true, "groupId": "018f..." }
```

| Field      | Required | Notes                                                                                                |
| ---------- | -------- | ---------------------------------------------------------------------------------------------------- |
| `isPinned` | no       | Boolean. `true` sets `pinnedAt` if it was not already pinned; `false` clears `pinnedAt`.             |
| `groupId`  | no       | Custom group id or `null` for ungrouped. Unknown group ids return `404 { code: "group_not_found" }`. |
| `color`    | no       | A supported session color token, or `null` to clear the session color.                               |

Response:

```json
{
  "sessionId": "<uuid>",
  "groupId": "018f...",
  "color": "blue",
  "isPinned": true,
  "pinnedAt": "2026-07-04T12:00:00.000Z",
  "updatedAt": "2026-07-04T12:00:00.000Z"
}
```

This state is stored in the project-level session organization sidecar under the daemon runtime storage directory. It is not transcript content, does not update transcript `mtime`, is not exported with transcripts, and is preserved across archive/unarchive.

### `POST /session/:id/heartbeat`

Bump the daemon's last-seen bookkeeping for this session. Long-lived adapters (TUI/IDE/web) ping this on an interval so future revocation policy (Wave 5 PR 24) can distinguish dead clients from quiet ones.

Headers:

| Header             | Required | Notes                                                                                                                                                                                                                                   |
| ------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `X-Qwen-Client-Id` | no       | Echoes the daemon-issued id from `POST /session`. Identified clients also bump their per-client timestamp; anonymous heartbeats only bump the per-session watermark. Must satisfy the same `[A-Za-z0-9._:-]{1,128}` shape as elsewhere. |

Request body is empty (`{}` is fine — no fields are read today).

Response:

```json
{
  "sessionId": "<sid>",
  "clientId": "<cid>",
  "lastSeenAt": 1700000000123
}
```

`clientId` is echoed only when a trusted `X-Qwen-Client-Id` was supplied. `lastSeenAt` is the daemon-side `Date.now()` epoch (ms) the bridge stored.

Errors:

- `400` — `{ code: 'invalid_client_id' }` when the header is malformed (header-shape rule) or when it carries a `clientId` that isn't registered for this session (the bridge throws `InvalidClientIdError` before bumping any timestamp).
- `404` — unknown session.

Capability gating: pre-flight `caps.features.client_heartbeat`. Older daemons return `404` for this path.

### `POST /session/:id/model`

Switch the active model **within** the session's currently bound model service. Serialized through the per-session model-change queue.

(For switching the _service_ itself — Alibaba ModelStudio vs OpenRouter etc — pass `modelServiceId` on `POST /session` for a fresh session. Stage 1 has no live service-switch route.)

Request:

```json
{ "modelId": "qwen-staging" }
```

Response: the ACP agent's model-switch result, forwarded verbatim — the
daemon does not reshape it, so the top level carries no `modelId`. Read the
switch details from `_meta.qwenModelSwitch`.

On success, publishes `model_switched` to the SSE stream. On failure, publishes `model_switch_failed` (so passive subscribers see the failure, not just the caller). Races against the agent channel exit so a wedged child can't block the HTTP handler. A successful switch also records the session model in the session JSONL on a best-effort basis; when the record is written, daemon load/resume attempts to restore this session's model before authentication. If the recorded model can no longer be applied (model removed, credentials unavailable), restore uses a same-id registry route when one exists — for a runtime-snapshot record that can be a different endpoint than the recorded binding — and continues on the `settings.model.name` default only when no route resolves. `settings.model.name` is still updated as the default for **new** sessions.

### `GET /session/:id/message-groups`

Capability tag: `session_message_deletion`. Bridge → ACP extMethod `qwen/status/session/message_groups`. This is a live-session-owner read: it resolves the session's owning runtime and never falls back to the primary workspace. The daemon-wide capability does not imply support for every session; SSH workspaces and Managed authoritative storage refuse deletion.

Lists safely attributable prompt/reply or command-display groups in active-history order. It does not acquire a writer lease for an ordinary legacy recorder. The read waits for earlier history mutations; a returned snapshot may become stale as the session changes. Deletion itself requires an idle session.

Response (200):

```json
{
  "snapshot": "<opaque selection token>",
  "groups": [
    {
      "id": "<group-id>",
      "promptId": "<prompt-id>",
      "recordIds": ["<user-record-id>", "<reply-record-id>"]
    }
  ]
}
```

`promptId` and `promptIds` are optional prompt identities; `recordIds` identifies the group's saved records. An empty history returns `groups: []`. Treat group IDs and the snapshot as opaque; pass the returned snapshot unchanged when deleting.

Errors include `404` for an unknown session, `400 unsupported_operation` for an SSH workspace, and `422 session_message_deletion_unsupported` for unsupported storage or unavailable recording. Existing writer-integrity errors may also return `409 session_writer_conflict`, `409 session_writer_lost`, `409 session_transcript_changed`, or `503 session_writer_unavailable`.

### `POST /session/:id/messages/delete`

Capability tag: `session_message_deletion`. Bridge → ACP extMethod `qwen/control/session/messages_delete`. Strict mutation gate; live-session-owner scoped with no fallback to the primary workspace. Accepts optional `X-Qwen-Client-Id` for event attribution.

Request:

```json
{ "snapshot": "<token from message-groups>", "groupIds": ["<group-id>"] }
```

Both fields are required. `snapshot` must be non-empty; `groupIds` must contain distinct non-empty strings. The selected groups must still exist in that snapshot. The server rejects busy sessions rather than queuing deletion behind a model turn.

Response (200):

```json
{
  "deletedGroupIds": ["<group-id>"],
  "deletedPromptIds": ["<daemon-prompt-id>"]
}
```

Selected original records and their owned raw compression context are physically removed from JSONL. Existing summary text, command effects, and project files are preserved. Deleting every group leaves the session available for later prompts.

Errors:

- `400 invalid_message_groups` — malformed, unknown, or duplicate group selection.
- `400 invalid_client_id` — malformed attribution header.
- `404` — session unknown.
- `409 session_busy` — prompt or history mutation active; retry after it finishes.
- `409 worktree_reset_active` — this session is being superseded by a worktree reset; reattach to the replacement session.
- `409 message_groups_conflict` — selection snapshot is stale; fetch groups again and require a new selection before retrying.
- `409 message_history_invalid` — history cannot be safely attributed; changing the selection token alone cannot repair it.
- `400 unsupported_operation` / `422 session_message_deletion_unsupported` — session/workspace storage does not support this operation; refreshing and repeating the request will not enable it.
- `409 session_writer_conflict`, `409 session_writer_lost`, `409 session_transcript_changed`, or `503 session_writer_unavailable` — exclusive transcript ownership could not be established or retained.
- `503 message_deletion_context_unavailable` — deletion **has persisted**, but the live context could not be installed. The JSON body includes `persisted: true`, `deletedGroupIds`, and `deletedPromptIds`. Reconcile the UI from authoritative history and reopen the session before sending another prompt. Do not retry deletion as though nothing was removed; later prompts remain refused until context recovery succeeds.

Subsequent history-dependent mutations and model requests while context recovery is pending return 503 `session_history_context_unavailable` without `persisted` or deletion identities. Loading or resuming the session retries installing authoritative JSONL context; only successful installation reopens model admission. Lifecycle close remains available.

After persistence the session publishes `session_messages_deleted` with data `{sessionId, deletedGroupIds, deletedPromptIds}` and optional `originatorClientId` on the **event envelope**. Internal API-history identities are not published on this wire. This event also occurs for the persisted-503 path. Peers must invalidate cached transcript, navigation, search and selection state and reload authoritative history. The originator must reconcile both successful HTTP responses and `persisted: true` errors; it must not rely on processing its own SSE echo.

### `POST /session/:id/recap`

Capability tag: `session_recap`; automatic result reuse requires `session_recap_cached`. Bridge → ACP extMethod `qwen/control/session/recap`.

Generate a one-sentence "where did I leave off" summary of the session. Wraps core's `SessionRecapGenerator` (`packages/core/src/services/sessionRecap.ts`), which runs a side-query against the fast model with tools disabled, `maxOutputTokens: 300`, and a strict `<recap>...</recap>` output format. The generator filters the session's existing GeminiClient chat history to visible user/model text, keeps at most the 30 most recent messages, and bounds input text to 8192 UTF-8 bytes including instructions and language. It hashes that budgeted dialog into `contentVersion`, coalesces concurrent identical generations, and — only for `trigger: 'automatic'` — reuses the last successful result for the same dialog version and model/provider/language key. The side-query does **not** add to the chat history.

Request body:

```json
{
  "trigger": "automatic"
}
```

`trigger` is optional; omit it (or send `{}`) to request a manual refresh, which never reads the completed cache and starts (or joins) a fresh generation. Any value other than `"automatic"` is treated as manual. Non-strict mutation gate — posture mirrors `/session/:id/prompt` (the call costs tokens but mutates no state). No SSE event is published.

Response (200):

```json
{
  "sessionId": "sess:42",
  "recap": "Debugging the auth retry race. Next: add deterministic timing to the integration test.",
  "outcome": "success",
  "contentVersion": "64-hex-sha256"
}
```

`recap` is `null` (a normal 200, not an error) when the session has fewer than two visible dialog messages after filtering (or instructions exhaust the input budget), the model/provider is unavailable, the side-query returned no extractable `<recap>...</recap>` payload, generation failed, or the request was cancelled. The core helper is best-effort and never throws. Optional `outcome` is one of `success`, `insufficient_context`, `model_unavailable`, `generation_failed`, or `cancelled`; optional `contentVersion` identifies the effective budgeted dialog and is not derived from the model, provider, or generated text. Older daemons omit both fields.

Errors:

- `400 {code: 'invalid_client_id'}` — malformed `X-Qwen-Client-Id` header.
- `404` — session unknown.

Cancellation: no HTTP-disconnect cancellation is plumbed through the bridge; each call in the child uses a 55s per-call deadline shorter than the bridge's 60s backstop timeout (`SESSION_RECAP_TIMEOUT_MS`), while shared in-flight work stays alive across a creator's deadline as long as another caller is waiting (up to a 110s shared ceiling or until all waiters leave or the live session is disposed). The transport-closed race covers ACP channel death. HTTP disconnect stops waiting on the response but does not cancel shared child work; a request-id-based cancel ext-method can plumb full end-to-end cancellation in a future release if the bandwidth cost ever justifies it.

### `POST /session/:id/mod-row`

Capability tag: `session_mod_rows`. Bridge → ACP extMethod `qwen/control/session/mod_row`.

Ask a live session's Mods for a transcript row this client draws, such as a block of the model's reply (`AssistantMessage`) or of its thinking (`Thinking`, whose `props` are `{ "text": "…" }`). The bridge declares the row sites the Web Shell draws in its `initialize` client capabilities (`_meta["qwen.modRows"]`), so the child runs each session's Mods on the `desktop` surface and offers those sites to their `ui.render` hooks.

Request body:

```json
{
  "component": "AssistantMessage",
  "props": { "text": "The block's markdown", "isFirstOfReply": true }
}
```

The child validates the site's prop names and types. It builds the event envelope with `surface: 'desktop'` and a `requestId` derived from the component and props, so clients share a row identity. Rows render one at a time in the session's Mod queue, with a 30-second deadline per render. The session can serve a cached answer after a reload or to a second client. The route uses the non-strict mutation gate because a hook can spend model tokens with `$.model.complete`. Rendering leaves the stored conversation intact. A hook that calls `$.ui.log` publishes the usual `mod_log` SSE event.

Response (200), one of:

- `{ "status": "unhooked" }` — no hook in this session hears the site (Mods off, failed to load, or none hooked it). Ask the session no more for this site.
- `{ "status": "unanswered" }` — the hooks did not answer within the child's 60 seconds, or the session changed (`/clear`) or closed during the render. Draw the row as it is and retry later if the session is still live.
- `{ "status": "answered", "props": { … } }` — draw `props`, which the hooks rewrote; without `props`, draw the row as it is.

Errors:

- `400 {code: 'invalid_mod_row'}` — the body has no valid `component` string or `props` object, or the props do not match a recognized site. The ACP extension method reports invalid params for a recognized site's invalid props.
- `400 {code: 'invalid_client_id'}` — malformed `X-Qwen-Client-Id` header.
- `404` — session unknown or not live.

An explicit session close can interrupt rendering. An HTTP disconnect leaves the request running, with a 75-second bridge backstop. The Web Shell sends one request at a time per session. ACP-over-HTTP clients have no mapping for this route.

### `POST /session/:id/generate`

Capability tag: `session_generation`.

Run request-scoped text generation from a caller-supplied prompt. The request
does not read or mutate conversation history and exposes no tools. It prefers
the configured fast model, falling back to the session's main model if the fast
model is missing or cannot be resolved. The endpoint is task-agnostic;
translation is only one possible caller-defined prompt.

Request:

```json
{ "prompt": "Translate into Chinese: Hello" }
```

The response is `text/event-stream`. The server writes an initial SSE comment
immediately, followed by `started`, an optional `thinking` progress event, zero
or more `delta` events, and `done`. The `thinking` event carries no reasoning
content. A model failure after streaming starts produces an `error` event; it
does not retry with another model. Prompts are limited to 32 KiB of UTF-8 text.
Disconnecting the HTTP client cancels the generation request.

### `POST /workspace/generate`

The `workspace_generation` capability supports stateless generation in the
primary workspace with a `prompt` body field. When the daemon advertises
`workspace_generation_options`, callers can also provide `workspaceId`,
`modelPolicy: "fast-only"`, and `reasoningEffort` for a trusted workspace.
These capabilities are independent. If only a trusted secondary workspace
supports generation, only the options capability is advertised and the caller
selects that workspace by ID.
The route uses that workspace's models, returns the same SSE envelope as
session generation, and requires no chat session. See the full request and
error contract in the [Workspace Generation design](../design/workspace-generation.md).

### `POST /session/:id/btw/stream`

Capability tag: `session_btw_stream`. Scope: live-session-owner.

Ask a tool-free side question using the live session's conversation context,
without appending to its transcript or interrupting its main task. The existing
JSON `POST /session/:id/btw` API remains available with its original behavior.

Request:

```json
{ "question": "Why?", "requestId": "unique-request-id", "resume": false }
```

`question` is a non-empty trimmed string, limited to 4096 characters before
trimming. `requestId` contains 1–64 ASCII letters, digits, underscores or hyphens.
`resume` is optional and defaults to `false`. `X-Qwen-Client-Id`, when supplied,
must name a client registered with the live session. Every start and resume
uses the resolved owner runtime and its trust and mutation gates.

The response is `text/event-stream`, with `v: 1` on every event:

| Event    | Payload                                                                     |
| -------- | --------------------------------------------------------------------------- |
| `answer` | `{ "type": "answer", "requestId": "...", "answer": "accumulated text" }`    |
| `done`   | `{ "type": "done", "requestId": "...", "answer": "trimmed complete text" }` |
| `error`  | `{ "type": "error", "requestId": "...", "code": "...", "message": "..." }`  |

Each `answer` replaces the previous text; it is not a delta to append. Partial
snapshots preserve whitespace; `done` trims leading and trailing whitespace,
matching the existing JSON BTW result. The initial snapshot can be empty. `done` and `error` terminate the stream. Heartbeat
comments are sent every 15 seconds. An answer is limited to 1 MiB of UTF-8 text;
exceeding it produces `btw_failed`. The daemon ends generation after five minutes
with `btw_timeout`; child and bridge cleanup deadlines allow another five and ten
seconds respectively. Explicit cancellation produces `btw_cancelled`; if the resolved ACP engine does
not implement the streaming generation extension method
(`qwen/control/session/generation/start`), the stream ends with non-retryable
`not_implemented`; other upstream failures produce `btw_failed`.

HTTP disconnection only detaches the subscriber. Reconnect with the same
`requestId`, question and client identity and `resume: true` to receive the latest
snapshot without starting another model call. Repeat initial submissions with
the same identity also reuse retained work. No event cursor or `Last-Event-ID`
is required. A `resume: true` request whose retained entry is missing returns
410 and never starts new work. Requests are scoped by
bridge identity, session, client and request ID; they cannot resume across a
daemon restart or replacement owner runtime.

There are at most 32 retained requests per owner runtime. Terminal receipts and
cancellation markers expire after 60 seconds and may be evicted earlier, oldest
first, to admit a new request. Active requests are not evicted. Generation does
not hold a session's shared archive admission lock while waiting for the model
or subscriber; bridge activity still protects it against idle cleanup. Explicit
session close and daemon shutdown retain their normal cancellation behavior.

Errors before SSE starts:

- `400 invalid_btw_request` — invalid question, request ID or resume flag.
- `400 invalid_client_id` — malformed or unregistered client identity.
- `403 untrusted_workspace` — the resolved non-primary owner is untrusted.
- `404 session_not_found` — no live owner exists.
- `409 btw_request_conflict` — the retained ID belongs to another question.
- `410 btw_expired` — a resume has no retained request.
- `429 btw_limit` — all 32 retained requests are active.
- `501 btw_stream_not_supported` — the owner's bridge cannot stream BTW.

### `DELETE /session/:id/btw/stream/:requestId`

Capability tag: `session_btw_stream`. Scope: live-session-owner.

Cancel the matching BTW request with the same session and client identity used
to start it. Returns empty `204`; cancellation is idempotent for a retained
request. The exact cached identity can cancel after its client detached, while
unknown IDs require a still-registered client. Cancelling an unknown ID records
a short-lived cancellation marker so a delayed initial POST cannot start work.

The route uses the same owner resolution, trust and mutation gates as streaming
POST. Invalid IDs return `400 invalid_btw_request`; invalid client identities
return `400 invalid_client_id`. An unknown cancellation returns `429 btw_limit`
when all 32 retained requests are active. A known active request can always be
cancelled even when the runtime is at capacity. Cancellation does not cancel the
main prompt or another session's BTW.

### Mutation: approval, tools, skills, init, MCP restart

The daemon exposes five mutation control routes that let remote clients change runtime posture without touching the daemon host's CLI. Approval-mode control retains its non-strict compatibility gate. Tool toggle, skill toggle, workspace init, and MCP restart use the strict mutation gate: trusted-loopback primary, bearer-authenticated, and paired Local Control requests pass. A token-less primary request that reaches the gate without trusted-loopback authority receives `401 {code: 'token_required'}`; missing or invalid configured credentials and unpaired Local Control credentials are rejected earlier with plain `401 Unauthorized`. All five:

- Accept and stamp the `X-Qwen-Client-Id` header (PR 7 audit chain). When the header carries a trusted id, the daemon emits `originatorClientId` on the corresponding SSE event so cross-client UIs can suppress echoes of their own mutations.
- Pre-flight each per-tag capability before exposing the affordance. A daemon that lacks a route returns `404`. For the Skill settings routes, tag absence can instead mean that the same paths serve the retired catalog-validated contract: the single-target route can return HTTP `404 skill_not_found` or `409 skill_not_toggleable`, while the batch route returns HTTP 200 with catalog-derived failures in `errors[]`. Do not use route probing as the version check.

The tool toggle, skill toggle, init, and MCP restart routes emit **workspace-scoped** events: every active session SSE bus receives the event, regardless of which session was attached when the mutation was triggered. `approval-mode` emits a **session-scoped** event because the change is local to one session's `Config`.

#### `POST /session/:id/approval-mode`

Capability tag: `session_approval_mode_control`. Bridge → ACP extMethod `qwen/control/session/approval_mode`.

Change the approval mode of a live session. The new mode lands inside the ACP child's per-session `Config` immediately and is restored from that session's transcript when chat recording is available. Plan's selected execution mode is restored with it. Workspace settings are NOT written by default — pass `persist: true` to also write `tools.approvalMode` to workspace settings. If recording is disabled or degraded, the mode remains live-session-only.

Request:

```json
{ "mode": "auto-edit", "persist": false }
```

`mode` must be one of `'plan' | 'default' | 'auto-edit' | 'auto' | 'yolo'` (mirror of core's `ApprovalMode` enum; the SDK exports `DAEMON_APPROVAL_MODES` for runtime validation). `persist` defaults to `false`.

Response (200):

```json
{
  "sessionId": "sess:42",
  "mode": "auto-edit",
  "previous": "default",
  "persisted": false
}
```

Errors:

- `400 {code: 'invalid_approval_mode', allowed: [...]}` — unknown mode literal.
- `400 {code: 'invalid_persist_flag'}` — `persist` is non-boolean.
- `403 {code: 'trust_gate', errorKind: 'auth_env_error'}` — the requested mode requires a trusted folder (privileged modes in untrusted workspaces are rejected by core's `Config.setApprovalMode`).
- `404` — session unknown.

SSE event (session-scoped): `approval_mode_changed` with `{sessionId, previous, next, persisted, originatorClientId?}`.

#### `POST /workspace/tools/:name/enable`

Capability tag: `workspace_tool_toggle`. Pure file IO — no ACP roundtrip.

Toggle a tool name in the workspace's `tools.disabled` settings list. Tools listed there are **not registered** at all (distinct from `permissions.deny`, which keeps the tool registered and rejects invocation). Both built-in tools and MCP-discovered tools flow through `ToolRegistry.registerTool`, which consults the disabled set.

> ⚠️ **Names must match the registry's exposed identifier exactly.** No alias resolution happens — the route stores whatever string is in the path parameter into `tools.disabled`, and the next ACP child compares against `tool.name` at register time. Built-ins use their canonical registry name (snake_case verb form): `run_shell_command`, `read_file`, `write_file`, `list_directory`, `glob`, `grep_search`, `web_fetch`, etc. — NOT the display labels (`Shell`, `Read`, `Write`) that the CLI surfaces. MCP-discovered tools use the qualified `mcp__<server>__<name>` form (which is also the form `tool_toggled` events broadcast and what `GET /workspace/mcp` lists). Disabling `Bash` will NOT prevent `run_shell_command` from registering on the next session.

Live ACP children retain already-registered tools — the toggle takes effect on the **next** ACP child spawn. Combine with `POST /workspace/mcp/:server/restart` (for MCP-sourced tools) or new-session creation to make the change effective in the current daemon.

Unknown tool names are accepted: pre-disabling a not-yet-installed MCP tool is a legitimate use case.

Request:

```json
{ "enabled": false }
```

Response (200):

```json
{ "toolName": "run_shell_command", "enabled": false }
```

Errors:

- `400 {code: 'invalid_tool_name'}` — empty path parameter, or path parameter exceeds the 256-character cap.
- `400 {code: 'invalid_enabled_flag'}` — `enabled` missing or non-boolean.

SSE event (workspace-scoped): `tool_toggled` with `{toolName, enabled, originatorClientId?}`.

#### Split Skills config and runtime routes

Capability tag: `workspace_skills_config_runtime`.

`GET /workspace/config/skills` reads the daemon-local global configuration owner. `GET /workspaces/:workspace/config/skills` reads the exact registered workspace configuration and does not require a live or trusted runtime. Both return the normal Skills status shape without a required `runtimeEpoch`:

```json
{
  "v": 1,
  "workspaceCwd": "/work/project",
  "initialized": true,
  "skills": []
}
```

`GET /workspace/runtime/skills` and `GET /workspaces/:workspace/runtime/skills` read the selected trusted runtime without starting it. A live catalog includes the runtime generation that produced it:

```json
{
  "v": 1,
  "workspaceCwd": "/work/project",
  "initialized": true,
  "runtimeEpoch": 4,
  "skills": []
}
```

Global installation and deletion use `POST /workspace/config/skills/install` and `DELETE /workspace/config/skills/:name?scope=global`. Workspace installation, deletion, and enablement use `POST /workspaces/:workspace/config/skills/install`, `DELETE /workspaces/:workspace/config/skills/:name?scope=workspace`, and `POST /workspaces/:workspace/config/skills/:name/enable`. Config writes commit durable state before scheduling runtime reconciliation. Their `activation` is `deferred` when no current runtime can be updated and `reconciling` when an update has been queued; a no-op toggle preserves the facade's activation instead of claiming that a runtime refresh occurred.

Config deletion returns `503 skills_config_unavailable` instead of a definitive not-found response when the daemon-local Skill inventory cannot be enumerated. Runtime deletion (`DELETE /workspace/skills/:name` and its workspace-qualified form) requires a freshly enumerated catalog: it returns the same `503 skills_config_unavailable` when neither the runtime catalog nor daemon-local enumeration yields an initialized catalog, even if a retained observation exists. `404 skill_not_found` means the catalog was enumerated and the name is not in it.

The singular mutation owner rejects workspace scope with `400 workspace_scope_requires_qualified_workspace`; qualified mutations reject global scope with `400 global_scope_requires_singular_owner`. Qualified writes require a trusted workspace. A legacy injected bridge returns `501 workspace_runtime_not_supported` for qualified config writes that require runtime coordination. Unknown, removed, transitioning, and draining workspaces follow the standard qualified-workspace errors and never fall back to primary.

#### Native Skill archive installation and receipts

`skill_archive_install` and `skill_zip_file_source` advertise native ZIP inputs and the corresponding owner-scoped receipt queries. Both are confined to the modern config surface. Their `limits.maxSkillArchiveBytes`, `maxSkillArchiveExpandedBytes`, `maxSkillArchiveEntries`, and `maxSkillArchiveManifestBytes` apply only to these two sources: 50 MiB compressed, 200 MiB expanded, 4096 ZIP records, and 32 MiB for the effective root `SKILL.md`. Explicit directories and ignored metadata count as records before filtering; implicit parents do not. Ignored metadata is not inflated. Legacy base64, directory and GitHub limits, including the 10 MiB JSON parser, remain unchanged.

- `POST /workspace/config/skills/install-archive?name=...&attemptId=...` installs globally; `/workspaces/:workspace/config/skills/install-archive` installs into the selected workspace. Send `application/octet-stream` without HTTP content encoding. The route fixes the scope.
- The existing modern JSON install routes also accept `{ "name": "example", "scope": "global", "attemptId": "<UUID>", "source": { "type": "zip-file", "path": "/absolute/daemon/path.zip", "sha256": "<optional 64 hex digits>" } }`. Qualified routes require `scope: "workspace"`. The daemon copies the opened regular file into private storage and never removes or renames the caller's file. Keep the source stable while it is copied; metadata checks alone are not an atomic snapshot.
- `GET /workspace/config/skills/install-attempts/:attemptId` and `GET /workspaces/:workspace/config/skills/install-attempts/:attemptId` query the original owner. Responses carry `running` (with phase), `committed`, `not_committed`, or `recovery_required`. Missing or inaccessible receipts mean the result cannot be confirmed. Queries neither start a runtime nor acquire the mutation coordinator.

The client supplies a UUID before sending; the SDK can generate it. A duplicate ID under the same owner returns 409 without repeating the installation. Two operations may be active per daemon, including lock waits and cleanup; further admission returns 429 with `Retry-After`. There is one 120-second budget covering receipt intake through publication admission. Cancellation before publication stops the operation; after admission, commit or rollback finishes even if the HTTP connection disappears.

Success retains the mutation result and activation, adding `attemptId` and `archiveSha256`. A post-commit activation failure is an `activationWarning`, not a failed commit. Receipts are process-local historical outcomes, retained for ten minutes after work settles, with a capacity of 256 and no early eviction. They do not prove that a later operation has not replaced the installed content. Restart, expiry or loss of owner access makes the result unknown. Clients must query after ambiguous failures and must not automatically retransmit.

#### Inline Skill file editing, creation, and source refresh

Capability tag: `workspace_skill_files` (conditional on the workspace runtime; suppressed in the execution sandbox and `NO_MANAGED_EQUIVALENT` for managed workspaces). Singular routes are `/workspace/config/skills/...` and only accept `scope: "global"`; workspace-qualified routes are `/workspaces/:workspace/config/skills/...` and only accept `scope: "workspace"`. Singular writes use the primary generation and workspace-qualified reads and writes never fall back to the primary runtime.

| Route                                  | Request                                 | Response                                                                                                           |
| -------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `GET .../skills/:name/files`           | optional `?level=`                      | `{ skillName, level, scope?, writable, files: [{ path, size, binary? }], source? }` with `Cache-Control: no-store` |
| `GET .../skills/:name/file`            | `?path=&level=`                         | `{ skillName, path, content, size, writable }`                                                                     |
| `POST .../skills/create`               | `{ name, description, scope, body? }`   | mutation result (`skillName`, `scope`, `installedPath`) plus `activation`                                          |
| `PUT .../skills/:name/file`            | `{ scope, path, content, createOnly? }` | `{ skillName, scope, path, size, created }` plus `activation`                                                      |
| `DELETE .../skills/:name/file`         | `?scope=&path=`                         | `{ skillName, scope, path, deleted: true }` plus `activation`                                                      |
| `POST .../skills/:name/refresh-source` | `{ scope }`                             | mutation result plus `source` metadata and `changes: { added, updated, removed, unchanged }`, plus `activation`    |

Relative paths are `/`-separated, at most 512 characters and 16 segments; empty paths, leading/trailing whitespace, `.`/`..`, control characters, backslashes, absolute paths, Windows-targeted drive/ADS/device/trailing-dot/trailing-space forms, `...` components, and reserved names (`.git`, `__MACOSX`, `.DS_Store`, `._*`, `.qwen-edit-*`, `.qwen-skill-source.json` at any depth) are rejected. `SKILL.md` must be valid frontmatter with a matching name and cannot be deleted through `DELETE .../file`. `PUT .../file` with `createOnly: true` rejects an existing path with `409 skill_file_exists` atomically instead of overwriting it. The editable tree allows up to 4096 files, 1 MiB per file, and 16 MiB total; binary, non-UTF-8, oversized, and symlinked entries are not editable or readable through the file endpoints, and hard-linked entries are hidden and rejected for project/user Skills (bundled and extension package trees may use read-only hard links). Bundled and extension Skills are read-only (`403 skill_read_only`). Writes also fail closed with `403 untrusted_workspace` for untrusted targets, and untrusted read routes expose only bundled Skills. `POST .../refresh-source` is available only for writable Skills installed in the canonical `$QWEN_HOME/skills` or `<workspace>/.qwen/skills` directory with daemon-authored `.qwen-skill-source.json` metadata; other provider directories such as `.agents/skills` return `409 skill_not_refreshable`. Refresh replaces the Skill atomically from its recorded GitHub source, removes local-only files, and returns the before/after file summary. GitHub source URLs embedding credentials, query parameters, or fragments are rejected with `400 invalid_skill_source` and are never persisted in `.qwen-skill-source.json`. Writes and refresh check the request-bound workspace generation immediately before publication.

#### `POST /workspace/skills/refresh`

Capability tag: `workspace_session_refresh`. The workspace-qualified form is `POST /workspaces/:workspace/skills/refresh`. The singular route owns the primary runtime; the qualified route resolves the exact selected trusted runtime and never falls back to primary. Both use the strict mutation gate and existing client identity checks.

Explicitly reload Skill settings and content for all live sessions, or only the supplied session IDs:

```json
{ "sessionIds": ["session-1", "session-2"] }
```

Omitting `sessionIds` refreshes all live sessions. IDs must be non-empty strings and are deduplicated in request order; `[]` returns zero counts without refreshing sessions or caches. Invalid request shapes return HTTP 400. Unknown IDs and IDs owned by another workspace return HTTP 404 before any refresh begins. Selected sessions are routed only to their owning execution-engine channels; unrelated channels receive no refresh command.

Response (200):

```json
{
  "sessionsRefreshed": 2,
  "sessionsFailed": 0,
  "configsRefreshed": 3,
  "configsFailed": 0,
  "reason": "all"
}
```

Counts describe the selected sessions and the shared/session configurations refreshed for their owner channels. Selection controls immediate session refresh and command notifications; shared channel caches can change, and workspace events remain workspace-wide. The explicit request does not update the Skill coordinator's revision or readiness. Skill enable/disable, install/delete and automatic reconciliation retain their existing full-refresh behavior. This route does not add `refreshRuntime` or `sessionIds` to Skill toggle bodies.

#### `POST /workspace/skills/:name/enable`

Capability tag: `workspace_skill_settings_toggle`. The workspace-qualified form is `POST /workspaces/:workspace/skills/:name/enable`.

Update the workspace Skill settings for a name. On enable, the daemon first resolves extension-authored names against a fresh catalog observation, bypassing retained data and read throttling and awaiting ACP plus daemon-local fallback if needed; if both fresh sources fail, a retained observation is used before the legacy name heuristic. Names are not validated against the catalog. Disable does not read the catalog. The trimmed request name is passed to persistence and returned in the response. Enabling any name records a workspace `skills.enabled` opt-in, even before installation; disabling removes that opt-in and adds a workspace `skills.disabled` entry. Existing entries for Skills that are no longer loaded are preserved, and duplicate/case-variant entries for the target are collapsed. A hard `skills.disabled` entry inherited from a higher scope remains authoritative for effective availability, but does not prevent the workspace scope from recording or removing its own declaration. Workspace declarations otherwise participate in the usual `skills.disabled > skills.enabled > skills.defaultDisabled` resolution and can override higher-scope `skills.defaultDisabled` or `skills.enabled` entries.

This is different from the ACP `qwen/skills/setEnabled` managed-skill operation and the `disable-model-invocation` frontmatter field. For an active Extension parent, effective Skill availability follows `skills.disabled` > `skills.enabled` > `skills.defaultDisabled` > workspace internal override > manifest `skillStates` > enabled. Both hard and default disables remove the skill from slash-command/model availability and reject later skill execution. `disable-model-invocation: true` keeps direct user invocation available and only hides the skill from model invocation.

Request:

```json
{ "enabled": false }
```

Response (200):

```json
{
  "skillName": "review",
  "enabled": false,
  "changed": true,
  "activation": "applied",
  "sessionsRefreshed": 2,
  "sessionsFailed": 0
}
```

`activation` reflects child liveness and any required refresh independently from `changed`. It is `applied` when an ACP child is live and any required refresh succeeds, `deferred` when no child was live at the liveness check or a changed request loses its child/session during the required refresh, and `partial` when at least one other required refresh fails. A no-op can therefore be `applied` or `deferred` with `changed: false`; when `changed` is true and activation is `deferred`, the persisted declaration is used when a child starts. Busy sessions are included in a required refresh. The daemon reloads workspace settings for the ACP child and every active session, notifies SkillManager consumers, and pushes `available_commands_update` when the rebuilt catalog differs from the last successfully pushed snapshot. An unchanged command snapshot is suppressed; clients should use `settings_changed` to observe changed settings declarations independently of catalog delivery. A request already sent to the model is not rewritten; subsequent validation, command snapshots, and model contexts use the new state. If persistence fails, no refresh or event is emitted. If a session refresh fails, the committed setting is retained. When the child returns per-session results, the session counts are exact. If the refresh control itself fails before returning those results, `sessionsFailed: 1` is a conservative lower bound indicating that the refresh request failed.

Errors:

- `400 {code: 'invalid_skill_name'}` — empty path parameter, or more than 256 characters.
- `400 {code: 'invalid_enabled_flag'}` — `enabled` missing or non-boolean.
- `403 {code: 'untrusted_workspace'}` — the selected workspace is not trusted.

The mutation reuses the workspace-scoped `settings_changed` event for each changed key (`skills.disabled` and/or `skills.enabled`); it does not add a new event type. Each of those events includes the same `mutation` object: `{ id, kind: 'skill_toggle', skills: [{ name, enabled }], activation, sessionsRefreshed, sessionsFailed }`. `id` correlates every settings event produced by one toggle request. `skills` lists the requested names and requested enabled values whose workspace settings declarations actually changed; a higher-scope setting can leave effective availability unchanged. Workspace skill status cells include optional `disabledReason: 'hard' | 'default' | 'inactive_extension'` and `lockedScope: 'system' | 'user' | 'systemDefaults'` fields.

#### `POST /workspace/skills/enable`

Capability tag: `workspace_skill_settings_batch_toggle`. The workspace-qualified form is `POST /workspaces/:workspace/skills/enable`.

Update workspace Skill settings for up to 100 names in one request; the cap counts the raw `skillNames` entries before deduplication. Names are trimmed and deduplicated case-insensitively while preserving first-seen order and casing. On enable, the daemon first resolves extension-authored names against a fresh catalog observation, bypassing retained data and read throttling and awaiting ACP plus daemon-local fallback if needed; if both fresh sources fail, a retained observation is used before the legacy name heuristic. Names are not validated against the catalog. Disable does not read the catalog. It applies all resulting declaration changes in at most one locked settings write and, when anything changed, refreshes active sessions once. Enabling always records an explicit workspace `skills.enabled` opt-in, including names not yet installed, so it can override an Extension's internal disablement. Repeating an identical declaration remains a no-op. Unexpected persistence or runtime-generation failures fail the whole request.

Request:

```json
{
  "skillNames": ["review", "deploy", "missing"],
  "enabled": false
}
```

Response (200):

```json
{
  "enabled": false,
  "activation": "applied",
  "sessionsRefreshed": 2,
  "sessionsFailed": 0,
  "results": [
    {
      "skillName": "review",
      "enabled": false,
      "changed": true
    },
    {
      "skillName": "deploy",
      "enabled": false,
      "changed": true
    },
    {
      "skillName": "missing",
      "enabled": false,
      "changed": true
    }
  ],
  "errors": []
}
```

Malformed requests return HTTP 400 with `invalid_skill_names`, `invalid_skill_name`, or `invalid_enabled_flag`. Authentication, workspace trust, client identity, unexpected persistence failures, and runtime-generation failures fail the whole request through the standard route gates. `errors` remains in the response for wire compatibility and is empty for structurally valid names. Batch-level `activation`, `sessionsRefreshed`, and `sessionsFailed` describe child liveness and the single live-session refresh shared by all changed results. A batch in which no target changed can still answer `applied` when a child is live or `deferred` when none exists, matching the single-Skill no-op response, so derive what actually changed from each result's `changed` flag. When at least one target changes, the daemon emits the same `settings_changed` mutation metadata as the single-Skill route; every `skills.disabled` / `skills.enabled` event from that request shares one `mutation.id`.

#### `PUT /skills/activation`

Capability: `user_skill_activation` (advertised when User settings persistence is available). This process-global mutation saves User Skill preferences without requiring a trusted workspace or scanning installed Skills. It uses the usual authenticated mutation gates; an optional `X-Qwen-Client-Id` must belong to a still-managed runtime, including one being drained.

```json
{
  "skillNames": ["rust:pdf", "go:review"],
  "state": "enabled"
}
```

Supply 1–100 names (at most 256 characters each). Names are trimmed and deduplicated case-insensitively. `state` is `enabled` or `disabled`. Only `disabled` accepts `mode`: `hard` (default) or `default`. Names need not be installed yet. Invalid batches are rejected before any write.

Qwen reads the latest User settings under its settings write lock, adds each explicit name to `skills.enabled`, `skills.disabled`, or `skills.defaultDisabled`, and removes that same name from the other two lists in one save. Other names, spellings, scopes, and settings are preserved. In particular, enabling `rust:pdf` does not remove a `pdf` restriction. Explicit bare names retain the existing matching rules. System restrictions still apply.

```json
{
  "scope": "user",
  "state": "enabled",
  "results": [
    { "skillName": "rust:pdf", "changed": true },
    { "skillName": "go:review", "changed": true }
  ],
  "propagation": "queued"
}
```

Disabled responses also include the normalized `mode`. `propagation` describes scheduling, not measured availability: `queued` means at least one live runtime queued a refresh; `deferred` means saved settings await runtime lifecycle work; `not_required` means this request changed nothing. A no-op neither writes nor emits events and does not certify completion of earlier refreshes. Read the existing workspace configuration and runtime Skill status endpoints for effective state.

Successful changes invalidate configuration caches and broadcast ordinary `settings_changed` events with `scope: "user"`. Refreshes re-read User and Workspace settings atomically; failed configuration or session refreshes retain pending work for lifecycle recovery and bounded retries. Existing workspace-only refresh behavior is unchanged.

Malformed input returns HTTP 400 (`invalid_skill_names`, `invalid_skill_name`, `invalid_skill_activation_state`, or `invalid_skill_activation_mode`). A primary runtime generation closed before commit returns HTTP 503 with `Retry-After: 1`, as on settings routes. The SDK exposes `setUserSkillsActivation(skillNames, activation, { clientId? })` and sends one PUT without a preliminary configuration read.

#### `POST /workspace/init`

Capability tag: `workspace_init`. Pure file IO — no ACP roundtrip, **no LLM invocation**.

Scaffold an empty `QWEN.md` (or the workspace `context.fileName` settings override) at the daemon's primary workspace root. Mechanical only — for AI-driven content fill, follow up with `POST /session/:id/prompt`.

Default refuses to overwrite when the target file exists with non-whitespace content. Whitespace-only files are treated as absent (matches the local `/init` slash command).

Request:

```json
{ "force": false }
```

Response (200):

```json
{ "path": "/work/bound/QWEN.md", "action": "created" }
```

`action` is `'created'` for fresh creates, `'noop'` when an existing whitespace-only file was left untouched (no write performed), and `'overwrote'` when `force: true` replaced non-empty content. The `workspace_initialized` SSE event mirrors the response action — observers can filter for `action !== 'noop'` to react only to actual on-disk changes.

Errors:

- `400 {code: 'invalid_force_flag'}` — `force` is non-boolean.
- `409 {code: 'workspace_init_conflict', path, existingSize}` — file exists with non-whitespace content and `force` is omitted/false. Body carries the absolute path and size (bytes) so SDK clients can render an "overwrite N bytes?" prompt without re-stat'ing.

SSE event (workspace-scoped): `workspace_initialized` with `{path, action, originatorClientId?}`.

#### `POST /workspace/mcp/reload`

Reload persisted MCP settings into the workspace discovery config and every
active session. The workspace-qualified form is
`POST /workspaces/:workspace/mcp/reload`.

Request body:

```json
{ "forceReconnectAll": true }
```

`forceReconnectAll` is optional and defaults to `false`, preserving
incremental reconciliation. When true, the daemon reconnects every eligible
configured MCP server after the settings reconciliation. Alternatively, pass
`forceReconnectWhich: ["server-a", "server-b"]` to reconnect only named
servers. The options are mutually exclusive. A forced reconnect causes each
transport to read credentials that another local Qwen Code process may have
written to token storage; it does not start an OAuth authorization flow.

The route returns `202 { "accepted": true }`; poll `GET /workspace/mcp` for
the final connection status. Invalid option values return 400.

#### `POST /workspace/mcp/:server/restart`

Capability tag: `workspace_mcp_restart`. Bridge → ACP extMethod `qwen/control/workspace/mcp/restart`.

Restart a configured MCP server through the ACP child's `McpClientManager.discoverMcpToolsForServer` (disconnect + reconnect + rediscover). Pre-checks the live budget snapshot from PR 14 v1's accounting so a restart on a budget-saturated workspace returns a soft refusal rather than triggering a `BudgetExhaustedError` cascade.

Request body is empty (`{}`). The path parameter is the URL-encoded server name as it appears in `mcpServers` config.

Response (200) — discriminated union on `restarted`:

```json
{ "serverName": "docs", "restarted": true, "durationMs": 1234 }
```

```json
{
  "serverName": "docs",
  "restarted": false,
  "skipped": true,
  "reason": "budget_would_exceed"
}
```

Soft skip reasons (all return 200):

| `reason`                | Meaning                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'in_flight'`           | Another discovery / restart for this server is already in progress. The route returns immediately rather than awaiting the original promise. Caller should retry after a short delay. |
| `'disabled'`            | Server is configured but listed in `excludedMcpServers`. Re-enable before restart.                                                                                                    |
| `'budget_would_exceed'` | Daemon is `--mcp-budget-mode=enforce`, the target server is not currently in `reservedSlots`, and the live total has reached `clientBudget`. Caller should free a slot first.         |

Errors (non-2xx):

- `400 {code: 'invalid_server_name'}` — empty path parameter.
- `404` — server name not in `mcpServers` config, or no live ACP channel exists (restart inherently requires a live `McpClientManager` instance).
- `500` — internal error (e.g. `ToolRegistry` not initialized).

SSE events (workspace-scoped): `mcp_server_restarted` with `{serverName, durationMs, originatorClientId?}` on success; `mcp_server_restart_refused` with `{serverName, reason, originatorClientId?}` on soft skip.

#### `POST /workspaces/:workspace/language`

Sessionless workspace UI-language sync, registered when settings persistence is available. Ownership: selected-runtime. Resolves the workspace id or encoded absolute cwd, requires an active trusted runtime and validates client ownership against that runtime. Inactive generations return `503 workspace_runtime_unavailable`; unresolved selectors never fall back to the primary workspace.

Request: `{ "language": "zh" }`. The language uses the same supported codes as `POST /language`. Persists only the selected workspace's `general.language`, then reads its effective merged setting and synchronizes already-live channels through `qwen/control/user/language` with `scope: "workspace"`. Cold channels are skipped without starting a process or creating a conversation. Output language and model settings remain unchanged; `syncOutputLanguage: true` is rejected.

The response has the same shape as `POST /language`, with `outputLanguage: null`; `language` is the effective configured locale (including `auto`) and `refresh` counts the selected runtime only. A workspace `language_changed` event is emitted on success. The SDK exposes `client.workspaceByCwd(cwd).setUiLanguage(language)` over REST, independently of the session transport.

#### `POST /language`

Capability tag: `user_language_sync` (conditional — advertised only when settings persistence is available, same condition as `workspace_settings`). Bridge → ACP extMethod `qwen/control/user/language` per trusted runtime with a live channel.

Sessionless **user-level** language sync (issue #10234), for hosts that need to switch language before any session exists (e.g. a welcome page). Ownership classification: process-global — it mutates user-global state only (`~/.qwen/settings.json`, the global `~/.qwen/output-language.md`) plus best-effort runtime refresh, so it takes neither a workspace selector nor a session id. Registered behind the non-strict `mutate()` gate, matching the sibling `POST /session/:id/language`.

The daemon process is the single writer: it persists `general.language` (and, when `syncOutputLanguage` is true, `general.outputLanguage` plus the global `output-language.md`) before fanning out. Each trusted runtime then switches its own process UI language and reloads user-scope settings from disk; when `syncOutputLanguage` is true, it also refreshes every local session's system instruction. Differences from the session-scoped route:

- Project-bound output-language files are NOT rewritten — a session whose workspace has its own `.qwen/output-language.md` keeps that override (project scope wins on refresh).
- Zero sessions and zero live runtime channels are a **success**, not an error; a runtime without a live channel is skipped (not failed) and reads the persisted files when its channel next spawns.
- Untrusted workspace runtimes are skipped, matching the session route's `403 untrusted_workspace` posture.

Request:

```json
{ "language": "zh", "syncOutputLanguage": true }
```

`language` must be one of the codes listed in `/capabilities` `supportedLanguages` (plus `'auto'`); `syncOutputLanguage` defaults to `false`.

Response (200):

```json
{
  "language": "zh",
  "outputLanguage": "Chinese",
  "refresh": { "runtimes": 1, "sessions": 2, "failed": 0 }
}
```

`language` is the daemon-resolved UI locale, so an `'auto'` request can return a concrete language; hosts should read the persisted `general.language` setting for selector state. `outputLanguage` is `null` when `syncOutputLanguage` was false. `refresh.runtimes` counts runtimes that applied the switch over a live channel; `refresh.sessions` sums per-session system-instruction refreshes; `refresh.failed` aggregates per-session refresh failures and failed runtimes (fan-out is best-effort and never fails the request after persistence succeeded).

Errors:

- `400 {code: 'invalid_language', allowed: [...]}` — unknown language code.
- `400 {code: 'invalid_sync_flag'}` — `syncOutputLanguage` is non-boolean.
- `400 {code: 'invalid_client_id'}` — `X-Qwen-Client-Id` is not a client known to any runtime (header is optional; omit it when no session exists).
- `500 {code: 'persist_error'}` — user-settings or output-language file write failed; the failing step and everything after it did not run (earlier applied steps, such as the `general.language` write, are not rolled back).
- `404` — daemon predates the route, or was built without settings persistence (check the capability tag).

SSE event (workspace-scoped, on every runtime's session buses): `language_changed` with `{language, outputLanguage, userLevel: true, originatorClientId?}`. The `userLevel: true` marker distinguishes this fan-out from the session route's per-session event, which carries `sessionId` instead.

### Runtime MCP server management

Add or remove MCP servers at runtime without restarting the daemon. Runtime entries live in an ephemeral overlay that **shadows** settings-defined servers of the same name; the underlying `settings.json` / `mcpServers` config is never written to.

**Pre-flight:** check `caps.features` for `mcp_server_runtime_mutation` before calling either route. Older daemons without this tag return `404`.

#### `POST /workspace/mcp/servers` — add a runtime MCP server

Strict-gated (trusted-loopback primary or operator credentials required). Connects the server immediately via the live `McpClientManager` and discovers its tools.

Request:

```json
{
  "name": "my-server",
  "config": {
    "command": "npx",
    "args": ["-y", "@my-org/mcp-server"]
  }
}
```

`name` must be alphanumeric plus `_` and `-` (max 256 characters). `config` is the same MCP server configuration object used in `settings.json` `mcpServers` entries (transport-dependent fields: `command`/`args` for stdio, `url` for SSE/HTTP). Security-sensitive fields (`trust`, `env`, `cwd`, `oauth`, `headers`, `authProviderType`, `includeTools`, `excludeTools`, `type`) are stripped by the daemon and ignored.

Response (200) — success:

```json
{
  "name": "my-server",
  "transport": "stdio",
  "replaced": false,
  "shadowedSettings": false,
  "toolCount": 3,
  "originatorClientId": "client-1"
}
```

- `replaced: true` — a runtime entry with the same name already existed and the config fingerprint differs; old connection torn down, new one established. When the fingerprint matches (idempotent re-add), `replaced` is `false`.
- `shadowedSettings: true` — a settings-defined server with the same name exists; the runtime entry now shadows it. The settings entry is untouched and re-emerges if the runtime entry is later removed.
- `toolCount` — number of tools discovered on the newly connected server.

Response (200) — soft refuse (budget warning mode):

```json
{
  "name": "my-server",
  "skipped": true,
  "reason": "budget_warning_only"
}
```

Returned when `--mcp-budget-mode=warn` and adding the server would exceed the configured `--mcp-client-budget`. The server is NOT connected. Callers should surface the budget pressure to the user.

Errors:

| Status | Code                      | When                                                                                               |
| ------ | ------------------------- | -------------------------------------------------------------------------------------------------- |
| `400`  | `invalid_server_name`     | Name empty, exceeds 256 chars, or contains characters outside `[A-Za-z0-9_-]`                      |
| `400`  | `missing_required_field`  | `config` missing or not a non-null object                                                          |
| `400`  | `invalid_client_id`       | `X-Qwen-Client-Id` header present but not registered for this workspace                            |
| `400`  | `invalid_config`          | Config shape rejected by the MCP transport validator                                               |
| `401`  | `token_required`          | Non-trusted token-less request denied by the strict gate                                           |
| `409`  | `mcp_budget_would_exceed` | `--mcp-budget-mode=enforce` and budget is full                                                     |
| `502`  | `mcp_server_spawn_failed` | Server process exited or timed out during connect; body carries `serverName`, `exitCode`, `stderr` |
| `503`  | `acp_channel_unavailable` | No live ACP child (no session has been created yet)                                                |

#### `DELETE /workspace/mcp/servers/:name` — remove a runtime MCP server

Strict-gated. Disconnects the server and removes it from the runtime overlay. Idempotent — removing a name that was never added returns a skip response (not an error).

The `:name` path parameter is the URL-encoded server name.

Response (200) — success:

```json
{
  "name": "my-server",
  "removed": true,
  "wasShadowingSettings": false,
  "originatorClientId": "client-1"
}
```

- `wasShadowingSettings: true` — the removed runtime entry was shadowing a settings-defined server of the same name. That settings entry is now un-shadowed and will be used on next discovery/restart.

Response (200) — idempotent skip:

```json
{
  "name": "ghost",
  "skipped": true,
  "reason": "not_present"
}
```

Returned when the name was not in the runtime overlay (it may still exist in settings — settings entries cannot be removed via this route).

Errors:

| Status | Code                      | When                                                                          |
| ------ | ------------------------- | ----------------------------------------------------------------------------- |
| `400`  | `invalid_server_name`     | Name empty, exceeds 256 chars, or contains characters outside `[A-Za-z0-9_-]` |
| `400`  | `invalid_client_id`       | `X-Qwen-Client-Id` header present but not registered for this workspace       |
| `401`  | `token_required`          | Non-trusted token-less request denied by the strict gate                      |
| `503`  | `acp_channel_unavailable` | No live ACP child                                                             |

#### Shadow semantics

Runtime entries form an ephemeral overlay on top of settings-defined MCP servers:

- **Adding** a runtime server with the same name as a settings entry **shadows** it — the runtime config takes precedence. The original settings entry is not modified.
- **Removing** a runtime server that was shadowing a settings entry **un-shadows** it — the settings-defined config becomes active again on next connection.
- **Daemon restart** loses all runtime entries. Only settings-defined servers survive across restarts. Runtime servers are session-lifetime scoped.
- **`GET /workspace/mcp`** reports the merged view — both settings-defined and runtime servers appear in the `servers[]` array. There is no wire-level distinction between the two origins in the snapshot today.

#### Events

Both routes emit **workspace-scoped** SSE events (all active session buses receive them):

| Event                | Emitted when                    | Payload fields                                                                         |
| -------------------- | ------------------------------- | -------------------------------------------------------------------------------------- |
| `mcp_server_added`   | `POST` succeeds (not skipped)   | `name`, `transport`, `replaced`, `shadowedSettings`, `toolCount`, `originatorClientId` |
| `mcp_server_removed` | `DELETE` succeeds (not skipped) | `name`, `wasShadowingSettings`, `originatorClientId`                                   |

Skipped responses (`budget_warning_only`, `not_present`) do NOT emit events.

Budget-related events from the existing `mcp_guardrail_events` surface (`mcp_budget_warning`, `mcp_child_refused_batch`) also fire when runtime additions cross the budget threshold.

### `GET /session/:id/events` (SSE)

Subscribe to the session's event stream.

Headers:

```
Accept: text/event-stream
Last-Event-ID: 42        ← optional, replays from after id 42
X-Qwen-Event-Epoch: ...  ← optional, pairs the cursor with its bus epoch
X-Qwen-Client-Id: ...    ← optional client identity and diagnostic correlation
```

Query params:

| Param              | Required | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxQueued`        | no       | Per-subscriber **live frame backlog** cap. Range `[16, 2048]`, default 256. Replay frames force-pushed at subscribe time are exempt from the frame and byte caps; what actually consumes them is live events that arrive while the subscriber is still draining a large `Last-Event-ID: 0` replay. Bump for cold reconnects so the live tail doesn't trip the slow-client warning / eviction before the consumer catches up. The live serialized-byte cap is fixed daemon-side (default 2 MiB) and has no query parameter. Out-of-range / non-decimal / present-but-empty values return `400 invalid_max_queued` before the SSE handshake opens. Pre-flight `caps.features.slow_client_warning` — old daemons silently ignore the param. |
| `connectReason`    | no       | Client-reported diagnostic hint: `initial`, `resume`, `prompt_restart`, `stream_end`, `transport_error`, `state_resync`, or `unknown`. Invalid values normalize to `unknown` and never reject the handshake. The daemon does not use this field for auth, replay, eviction, deduplication, or stream replacement.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `previousStreamId` | no       | UUID of the previous accepted REST/SSE stream reported by the client. Invalid values are ignored. This is best-effort lineage only and never changes stream behavior.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

A successful handshake includes `X-Qwen-SSE-Stream-Id: <uuid>`. Browser gateways must preserve that response header and expose it through `Access-Control-Expose-Headers`. Old daemons or intermediaries may omit it; clients must continue normally and treat lineage as unavailable. The id identifies this physical REST/SSE connection and correlates its daemon lifecycle, queue diagnostics, and request trace.

Frame format. The `data:` line is the **full event envelope**, JSON-stringified on a single line — `{id?, v, type, data, originatorClientId?}`. The ACP-specific payload (`sessionUpdate`, `requestPermission` arguments, etc.) sits under the envelope's `data` field; the envelope's own `type` matches the SSE `event:` line.

```
id: 7
event: session_update
data: {"id":7,"v":1,"type":"session_update","data":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"…"}}}

id: 8
event: permission_request
data: {"id":8,"v":1,"type":"permission_request","data":{"requestId":"<uuid>","sessionId":"<sid>","toolCall":{...},"options":[...]}}

: heartbeat              ← every 15s, no payload

event: client_evicted    ← terminal frame, no id (synthetic)
data: {"v":1,"type":"client_evicted","data":{"reason":"queue_overflow","droppedAfter":42,"queueSize":256,"maxQueued":256,"queuedBytes":1800000,"maxQueuedBytes":2097152}}

event: client_evicted    ← terminal frame for byte overflow, no id (synthetic)
data: {"v":1,"type":"client_evicted","data":{"reason":"queue_bytes_overflow","droppedAfter":43,"queueSize":1,"maxQueued":256,"queuedBytes":1900000,"maxQueuedBytes":2097152,"eventBytes":300000}}
```

The SSE-level `id:` / `event:` lines duplicate `envelope.id` / `envelope.type` for EventSource compatibility. Raw-`fetch` consumers (the SDK's `parseSseStream`) read everything off the JSON envelope and ignore the SSE preamble lines.

| Event type                | Trigger                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_update`          | Any ACP `sessionUpdate` notification (LLM chunks, tool calls, usage)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `permission_request`      | Agent asked for tool approval                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `permission_resolved`     | Some client voted on a permission via `POST /permission/:requestId`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `permission_partial_vote` | (consensus only) A vote was recorded but quorum not yet reached. Carries `{requestId, sessionId, votesReceived, votesNeeded, quorum, optionTallies}`. Pre-flight `caps.features.permission_mediation`.                                                                                                                                                                                                                                                                                                                                                                      |
| `permission_forbidden`    | A vote was rejected by the active policy (`designated` mismatch, `local-only` non-loopback, or `consensus` voter not in snapshot). Carries `{requestId, sessionId, clientId?, reason}`. Pre-flight `caps.features.permission_mediation`.                                                                                                                                                                                                                                                                                                                                    |
| `model_switched`          | `POST /session/:id/model` succeeded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `model_switch_failed`     | `POST /session/:id/model` rejected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `retry_status`            | Live model-retry backoff state changed. Active frame data: `{sessionId, active: true, attempt, maxRetries, delayMs, retryAt, statusCode?, phase?, errorMessage?}` (`phase` is `http` or `rate_limit`). Clear frame data: `{sessionId, active: false}`. Ephemeral in-memory state only — never written to session transcripts and dropped when the session or daemon restarts. The same optional `retryStatus` object appears on `GET /session/:id/status`, active workspace session rows, and the live-state snapshot; `POST /session/:id/retry-now` skips the active wait. |
| `session_died`            | Agent child crashed unexpectedly. **Terminal: SSE stream closes after this frame; the session is gone from `byId`.** Subscribers should reconnect via `POST /session` to spawn a fresh one.                                                                                                                                                                                                                                                                                                                                                                                 |
| `slow_client_warning`     | Subscriber-local: live frame backlog or live serialized-byte backlog ≥ 75% full. **Non-terminal** — the stream continues; the warning is a heads-up before eviction. Carries `{queueSize, maxQueued, lastEventId, queuedBytes?, maxQueuedBytes?, threshold?}` where `threshold` is `frames`, `bytes`, or `frames_and_bytes`. Fires ONCE per overflow episode; re-arms after both measurements drain below 37.5%. No `id` (synthetic). Pre-flight `caps.features.slow_client_warning`.                                                                                       |
| `client_evicted`          | Subscriber-local: queue overflow. `reason` is `queue_overflow` for the live frame cap and `queue_bytes_overflow` for the live serialized-byte cap. **Terminal: SSE stream closes after this frame** (no `id` — synthetic). Other subscribers on the same session continue.                                                                                                                                                                                                                                                                                                  |
| `stream_error`            | Daemon-side error during fan-out. **Terminal: SSE stream closes after this frame** (no `id` — synthetic).                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Reconnect semantics:

- Send `Last-Event-ID: <n>` to replay events with `id > n` from the per-session ring (default depth **8000**, tunable via `qwen serve --event-ring-size <n>`). Retention is also byte-capped by `--event-ring-max-bytes` (default **8 MiB**, positive safe integer up to **256 MiB**), including the latest full command snapshot. At least the newest ring event is retained even when one event or snapshot exceeds the cap.
- Unchanged `available_commands_update` snapshots are not republished by the ACP child. Historical copies retain command metadata and skill names without full skill bodies; only the latest complete snapshot is restored at its original matching ID for ACP replay. Browser/SDK egress still omits skill bodies. These latest-state projections do not create ID gaps or replace the existing resync signals.
- **Gap detection:** within the same epoch, if the first retained ring id is greater than `<n> + 1`, the daemon emits an id-less `state_resync_required` frame with `reason: 'ring_evicted'` before replaying the surviving suffix. The other reasons are `epoch_reset`, `seeded_replay_not_in_ring`, and `replay_budget_exceeded`; the budget signal follows the delivered replay prefix. See [resync reasons and ordering](./daemon/09-event-schema.md#resync-reasons-and-ordering) for their triggers, cursor fields, and recovery rules.
- The SDK latches `awaitingResync`; clients should call `POST /session/:id/load` and rebuild from the current bounded replay snapshot window. That snapshot may itself start with `history_truncated` when older in-memory replay entries were dropped; this marker is informational and must not start another resync loop. Its optional pagination anchor is [frozen at replay-window eviction](./daemon/09-event-schema.md#history-truncation-anchor).
- IDs are monotonic within a session's event-bus epoch, starting at 1. A rejected publish must not consume an id; see [event sequence invariants](./daemon/09-event-schema.md#state-and-forward-compatibility).
- Synthetic frames (`client_evicted`, `slow_client_warning`, `stream_error`, `state_resync_required`, `replay_complete`) intentionally omit `id` so they don't burn a sequence slot for other subscribers. `replay_complete` marks the end of replay, including empty or incomplete replay; it does not mean resync has completed.

Backpressure:

- Per-subscriber queue defaults to `maxQueued: 256` live items plus a daemon-owned 2 MiB live serialized-byte cap. Replay frames during reconnect, `slow_client_warning`, and `client_evicted` bypass both caps.
- Override only the frame cap via `?maxQueued=N` (range `[16, 2048]`) on the SSE request. There is deliberately no `?maxQueuedBytes`; clients cannot raise daemon memory budget.
- When a subscriber's live frame backlog or live byte backlog crosses 75% full the bus force-pushes a `slow_client_warning` synthetic frame to that subscriber (once per overflow episode; re-armed after both measurements drain below 37.5%). The stream stays open — the warning is a heads-up so the client can drain faster or detach + reconnect cleanly.
- If the live frame cap overflows, the bus emits `client_evicted` with `reason: "queue_overflow"`. An empty live queue admits one oversized event unchanged. Before rejecting a byte overflow in a nonempty queue, the bus may drop an MCP App's whole `rawOutput.html` to `''` when its `fallbackText` is nonempty. If that copy fits, delivery continues without eviction or a resync signal. Otherwise it emits `reason: "queue_bytes_overflow"`. On either eviction the terminal frame is force-pushed and the subscription closes.
- This optional App degradation affects queued delivery only. Direct delivery and the replay ring retain the original; the compaction replay window applies its own budget. The degraded copy carries the same event id as the original ring entry. Therefore an id-bearing delivered payload need not equal the ring's payload, and resuming after that id will not recover its HTML. Clients requiring the document must explicitly re-page the persisted transcript, which is also subject to page-size limits.

### Multiplexed Session Events (`session_events_multiplex`)

Clients running over HTTP/1.1 (where browsers cap concurrent connections per origin at six) can pre-flight `caps.features.session_events_multiplex` to multiplex multiple concurrent session event streams over a single physical SSE connection instead of opening one `GET /session/:id/events` connection per pane. Clients targeting older daemons without `session_events_multiplex` (or intermediaries returning `404` / preflight rejection on `GET /events/multiplex`) transparently fall back to `GET /session/:id/events`.

- **`GET /events/multiplex`** (ownership: **process-global**): Opens one long-lived `text/event-stream` connection counted as a single `restEvents` slot in shared SSE occupancy (`checkSseAdmission` / `countSseStream`). Returns `X-Qwen-SSE-Stream-Id` and a 256-bit `X-Qwen-Mux-Stream-Token` (both exposed via CORS `Access-Control-Expose-Headers`) and immediately flushes a `mux_ready` frame containing `{ v: 1, type: 'mux_ready', data: { streamId, streamToken } }`. Runs a single 15 s `: heartbeat` interval and applies the daemon's `writer_idle_timeout` reaper with graceful `res.end()` plus a 5 s forced-close backstop.
- **`POST /events/multiplex/:streamId/subscriptions`** (ownership: **process-global** stream lookup + **per-subscription `selected-runtime`** when `workspace` is supplied, or **`live-session-owner`** when omitted): Requires `X-Qwen-Mux-Stream-Token` (verified in constant time; mismatch → `403 invalid_mux_stream_token`; unknown/closed stream → `404 mux_stream_not_found`). Body fields: `subscriptionId` (unique per stream, `^[A-Za-z0-9._:-]{1,128}$`; duplicate → `409 duplicate_subscription_id`), `sessionId`, optional `workspace`, `lastEventId`, `epoch`, `maxQueued`, `snapshot`, `clientId`, `connectReason`, `previousStreamId`. Caps concurrent subscriptions (active + pending) per stream at `64` (`429 mux_subscription_limit_exceeded`). When `workspace` is supplied, a non-string / empty / over-long (`> 4096` chars) selector fails `400 invalid_workspace_selector`, an unknown or unregistered selector fails `400 workspace_mismatch`, inactive runtimes (`transitioning`, `draining`, `blocked`, `removed`) fail `503 workspace_runtime_unavailable`, untrusted secondary workspaces fail `403 untrusted_workspace`, and sessions absent from that runtime fail `404 session_not_found` — never falling back to the primary runtime. A selector matching a managed internal conversation runtime takes a separate exit: inactive returns `503 conversation_runtime_unavailable`, while an active one binds to that internal runtime and opens the subscription under its conversation-activity gate (also `503 conversation_runtime_unavailable` when that gate is not wired). Returns `200 OK` with `{ subscriptionId, sessionId, streamId, eventEpoch? }`; `eventEpoch` is conditional — present for a real session whose epoch is available, absent for virtual-subagent subscriptions and when the epoch lookup fails.
- **`DELETE /events/multiplex/:streamId/subscriptions/:subscriptionId`** (ownership: **process-global**): Requires `X-Qwen-Mux-Stream-Token`; an unknown or already-closed stream fails `404 mux_stream_not_found`. While the stream is open it idempotently detaches an active subscription or cancels an in-flight `POST` attach (which completes with `404 mux_subscription_cancelled` without registering an orphan subscriber), returning `200 OK` `{ removed, subscriptionId }`.

Multiplexed data frames wrap each redacted, `_meta.serverTimestamp`-stamped session event in `{"v":1,"type":"mux_event","subscriptionId":"<subId>","sessionId":"<sid>","event":{...}}`. Individual subscription termination emits `{"v":1,"type":"mux_subscription_closed","subscriptionId":"<subId>","sessionId":"<sid>","reason":"source_complete|event_bus_evicted|session_terminal|iterator_error","error?":"..."}` without disrupting healthy sibling subscriptions on the same stream. CORS allows `Cache-Control` and `X-Qwen-Mux-Stream-Token` in `Access-Control-Allow-Headers` and exposes `X-Qwen-Mux-Stream-Token` in `Access-Control-Expose-Headers`.

### `POST /session/:id/permission/:requestId`

Cast the same vote documented below, but route it through the runtime that owns
the named live session. New multi-workspace integrations should use this form
instead of the legacy process-global route. Pre-flight
`caps.features.session_permission_vote`.

The request body, mediation policies, outcomes, and success response are
identical to `POST /permission/:requestId`. The optional
`X-Qwen-Client-Id` header participates in designated and consensus policy.
Failures use stable `code` values where noted; malformed input and a lost
pending-request race can omit `code`:

- `400` — a malformed vote body (no `code`) or an invalid client identity
  (`invalid_client_id`), or `invalid_option_id` when the selected option was
  not offered. Re-read the offered options instead of retrying the same vote.
- `403` — `permission_forbidden` when the active policy rejects the voter, or
  `untrusted_workspace` when a non-primary owning workspace is not trusted.
  An untrusted primary owner is exempt from this trust check and the vote may
  be accepted.
- `404` — `session_not_found` when no live owner exists, or no `code` when the
  request is not pending.
- `500` — `cancel_sentinel_collision` when the agent's `allowedOptionIds`
  contains the reserved `__cancelled__` sentinel, or `ambiguous_session_owner`
  when more than one workspace claims the session.
- `501` — `permission_policy_not_implemented` for a policy this build does not
  implement.
- `503` — `workspace_runtime_unavailable` when the owning runtime is
  unavailable, or `daemon_draining` when the daemon is no longer accepting
  work.

It never retries against the primary bridge. The TypeScript SDK method is
`respondToSessionPermission()`.

### `POST /permission/:requestId`

Cast a vote on a pending `permission_request`. The active **mediation policy** decides who wins:

| Policy                      | Behavior                                                                                                                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `first-responder` (default) | Any validated voter wins; later voters get `404`. Pre-F3 baseline.                                                                                                                                    |
| `designated`                | Only the prompt originator (`originatorClientId`) decides; non-originators get `403 permission_forbidden / designated_mismatch`. Falls back to first-responder for anonymous prompts.                 |
| `consensus`                 | N-of-M voters must agree (default `N = floor(M/2) + 1`, override via `policy.consensusQuorum`). First option to reach `N` wins. Non-resolving votes get `200` + `permission_partial_vote` SSE frames. |
| `local-only`                | Only loopback voters decide; remote callers get `403 permission_forbidden / remote_not_allowed`.                                                                                                      |

The active policy is configured in `settings.json` under `policy.permissionStrategy` and surfaced on `/capabilities` at `body.policy.permission`. Pre-flight `caps.features.permission_mediation` (with `modes: [...]`) for the build-supported set.

> **F3 (#4175): multi-client permission coordination.** F3 added the four policies above. Pre-F3 daemons hardcoded first-responder; the wire shape stays bit-for-bit unchanged when the configured policy is `first-responder`. New events (`permission_partial_vote`, `permission_forbidden`) are additive — old SDKs see them as `unrecognized_known_event` and gracefully ignore.

> **Permission timeout (disabled by default).** A `permission_request`
> stays pending until: (a) some client votes here, (b) `POST /session/:id/cancel`
> fires, (c) the HTTP client driving the prompt disconnects
> (mid-prompt cancel resolves outstanding permissions as `cancelled`),
> (d) the session is killed, (e) the daemon shuts down, **or
> (f) its configured timeout fires**. On timeout fire the agent's
> `requestPermission` resolves
> as `{outcome: 'cancelled'}`, the audit ring records a
> `permission.timeout` entry, daemon stderr emits a one-line
> breadcrumb, and the SSE bus fans out the standard
> `permission_resolved` cancelled frame so subscribers clean up. The
> shared timeout is configurable via
> `BridgeOptions.permissionResponseTimeoutMs` or
> `qwen serve --permission-response-timeout-ms`. Its default is `0`, so both
> ordinary permissions and `ask_user_question` wait indefinitely for a human
> decision. Voter cancellation, session cancellation, disconnect cleanup, and
> daemon shutdown still resolve pending interactions as cancelled.

Request:

```json
{
  "outcome": {
    "outcome": "selected",
    "optionId": "proceed_once"
  }
}
```

Outcomes:

- `{ "outcome": "selected", "optionId": "<one-of-the-options>" }` — accept / reject / proceed-once / etc, per the agent's offered choices
- `{ "outcome": "cancelled" }` — drop the request (matches what `cancelSession` / `shutdown` do internally)

Response:

- `200 {}` — your vote was accepted (resolved OR recorded under consensus quorum)
- `400` — a malformed vote body (no `code`), `invalid_client_id`, or
  `invalid_option_id` when the selected option was not offered; re-read the
  offered options instead of retrying the same vote
- `403 { "code": "permission_forbidden", "reason": "designated_mismatch" | "remote_not_allowed", "requestId", "sessionId" }` — F3: the active policy rejected your vote
- `404 { "error": "..." }` — the requestId is unknown (already resolved, never existed, or session torn down)
- `500 { "code": "cancel_sentinel_collision", ... }` — F3: the agent's `allowedOptionIds` contains the reserved sentinel `'__cancelled__'`; agent / daemon contract violation
- `501 { "code": "permission_policy_not_implemented", "policy": "<name>" }` — F3 forward-compat: a policy literal landed in the schema but its mediator branch isn't built yet (currently unreachable; reserved for future policies)

After a successful vote, every connected client sees `permission_resolved` with the same `requestId` and the chosen `outcome`. Under `consensus`, intermediate votes additionally fan out `permission_partial_vote` until quorum.

### Auth device-flow routes (issue #4175 PR 21)

The daemon brokers an OAuth 2.0 Device Authorization Grant (RFC 8628) so a remote SDK client can trigger a login whose tokens land on the **daemon** filesystem — not on the client. The daemon polls the IdP itself; the client's only job is to display the verification URL + user code and (optionally) subscribe to SSE for completion events.

Capability tag: `auth_device_flow` (always advertised). Supported providers in
v1: `qwen-oauth`.

> [!note]
>
> For new integrations, use [**Qwen Account with Subscription**](https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=cli). `GET /auth/subscription?paywallScene=cli` returns the purchase link as `plansUrl`. Start browser sign-in separately with `POST /auth/subscription/flows?paywallScene=cli` and poll `GET /auth/subscription/flows/:id` for `authorizationUrl`.
>
> Qwen OAuth free tier was discontinued on 2026-04-15. `qwen-oauth` is the legacy v1 provider identifier for the routes below.

**Runtime locality.** The daemon never spawns a browser — even if it can. The client decides whether to call `open(verificationUri)` locally; on a headless pod (the canonical Mode B deployment) the user opens the URL on whatever device they have a browser on. See `docs/users/qwen-serve-sessions.md` for the recommended UX.

**No token leakage in events.** `auth_device_flow_started` carries `{deviceFlowId, providerId, expiresAt}` only. The user code and verification URL come back point-to-point in the POST 201 body and via `GET /workspace/auth/device-flow/:id`; they are never broadcast on SSE.

**Per-provider singleton.** A second `POST` for the same provider while a flow is pending is an idempotent take-over — it returns the existing entry with `attached: true` rather than starting a fresh IdP request.

#### `POST /workspace/auth/device-flow`

Strict mutation gate: token-less trusted-loopback primary requests pass. A token-less primary request that reaches the gate without trusted-loopback authority receives `401 token_required`; missing or invalid configured credentials and unpaired Local Control credentials are rejected earlier with plain `401 Unauthorized`.

Request:

```json
{ "providerId": "qwen-oauth" }
```

Response (`201` fresh start, `200` idempotent take-over):

```json
{
  "deviceFlowId": "fa07c61b-…",
  "providerId": "qwen-oauth",
  "status": "pending",
  "userCode": "USER-1",
  "verificationUri": "https://chat.qwen.ai/api/v1/oauth2/device?entry=qwen_code&paywallScene=cli",
  "verificationUriComplete": "https://chat.qwen.ai/api/v1/oauth2/device?user_code=USER-1&entry=qwen_code&paywallScene=cli",
  "expiresAt": 1700000600000,
  "intervalMs": 5000,
  "attached": false
}
```

Errors:

- `400 unsupported_provider` — unknown `providerId` (response includes `supportedProviders`)
- `409 too_many_active_flows` — workspace cap (4) reached; cancel one with `DELETE`
- `401 token_required` — strict gate denied a token-less primary request without trusted-loopback authority
- `502 upstream_error` — IdP returned an unexpected error

#### `GET /workspace/auth/device-flow/:id`

Read the current state. Pending entries echo `userCode/verificationUri/expiresAt/intervalMs`; terminal entries (5-min grace) drop them and surface `status` + optional `errorKind/hint`.

Returns `404 device_flow_not_found` for unknown ids and post-grace evicted entries.

#### `DELETE /workspace/auth/device-flow/:id`

Idempotent cancel:

- pending entry → `204` + emit `auth_device_flow_cancelled`
- terminal entry → `204` no-op (no event re-emit)
- unknown id → `404`

#### `GET /workspace/auth/status`

Snapshot of pending flows + supported providers:

```json
{
  "v": 1,
  "workspaceCwd": "/work/bound",
  "providers": [],
  "pendingDeviceFlows": [
    {
      "deviceFlowId": "fa07c61b-…",
      "providerId": "qwen-oauth",
      "expiresAt": 1700000600000
    }
  ],
  "supportedDeviceFlowProviders": ["qwen-oauth"]
}
```

#### Device-flow SSE events

Five typed events (workspace-scoped, fanned out to every active session bus):

- `auth_device_flow_started` `{deviceFlowId, providerId, expiresAt}` — POST succeeded; SDK should subscribe (no userCode here, fetch via GET if needed)
- `auth_device_flow_throttled` `{deviceFlowId, intervalMs}` — daemon honored upstream `slow_down`; clients polling GET should bump their interval to match
- `auth_device_flow_authorized` `{deviceFlowId, providerId, expiresAt?, accountAlias?}` — credentials persisted; `accountAlias` is a non-PII label (never email/phone)
- `auth_device_flow_failed` `{deviceFlowId, errorKind, hint?}` — terminal; `errorKind` is one of `expired_token | access_denied | invalid_grant | upstream_error | persist_failed`. `persist_failed` is daemon-internal: the IdP exchange succeeded but the daemon couldn't durably store credentials (EACCES / EROFS / ENOSPC). The user should retry once the underlying disk condition is fixed.
- `auth_device_flow_cancelled` `{deviceFlowId}` — DELETE succeeded against a pending entry

> **Not MCP-compatible.** The MCP authorization spec (2025-06-18) mandates OAuth 2.1 + PKCE auth-code with a redirect callback, which doesn't work for headless-pod daemons. Mode B's device-flow surface is daemon-private — clients targeting MCP-compliant servers should use a different auth path.

### Session attachment chunk upload

Capability: `session_attachment_chunk_upload`. All four routes below are mutations owned by the live session's runtime. They use the existing bearer and optional `X-Qwen-Client-Id` headers. An upload belongs to its creating session store and exact client identity; an omitted identity is distinct from a named client.

Let `U = /session/:id/attachment-uploads`:

| Request                            | Body                                              | Response                                                                        |
| ---------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------- |
| `POST U`                           | JSON `{ name, mimeType, size }`, at most 4 KiB    | 201 `{ uploadId }`                                                              |
| `POST U/:uploadId/chunks?offset=N` | Raw `application/octet-stream`, at most 512 KiB   | 200 `{ offset }`, next byte offset                                              |
| `POST U/:uploadId/complete`        | No body needed; a JSON body is parsed and ignored | 200 existing attachment reference `{ type, attachmentId, mimeType, size }`      |
| `DELETE U/:uploadId`               | Empty                                             | 204 for receiving, failed, or absent uploads; 409 while completing or completed |

The maximum attachment is still 8 MiB. Metadata follows the existing filename/MIME rules; empty image files are invalid. Send sequential 512 KiB chunks, with an exact remainder for the last chunk. Only the immediately preceding chunk may be retried with identical offset, length, and bytes. Gaps, overlaps, changed retries, or premature completion return 409; malformed input returns 400, oversized input 413, and unsupported chunk media type or JSON charset returns 415 `invalid_attachment_upload_content_type`. Unsupported request encodings on create and chunk requests return 415 `invalid_attachment_upload_encoding`. Unknown, expired, or differently owned upload IDs return 404 on the three POST routes; DELETE returns 204 for absent uploads and 409 during or after completion. Create and chunk requests do not accept compressed bodies. The complete route uses the global JSON parser, so a valid compressed JSON body may be ignored, while malformed JSON is rejected before completion.

Completion validates session/client/runtime ownership before and after storage. Concurrent or repeated completion returns the same result without another write. A concurrent session copy temporarily returns `503 attachment_upload_store_busy` with `retryable: true`; the staged bytes remain available for completion with the same upload ID after copying ends. Actual storage failures remain terminal for that upload ID. Receiving uploads expire five minutes after creation. Success/failure receipts expire after five minutes and are capped at 1024 per daemon process. Session close/delete and final client deregistration invalidate unfinished uploads. Only completed attachments can be read, referenced or copied. A DELETE cannot roll back an already finalizing or completed attachment; a completed file can remain after a lost response.

Staging is bounded at 128 MiB and 32 active uploads across all runtimes in a process, with at most eight active uploads per session store. Exhaustion returns `429 attachment_upload_capacity_exceeded`; existing request rate limits also apply. This is a staging-buffer bound, not total process memory. Temporary IDs do not survive a daemon restart.

The TypeScript SDK automatically uses this protocol for attachments larger than 512 KiB when advertised, with two concurrent files per client and sequential chunks. It uses authenticated REST even with ACP transports, caches valid discovery for 60 seconds, and retains the existing raw endpoint for smaller files and older daemons. Append/completion retry at most twice after network errors, request timeouts or 502/503/504; rate-limit retries honor `Retry-After` within a five-minute operation deadline. Ambiguous creation and capacity failures are not retried. Failed uploads get one independent two-second cleanup attempt. `DaemonAttachmentUploadError` preserves the cause and `httpStatus`; its `status` omits upload-internal 404 so consumers do not mistake it for unsupported legacy attachment routing.

See the [complete design](../design/session-attachment-chunk-upload.md) for lifecycle and compatibility details.

### Model preferences for workspace tasks

The `workspace_model_preferences` capability advertises
`GET /workspace/model-preferences` and `PATCH /workspace/model-preferences`.
The singular routes use the primary workspace. The equivalent
`/workspaces/:workspace/model-preferences` routes use the selected trusted
workspace. Both return the model catalog with opaque route keys, thinking
capabilities, context limits, and scoped preference values for the selected
workspace.

PATCH takes a scope of `user` or `workspace` and a `changes` array with one
entry per model key. A change can contain `contextWindow` and a `reasoning`
object with `enabled` and `effort`. Omitted fields keep their values and
`null` removes a field from the requested scope. The daemon validates and
commits the batch before publishing `settings_changed` with the key
`model.preferences`. Workspace tasks use the updated defaults while idle or
before their next turn. A turn in flight retains its settings. Restored tasks
read the saved defaults.

### Model catalog reload

The `workspace_model_reload` capability advertises `POST /workspaces/:workspace/models/reload`. This authenticated, trusted, selected-runtime mutation re-reads user- and workspace-scope settings, refreshes the selected runtime environment overlay, and re-applies the environment in its ACP child before rebuilding model-provider configuration. Environment changes support provider credentials and can include other environment keys; they are not reported in the response or a settings event. The daemon process environment and workflow enablement remain unchanged. It returns `{ "status": "applied" | "deferred" | "failed" }`; `deferred` means no live ACP child applied the catalog. It does not fetch a platform catalog, write settings, switch the active conversation model, or broadcast a settings event. Read an existing session's `/session/:id/context` afterward for its current selectable models; before session creation, read the selected workspace's providers. Unknown, untrusted, draining, or closed runtimes do not fall back to primary.

## Streaming wire format

Events are emitted as standard EventSource frames. The daemon writes one `data:` line per frame (the JSON has no embedded newlines after `JSON.stringify`); the SDK parser at `packages/sdk-typescript/src/daemon/sse.ts` handles both that and the spec-allowed multi-`data:` form on the receive side.

## Error frames during streaming

If the bridge iterator throws while serving an SSE subscriber, the daemon emits a terminal `stream_error` frame (no `id`). The `data:` line is the full envelope (same shape as every other SSE frame in this doc); the actual error message lives under `envelope.data.error`:

```
event: stream_error
data: {"v":1,"type":"stream_error","data":{"error":"<message>"}}
```

The connection then closes.

## Environment variables

| Var                 | Purpose                                                        |
| ------------------- | -------------------------------------------------------------- |
| `QWEN_SERVER_TOKEN` | Bearer token. Stripped of leading/trailing whitespace at boot. |

## Source layout

| Path                                                 | Purpose                                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `packages/serve/src/support/commands/serve.ts`       | yargs command + flag schema                                                                                |
| `packages/serve/src/run-qwen-serve.ts`               | listener lifecycle + signal handling                                                                       |
| `packages/serve/src/server.ts`                       | Express app assembly, middleware ordering, and remaining direct routes                                     |
| `packages/serve/src/routes/*.ts`                     | Focused Express route groups, including session, SSE, workspace auth, workspace status, and file routes    |
| `packages/serve/src/auth.ts`                         | bearer + Host allowlist + CORS deny                                                                        |
| `packages/serve/src/acp-session-bridge.ts`           | Daemon-side bridge compatibility facade for spawn-or-attach, per-session FIFO, and permission registry     |
| `packages/acp-bridge/src/status.ts`                  | read-only daemon status wire types + `ServeErrorKind` + `BridgeTimeoutError` + `mapDomainErrorToErrorKind` |
| `packages/serve/src/env-snapshot.ts`                 | pure helper that builds `/workspace/env` payloads from `process.*` state, including credential redaction   |
| `packages/acp-bridge/src/eventBus.ts`                | bounded async queue + replay ring                                                                          |
| `packages/sdk-typescript/src/daemon/DaemonClient.ts` | TS client                                                                                                  |
| `packages/sdk-typescript/src/daemon/sse.ts`          | EventSource frame parser                                                                                   |
| `integration-tests/cli/qwen-serve-routes.test.ts`    | 18 cases, no LLM                                                                                           |
| `integration-tests/cli/qwen-serve-streaming.test.ts` | 3 cases, real `qwen --acp` child backed by the local fake OpenAI server (POSIX only; skipped on Windows)   |
