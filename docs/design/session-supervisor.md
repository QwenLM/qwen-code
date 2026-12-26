# Session Supervisor: Backend, Protocol, and SDK

[English](session-supervisor.md) | [简体中文](session-supervisor.zh-CN.md)

## Problem and scope

Event streams and status filters miss idle sessions that have stopped before delivery or are waiting on a human decision without raising an explicit event. Inbox history belongs to a separate operator conversation and must not be mixed with workspace session triage.

This design covers the daemon backend, HTTP protocol, and TypeScript SDK for explicit, on-demand Session Supervisor triage and confirmed follow-up:

- Bounded read-only task snapshots and excerpts (`packages/cli/src/serve/supervisor/snapshot.ts`, `excerpt.ts`)
- Tool-free semantic triage (`packages/cli/src/serve/supervisor/triage.ts`)
- Runtime and route scoping (`packages/cli/src/serve/supervisor/scope.ts`)
- OpenAI-compatible and Anthropic-protocol model transport (`packages/cli/src/serve/inbox/conversation-model.ts`)
- Selected-runtime HTTP routes, scoped rounds, partial-failure retry, and follow-up admission (`packages/cli/src/serve/routes/session-supervisor.ts`, `packages/cli/src/serve/supervisor/admit-follow-up.ts`, `packages/cli/src/serve/server.ts`)
- TypeScript daemon SDK contracts and client methods (`packages/sdk-typescript/src/daemon/session-supervisor.ts`, `DaemonClient.ts`, `index.ts`)
- Protocol documentation (`docs/developers/qwen-serve-protocol.md`)

Out of scope: background polling, scheduled inference, autonomous dispatch, durable caching, Web Shell UI presentation (covered separately), and real-model accuracy evaluation on live user sessions.

## Task snapshots and read-only excerpts

### Collection and backward scan

- Keep `createSupervisorSnapshotCollector` exported as the paginated catalog collection seam exercised by `snapshot.test.ts`; the V1 request path reads explicitly selected IDs through `readSelectedSnapshot`. Each collector caller authorizes one active trusted runtime and owns its lifetime. Never load or flush sessions, never substitute another runtime, and reject untrusted or closed generations.
- For catalog pagination, reuse the active merged catalog (up to 100 rows per page, prompt and recency writes disabled). Before each page, check up to 50,000 directory entries and refuse overflow or non-regular JSON/JSONL entries because catalog enrichment follows sidecar links. This assumes a trusted runtime directory rather than defending against concurrent filesystem replacement.
- For explicit V1 selection, bypass catalog pagination: validate 1–24 distinct canonical IDs and the trusted generation before reading, verify live ownership and active transcript reference metadata in that runtime, exclude hidden and retired sessions, and read only selected sidecars and bounded dialogue tails. Reject the whole selection on missing or ambiguous ownership.
- Scan JSONL transcripts backward in 64 KiB blocks to the latest ordinary user boundary or clear/rewind (superseding the fixed 64 KiB tail), checking session and workspace/worktree identity, JSONL framing, and UTF-8 before projection. Bound each search to 16 MiB and each record to 4 MiB; never guess across an unreadable record. Validate the entire file for short histories.
- Prefer the catalog goal over the latest ordinary user request. Project up to 10 PRs without URLs or free text. Missing, damaged, or unfinished evidence sets `incomplete`; idle does not imply completion. Human input takes precedence over active prompts, errors, background or scheduled waits, and idle. Tool results, hidden context, and model reasoning are never evidence.

### Redaction, excerpts, and `analysisOnly`

- In `snapshot.ts`, redact visible dialogue before sampling. Redaction is heuristic; all excerpts remain untrusted data.
- Beyond the 1,024-serialized-byte per-field authorization budget, recover read-only analysis without expanding authority: bound JSON UTF-8 (including quotes and escapes) to 2,048 bytes for the objective and 4,096 bytes for the reply. Keep both ends and, where possible, a bounded middle blocker, failure, or approval passage, separating discontinuities explicitly with `[omitted]`.
- Preserve `analysisOnly: true` for long histories and visible projections, and set it whenever evidence exceeds the 1,024-byte authorization limit even if the sampled field fits. Missing, corrupt, or unfinished pairs remain `incomplete`. Neither token issuance nor follow-up admission accepts `analysisOnly` evidence.
- In `scope.ts`, cache at most 100 redacted entries per runtime. Reopen safely, compare file identity, size, and nanosecond change times, and bind `version` to that revision and current state. Scan new records first on append and verify prior evidence before relying on it. Recheck source authorization, live state, and PR signals on every call; negatively cache unchanged failed scans by identity and revision digest, and drop revoked scopes.

