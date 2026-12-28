# Managed Agent Batch Tool Call Details Query

[English](2026-12-28-managed-tool-details-batch.md) | [简体中文](2026-12-28-managed-tool-details-batch.zh-CN.md)

Status: Implemented (QwenLM/qwen-code#22774), 2026-12-28.

## Problem and current state

Managed Web Shell tool lifecycle events (`item.tool_call.updated`) deliberately carry only metadata, keeping saved arguments, outputs, and errors in private committed history. Clients currently read them on demand through `POST /api/agent/web-shell/v1/tool-details/get`, which accepts one `sessionId` and one `itemId`.

When a client opens several uncached tool cards together during Session replay (for example, auto-expanded failed/in-progress shell, edit, or ask cards, an expanded multi-card tool group, an expanded document-mode transcript, or a host restoring multiple expanded cards), it issues one HTTP request per card. On the server side, each single-item request:

1. Runs `ManagedToolDetailsService.authorize(...)` twice (before and after reading).
2. Queries `ma_message JOIN ma_turn`, `ma_public_event`, and `ma_session_journal_tx`.
3. Walks `ma_session_journal_tx` backwards (resolving evicted journal packs from OSS when needed), verifies SHA-256 digests, and reads/parses committed `assistant` and `tool_result` message resources from `ma_resource` or OSS.

Issuing $N$ single-item requests for one Session therefore repeats the HTTP round trip, $2N$ authorization checks, and—most expensively—up to $N$ redundant scans and parses of the exact same committed journal history and message resources.

## Goals and scope

### Goals

- Add a bounded batch read endpoint `POST /api/agent/web-shell/v1/tool-details/batch-get` accepting one `sessionId` and a bounded list of `itemIds`, returning per-`itemId` results keyed by `itemId`.
- Reuse `WebShellToolDetails` fields and per-entry limits unchanged (4 KiB input, 8 KiB / 200-line output and separate error preview, truncation/availability flags, `mediaOmitted`, and optional version-1 `shellResult`).
- Execute one single-pass backward journal scan across the requested items, skipping redundant journal transaction reads and committed message parses, while never starting a Harness or rerunning tools.
- Enforce current tenant, actor, Session, and Workspace read permissions before and after reading; hide existence of unknown IDs and IDs belonging to other Sessions behind the same `unavailable` entry status.
- Coalesce, deduplicate, and chunk concurrent detail reads in Web Shell's shared `managedToolDetailsLoader` while keeping collapsed cards lazy-loaded and keeping `POST /api/agent/web-shell/v1/tool-details/get` fully compatible.

### Out of scope

- Putting tool arguments or outputs into public lifecycle events or transcript projections.
- Database schema changes or new SQL indexes (`V1` and shipped migrations stay untouched).
- Eagerly prefetching collapsed tool cards or changing `ToolGroup` auto-expand defaults.
- Cross-Session batching in a single HTTP request (client-side coalescing groups by `targetSessionId` so child-session trajectory items route to their own Session).

## Design

### 1. API contract and limits

Contract version `1.180.0` adds `POST /api/agent/web-shell/v1/tool-details/batch-get` (`operationId: batchGetWebShellToolDetails`, `Cache-Control: private, no-store`, `SurfaceRegistry` capability `TOOL_RESULT_GET`, rule class `READER_ACTOR`).

**Request (`WebShellToolDetailsBatchRequest`, `additionalProperties: false`)**:

```json
{
  "sessionId": "session-example",
  "itemIds": ["item-read", "item-shell", "item-mcp"]
}
```

- `sessionId`: required non-blank string (`minLength: 1`, `maxLength: 128`).
- `itemIds`: required array of `1..20` non-blank strings (`minItems: 1`, `maxItems: 20`, each `minLength: 1`, `maxLength: 128`).
- The raw `itemIds` length is checked against `maxItems = 20` before deduplication (`400 invalid_request` if empty, over 20, or containing blank/oversized entries). Duplicate IDs within the 20-item request are accepted and deduplicated in first-seen order (`LinkedHashSet`).

**Response (`WebShellToolDetailsBatchResponse`, `additionalProperties: false`)**:

```json
{
  "items": {
    "item-read": {
      "status": "available",
      "details": {
        "input": { "file_path": "README.md" },
        "inputStatus": "available",
        "output": "file content",
        "error": null,
        "truncated": false,
        "resultStatus": "available",
        "mediaOmitted": false
      }
    },
    "item-unknown": {
      "status": "unavailable"
    },
    "item-other-session": {
      "status": "unavailable"
    },
    "item-over-budget": {
      "status": "limit_exceeded"
    }
  }
}
```

- `items`: object keyed by each deduplicated requested `itemId` (`maxProperties: 20`), with closed entry schema `WebShellToolDetailsBatchEntry`:
  - `status`: closed enum `"available" | "unavailable" | "limit_exceeded"`.
  - `details`: present (`WebShellToolDetails`) if and only if `status === "available"`, omitted otherwise.
- Successful entries match `POST /api/agent/web-shell/v1/tool-details/get` field-for-field. A recorded tool failure is `status: "available"` with `details.error` (and folded `details.output` / `details.shellResult.outcome`); a recorded empty output is `status: "available"` with `details.output: ""` and `details.resultStatus: "available"`; a missing record, non-`tool_call` item, pruned history, or an ID belonging to another Session all produce `{ "status": "unavailable" }`.
- An unavailable or limit-exceeded entry does not discard other entries in the response.

**Documented numeric limits**:

| Limit                                                | Value                             | Rationale                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Max requested IDs per batch (`MAX_BATCH_ITEMS`)      | `20`                              | Matches multi-card replay bursts, keeps SQL `IN` clauses small, and bounds worst-case response size.                                                                                                                                                                                      |
| Per-entry payload limits                             | Unchanged (`WebShellToolDetails`) | 4 KiB compact JSON input, 8 KiB / 200 lines output, 8 KiB / 200 lines error, optional `shellResult` (8 KiB / 200 lines text + 8 KiB paths); realistic worst case ~36–40 KiB per entry.                                                                                                    |
| Max total response JSON size (`MAX_RESPONSE_BYTES`)  | `1 MiB` (`1,048,576` UTF-8 bytes) | Comfortably accommodates 20 worst-case Shell entries (~800 KiB) while strictly capping wire/memory size even under pathological JSON escaping. Entries serialized in request order that would exceed the budget degrade to `status: "limit_exceeded"` without discarding earlier entries. |
| Bounded history scan transactions (`MAX_SCAN_PAGES`) | `512`                             | Matches single-item transaction scan ceiling for the entire batch.                                                                                                                                                                                                                        |
| Bounded history read bytes (`BATCH_READ_LIMIT`)      | `16 MiB` (`16,777,216` bytes)     | Raw committed `tool_result` messages in `ma_resource` can be hundreds of KiB before 8 KiB preview projection; 16 MiB gives headroom for 20-item batches while still cutting worst-case IO 10× versus 20 single-item 8 MiB scans. Single-row / single-item reads keep their 8 MiB ceiling. |

### 2. Authorization and non-leakage

- `ManagedToolDetailsService.getBatch` calls `authorize(tenant, sessionId)` once before reading and once after reading, preserving trusted-actor, tenant-scope, Session visibility, Workspace read grant, non-`DELETING`, and mid-read revocation checks.
- Unauthorized or missing Sessions fail at the top level with `401` / `403` / `404` and return no item data.
- Metadata lookup is strictly scoped to `(tenant_id, session_id, item_id IN (...), item_type = 'tool_call')`. Any ID not present in this Session (including an ID from another readable Session in the same Workspace) is immediately resolved as `status: "unavailable"` before any journal scan begins, revealing neither data nor existence information (not even via `limit_exceeded`).
- Storage integrity corruption fails closed consistently with single-item reads: corrupt committed resources return `409 Conflict`, and journal-row digest mismatches fail closed with `500 Internal Server Error`.

### 3. Single-pass bounded history scan (`JdbcManagedToolDetailsStore.readBatch`)

1. Deduplicate `itemIds` preserving order (`LinkedHashSet`).
2. Batch-query `ma_message JOIN ma_turn` for all unique `itemIds` in one SQL statement; mark missing/malformed items `unavailable`.
3. Batch-query `ma_public_event` (`event_type = 'item.tool_call.updated'`) for the surviving `itemIds` in one SQL statement to compute each item's max sequence, then resolve all distinct nonzero sequences to `journal_revision` in one SQL query on `ma_session_journal_tx` (at most 20 `(first_sequence <= ? AND last_sequence >= ?)` disjuncts). Items whose sequence fails to resolve are marked `unavailable`.
4. Run **one** newest-first scan over `ma_session_journal_tx` (at most 512 transactions and 16 MiB read bytes):
   - Track `activeTargets` (targets with `!called`).
   - On each step, advance the revision cursor to `Math.min(currentBefore, maxBeforeOf(activeTargets))`. Once newer targets finish, the cursor jumps directly to the next older target's `beforeRevision`, skipping irrelevant middle transactions without wasting scan budget.
   - Read, pack-resolve, SHA-256-verify, and split each visited journal transaction at most once.
   - Read and parse each `message.committed` resource (`assistant` or `tool_result`) at most once per transaction, matching it against all `activeTargets` whose `prompt` equals `daemonPromptId` and `revision < target.beforeRevision`. Skip reading `tool_result` resources when no eligible active target still needs a response (`!answered`), and skip reading `assistant` resources when no eligible active target is in range.
   - After finishing all lines of the current transaction, retire every target with `called == true` (a call always commits before its result, so older transactions cannot answer it).
   - If a single journal row exceeds the 8 MiB per-row limit, only targets whose scan window includes that revision become `limit_exceeded` and older targets jump below it; if the batch 16 MiB byte read limit is exhausted, already-retired targets and targets that already became both `called` and `answered` keep their `available` details while incomplete active targets become `limit_exceeded`.
   - Share the exact same `input`, `text`, `error`, `truncated`, `mediaOmitted`, and `shellResult` extraction helpers with single-item `read(...)` so single and batch results cannot drift.
5. Enforce `MAX_RESPONSE_BYTES` deterministically in deduplicated request order when assembling `items`, degrading overflow entries from `available` to `limit_exceeded` while keeping all earlier entries.

### 4. Client-side coalescing, deduplication, and chunking (`packages/web-shell`)

- Regenerate `packages/web-shell/client/components/managed/generated/managed-agent-api.ts` from OpenAPI.
- Add `JavaManagedAgentClient.getToolDetailsBatch(sessionId, itemIds, signal)` calling `POST /tool-details/batch-get`.
- Add optional `getBatch?` and `maxBatchItems?` on `ManagedAgentProvider['toolDetails']` so existing custom hosts and test mocks remain source-compatible. `createJavaManagedAgentProvider` wires `getBatch` and exposes `maxBatchItems: 20`.
- Update `managedToolDetailsLoader` (`managed-tool-details.ts`):
  - Keep `ToolDetailsContext` and `ToolGroup` lazy-loading behavior unchanged (collapsed cards never call the loader).
  - Coalesce concurrent `load(callId, signal)` invocations arriving within the same JS microtask (`queueMicrotask`):
    - Resolve `(targetSessionId, itemId)` using existing `decodeChildScopedItemId` and `stripTurnPrefix` logic.
    - Group pending waiters by `targetSessionId` so parent and child sessions never mix.
    - Deduplicate repeated `itemId`s within the flush and share one request/result across waiters.
    - If a session bucket has only 1 unique `itemId` (e.g., clicking a single card), route to `reader.get(...)` for minimal overhead and full compatibility with single-item expectations.
    - If a session bucket has `>= 2` unique `itemId`s and `reader.getBatch` is available, chunk unique IDs by `maxBatchItems` (default `20`) and issue one `reader.getBatch(...)` call per bounded chunk.
    - Isolate per-waiter `AbortSignal`s: aborting one card rejects only that waiter (and drops it before flush if not yet sent) without cancelling sibling cards; aborting all waiters in a chunk aborts the underlying HTTP request.
    - Map each `available` entry identically to single-item reads; fall back per entry to `reader.get(...)` when an entry reports `limit_exceeded` (giving that card its own single-item read budget without looping back into batch), and reject individual waiters for `unavailable` entries so `ToolDetailsContext` stops loading without caching failures or discarding sibling results.
    - If `reader.getBatch` fails with HTTP `404` and code `not_found` or `http_404` (an older server without `/tool-details/batch-get`, including Spring Boot's default 404 body, while still excluding session-level `session_not_found`), disable batching for that loader instance and fall back cleanly to `reader.get(...)`.

## Files affected

- Design docs: `docs/design/2026-12-28-managed-tool-details-batch.md` and `.zh-CN.md`.
- Server contracts & OpenAPI: `packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json`, `ApiModels.java`, `ManagedToolDetailsStore.java`.
- Server implementation: `ManagedToolDetailsController.java`, `ManagedToolDetailsService.java`, `JdbcManagedToolDetailsStore.java`.
- Server registry, contract, integration tests & docs: `SurfaceRegistry.java`, `verification/src/test/resources/capability-parity/managed-surface.txt`, `SurfaceAdmissionAcceptanceTest.java`, `ManagedAgentApiContractTest.java`, `ManagedArtifactApiIntegrationTest.java` (also run on MySQL 8.4 via `ManagedToolDetailsMySqlIT`), `packages/managed-agent-server/README.md`.
- Web Shell client & tests: `generated/managed-agent-api.ts`, `java-managed-agent-client.ts`, `managed-agent-provider.ts`, `java-managed-agent-provider.ts`, `managed-tool-details.ts`, `managed-tool-details.test.ts`, `ToolDetailsContext.test.tsx`, `java-managed-agent-provider.tool-details-batch.test.ts`, `build-artifact.test.ts`.

## Constraints and risks

- **Zero-daemon boundary and transcript export bundle**: `managed-tool-details.ts` stays free of daemon runtime imports, and `/tool-details/batch-get` stays excluded from `@qwen-code/web-templates` transcript export bundles (checked by `build-artifact.test.ts` and `build:managed-host`).
- **Missing-item scan starvation**: In a batch mixing one item that has a valid `ma_message` row whose history was pruned (with `sourceSequence == 0`) and one older valid item far back in a 1000+ transaction session, scanning backwards from the head could consume the 512-transaction cap before reaching the older item. Hosted tool items record `sourceSequence` so normal calls jump straight to their revision; if budget is exhausted, remaining active items cleanly receive `limit_exceeded` instead of failing the batch.
- **No schema or Harness lifecycle impact**: Uses existing tables and committed history only; never starts a Harness or modifies database migrations.

## Validation plan and acceptance criteria

- **Acceptance criteria**:
  1. Opening several uncached cards together during replay sends one `POST /api/agent/web-shell/v1/tool-details/batch-get` request per bounded batch (`<= 20` unique IDs). Repeated IDs are deduplicated, collapsed cards issue zero requests, and `POST /api/agent/web-shell/v1/tool-details/get` remains fully compatible.
  2. Successful batch entries match single-item reads field-for-field, distinguishing recorded tool failures, recorded empty outputs, and missing records; unavailable or limit-exceeded entries do not discard other results.
  3. Current tenant, trusted actor, Session, and Workspace read permissions are enforced before and after reads; unauthorized Session reads are rejected (`401`/`403`/`404`); an ID from another readable Session in the same Workspace returns `unavailable` with no data or existence leak.
  4. Item count (`20`), total response size (`1 MiB`), and history read (`512` transactions / `16 MiB`) limits are enforced and documented; one backward scan serves all requested items without repeated scans of the same history and without starting a Harness or rerunning tools.
- **Verification checks**:
  - Server verification scenario in `ManagedArtifactApiIntegrationTest` (H2) and `ManagedToolDetailsMySqlIT` (MySQL 8.4): Session with successful `read_file`, failed `run_shell_command` (with `shellResult` and separate `error`), truncated MCP call, requested together with a duplicate ID, an unknown ID, and an ID from a second readable Session; verify exact parity against `/tool-details/get`, single-pass SQL/resource read behavior (no repeated journal scans), pre-read and mid-read access revocation refusal, over-limit `itemIds` (`400`), per-row / cumulative `16 MiB` / `512`-page history limits and `1 MiB` response-size limit partial degradation (`limit_exceeded`), and corrupt committed resource bytes (`409`).
  - Contract and parity gates: `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, `SurfaceAdmissionAcceptanceTest`, `ManagedSurfaceCaptureTest`, `ClassSizeRatchetTest`, Checkstyle, and `packages/serve/src/capability-parity.test.ts`.
  - Web Shell tests: `managed-tool-details.test.ts` (coalescing, deduplication, >20 chunking, multi-session child-ID grouping, partial failures, per-waiter vs full-chunk abort, `limit_exceeded` single-item fallback, `404 not_found` / `http_404` fallback), `ToolDetailsContext.test.tsx` (multi-card replay batching + collapsed card laziness + `limit_exceeded` fallback rendering), `java-managed-agent-provider.tool-details-batch.test.ts`, `build-artifact.test.ts`, `typecheck`, `lint`, `build:managed-host`, and root `npm run build && npm run typecheck`.

## Open questions

- None.