## Semantic triage and validation

### Local floors and model invocation

- Create one `createSupervisorTriage()` per daemon. Call it only on explicit request with `trustedWorkspaceId`, `sessions`, `config`, `modelServiceId`, and `signal`.
- Copy `workspaceId`, `sessionId`, and `version` locally and preserve input order. Human input always maps to `decision`; busy, waiting, and error map locally to `running`, `waiting`, and `followup`. Mixed workspace scope blocks inference.
- Analyze idle sessions with a verified goal and reply (including `excerpted: true` read-only excerpts) even without PR signals. Send only selected fields as untrusted JSON through the supervisor completion path in `conversation-model.ts`, without Inbox conversation history and without `tools`.
- In `excerpt.ts` and `triage.ts`, restrict the role-colon injection detector (`^[\t >]*(?:system|assistant|developer)\s*:`) to line starts (allowing leading tabs, spaces, or markdown `>` quotes) and evaluate `suspect` on raw multiline fields (`goal`, `lastReply`, `prSignals`) alongside raw redacted text in `snapshot.ts`. This avoids false positives on inline technical mentions (such as `` `system:` ``, `filesystem:`, or JSON snippets) while blocking multiline role spoofing in linear time.
- Request optional `followUpIntent` (`clarify_blocker` | `check_delivery`) only for `followup` items.

### Batching, per-batch timeouts, and concurrency

- Set `batchSize = 6` so a full 24-session route request splits evenly into 4 sub-batches (`6/6/6/6`), executing in 2 waves at concurrency `active < 2` (`batchSize * 4 === 24`).
- Give each sub-batch its own `AbortController` timer defaulting to `25_000` ms (injectable via `createSupervisorTriage({ batchTimeoutMs })` for tests) combined with the outer request `signal` via `AbortSignal.any([signal, batchTimeout.signal])`. Clear each timer and detach its abort listener on settlement.
- A single sub-batch timeout marks only that sub-batch as `timeout`, never aborts a healthy parallel sibling sub-batch, and never sets the global rate-limit flag.
- Outer `signal` abort (client disconnect) cancels in-flight sub-batches immediately and prevents queued sub-batches from starting. Losing workspace trust or closing the runtime generation also prevents queued sub-batches from starting: recheck both before each sub-batch. Keep `active` incremented until settlement so stalled transports cannot exceed concurrency 2.
- Stop scheduling remaining sub-batches after HTTP 429 (`rateLimited`), retaining already completed results. Never retry automatically or switch routes.

### Per-item validation, diagnostics, and caching

- Top-level JSON parse failure (`malformed_json`) or a non-array / oversized array (> `batchSize * 4` = 24, `invalid_schema`) invalidates the whole sub-batch.
- For a valid top-level array, validate each session independently:
  - Duplicate string `sessionId` occurrences are rejected as `duplicate_id` without discarding valid siblings.
  - Missing `sessionId` is rejected as `missing_item`.
  - Strict schema violations (invalid category, missing/blank/oversized `reason`, extra keys such as `action`, `prompt`, or `excerpted`) are rejected as `invalid_schema`.
  - Mismatched `workspaceId` or `version` is rejected as `mismatched_reference`.
  - `followUpIntent` outside `followup` or outside the allowed enum is rejected as `invalid_intent`.
  - `reason` must be a contiguous verbatim substring of `lastReply` (split on `[omitted]`, never spanning an omission) or `prSignals`; otherwise it is rejected as `ungrounded_reason`.
- Expose an optional sanitized callback `onInvalid?: (event: { workspaceId: string; sessionId: string; reason: SupervisorInvalidReason }) => void` restricted to the 7-value enum (`malformed_json`, `invalid_schema`, `duplicate_id`, `missing_item`, `mismatched_reference`, `invalid_intent`, `ungrounded_reason`). Never emit raw model text or provider error details to HTTP responses, SDK types, or logs. In the daemon, scope construction wires `onInvalid` to `daemonLog` with only those sanitized enum fields; route catch blocks log only the error name before 502/503 replies.
- Allow `completed` on `excerpted: true` evidence only when the excerpt states explicit delivery with no outstanding work. Attach optional `diagnostic` only to `unknown`: `insufficient` and `uncertain` are final; `rateLimited`, `timeout`, `unavailable`, and `invalid` are retryable.
- Cache up to 256 final verdicts in memory (including validated `uncertain` and validated `followUpIntent`) keyed by workspace, session, version, evidence (including `excerpted`), and resolved model route including credential fingerprint. Never cache transport or validation failures, and never persist prompts or credentials.

## Model routing and Anthropic protocol support

- `scope.ts` binds a selection to one trusted ordinary runtime and one explicit Inbox model route using the trusted workspace provider settings and selected runtime environment (matching the scoped model picker rather than substituting an operator route by name). Reject SSH, standalone, and managed scratch runtimes. Hash the resolved route including credentials as an internal revision.
- In `packages/cli/src/serve/inbox/conversation-model.ts`, `inboxRoutes` discovers the registered OpenAI, Anthropic, and Gemini routes via `buildAcpModelOptions`, preserving identical `modelId` and `registryRouteKey` mapping with `workspace-providers-status.ts`.
- Both protocols enforce the same URL and credential guards: reject `visionOnly`, missing explicit `registryBaseUrl` or `envKey`, credentials/query/hash in URL, redirects (`redirect: 'error'`), and any non-HTTPS URL except loopback `127.0.0.1` / `[::1]`.
- Use the shared `buildEndpoint` normalization: Anthropic appends `/messages` when the path already ends with `/v1`, otherwise appends `/v1/messages`.
- Align Anthropic request headers with `packages/core/src/core/anthropicContentGenerator/`:
  - Always send `Content-Type: application/json` and `anthropic-version: 2023-06-01`.
  - Native Anthropic hosts (`api.anthropic.com` or `*.anthropic.com`): send `x-api-key: <apiKey>` and a truthful `QwenCode` `User-Agent`, omitting `Authorization` and `x-app`.
  - Non-native proxies (e.g. IdeaLab, loopback): send `Authorization: Bearer <apiKey>`, `x-app: cli`, and `claude-cli/<version> (external, cli)` `User-Agent`, omitting `x-api-key`.
- Lift `system` messages to the top-level `system` string for Anthropic (and `systemInstruction` for Gemini), send only `user`/`assistant` turns in `messages`/`contents`, set `max_tokens: 8192` (or `maxOutputTokens: 8192` for Gemini) across routes (preventing output truncation on reasoning models with thinking enabled), and never include `tools`.
- Response validation enforces the 256 KiB streaming cap and requires `role: 'assistant'` and `stop_reason: 'end_turn'` (`max_tokens` truncation remains `invalid`). Permit `type: 'thinking'` and `type: 'redacted_thinking'` blocks alongside `type: 'text'` blocks: ignore thinking payloads completely, concatenate only `type: 'text'` blocks, and require at least one `type: 'text'` block yielding non-empty text ≤ 32 KiB. Any other block type (`tool_use`, `server_tool_use`, `mcp_tool_use`, or unknown) invalidates the entire reply even when mixed with `thinking` and `text`. Supervisor Gemini replies also reject explicit non-`STOP` `finishReason` values (omitted or `STOP` accepted), while Inbox completion keeps its existing behavior.
- Classify transport and HTTP failures without exposing response text.

## HTTP routes, scoped rounds, and follow-up admission

- `packages/cli/src/serve/server.ts` registers two selected-runtime routes from `packages/cli/src/serve/routes/session-supervisor.ts`, both requiring strict mutation authorization (`strictGate`) and primary daemon credentials on the primary listener (or open primary mode), returning `Cache-Control: no-store`, and never falling back to the primary runtime. See also [qwen-serve-protocol.md](../developers/qwen-serve-protocol.md).
- `POST /workspaces/:workspaceId/session-supervisor/triage`:
  - Accepts only `{ modelServiceId, registryRouteKey, sessionIds, roundId? }` with 1–24 distinct `sessionIds`. Never accepts client evidence. Rejects changed endpoints before inference.
  - Enforces a route-level total timeout of `75_000` ms (covering two concurrent 25 s waves plus pre/post scope checks, below the SDK's `120_000` ms timeout), bounds concurrent work, and cancels on disconnect.
  - Recomputes snapshots and rechecks authorization, runtime, model revision, and evidence before delivery. Derives optional `excerpted: true` from the rechecked snapshot, never from model output. Rejects stale or mismatched batches (409) rather than mixing versions.
  - Scoped rounds: at most one round per runtime with a fixed 15-minute expiry (no renewal), bound to model, route, and revision. Omitting `roundId` preserves the legacy single-request contract; passing `roundId: 'new'` starts a multi-batch round and returns an opaque server UUID; subsequent batches echo that UUID and never silently downgrade. Track up to 100 distinct IDs (including consumed credentials). Failed batches do not commit; only retryable IDs (`rateLimited`, `timeout`, `unavailable`, `invalid`) may reopen after authorization and version checks. Issued or consumed IDs never reopen, and a new round invalidates previous candidates.
- Follow-up issuance and `POST /workspaces/:workspaceId/session-supervisor/follow-up` (`admit-follow-up.ts`):
  - Only complete, non-`analysisOnly`, idle `followup` items with a unique live owner and confirmed no active watch receive `canFollowUp: true` and an opaque single-use `version` bound to this analysis. Evidence digests and model revisions stay server-side.
  - Accepts `{ sessionId, version, prompt, confirmed: true }` (1–4,000 trimmed UTF-16 units). Consumes the single-use candidate before asynchronous checks, checks round expiry, rejects unreadable or corrupt prompt ledgers before admission, re-reads the selected model and session, and rechecks ownership, watch state, idle status, and archive state under the archive guard.
  - Uses the evidence digest (not the single-use `version`) for ordinary prompt deduplication. Never restores a session.
  - `{ status: 'sent' }` means ordinary prompt admission under the target session's existing permissions, never completion or read-only execution. Stale, duplicate, or ineligible attempts return HTTP 409 (`stale`); unavailable admission returns 503.

## TypeScript SDK contract

- `packages/sdk-typescript/src/daemon/session-supervisor.ts` exports `SESSION_SUPERVISOR_LIMIT` (24), `SESSION_SUPERVISOR_CATEGORIES`, `SessionSupervisorRequest`, `SessionSupervisorFollowUpRequest`, `SessionSupervisorItem`, `validateSupervisorResult`, and the request helpers `triageSessions` and `followUpSession`.
- `packages/sdk-typescript/src/daemon/DaemonClient.ts` keeps thin delegation methods (`triageSessions` and `followUpSession`) forwarding to `session-supervisor.ts`, keeping `DaemonClient.ts` growth strictly within the production file-size ratchet while preserving the exact public method signatures and behavior.
- Client-side validation rejects invalid workspace IDs (`.`, `..`, blank), missing route keys, empty/duplicate/over-limit `sessionIds`, incomplete `items` (not exactly one per requested session, regardless of `roundId`), invalid `roundId` replies, malformed items, `diagnostic` on non-`unknown` items, `excerpted: true` combined with `canFollowUp: true`, `canFollowUp` or `followUpIntent` on non-`followup` items, and unconfirmed or invalid-length follow-up prompts. HTTP 409 on follow-up maps to `'stale'`.

## Validation and acceptance criteria

- Unit tests (`packages/cli` and `packages/sdk-typescript`):
  - `snapshot.test.ts`: isolated JSONL files and list-only bridge verifying backward 64 KiB scanning, 16 MiB / 4 MiB bounds, Chinese and escaped byte boundaries, redaction, `analysisOnly`, quiet sessions, same-size edits, state transitions, and workspace isolation.
  - `triage.test.ts`: fake-timer per-batch timeout (`25_000` ms), `6/6/6/6` sub-batching (`batchSize * 4 = 24`), sibling batch isolation, client abort, single-item invalidation preserving valid cached siblings, duplicate-ID rejection, 5–10 PR signals accepted and >10 skipped, all 7 `SupervisorInvalidReason` values, line-start role-colon injection detection, `excerpted: true` `completed` gating, `followUpIntent`, 429 halt, cache isolation, and zero tools.
  - `scope.test.ts`: trusted runtime scoping, OpenAI and Anthropic route resolution, credential rotation, SSH/standalone/scratch rejection, failed-scan negative caching, and exported tail/overlap bounds.
  - `conversation.test.ts`: Anthropic native vs proxy headers, `max_tokens: 8192`, `thinking`/`redacted_thinking` filtering with text-only concatenation, rejection of `thinking`-only / mixed `tool_use` / `server_tool_use` / `mcp_tool_use` / `max_tokens` / oversize / redirects, and Gemini `finishReason` guarding in supervisor completion.
  - `session-supervisor.test.ts` and `admit-follow-up.test.ts`: real HTTP listener tests covering strict auth, 75 s route timeout, rounds (15-minute expiry, 100-ID cap, retryable reopening, replacement), `analysisOnly` issuance/admission refusal, stale 409, replay rejection, and archive guard checks.
  - `DaemonClient.session-supervisor.test.ts`: scope/confirmation guards, `roundId` continuation, complete-response enforcement without `roundId`, `excerpted` + `completed` acceptance, `excerpted` + `canFollowUp` rejection, diagnostics, `followUpIntent`, and 409 → `'stale'`.
- End-to-end verification: isolated packaged `dist/cli.js` daemon with local loopback OpenAI + Anthropic stubs and synthetic sessions (no real user sessions or external live models).
- Open limits: live external model accuracy and latency on real user sessions remain outside this offline verification scope.
