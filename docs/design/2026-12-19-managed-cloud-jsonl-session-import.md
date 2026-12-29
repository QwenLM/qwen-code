# Cloud Managed Agent Native JSONL Session Import (Up to 1 GiB)

[English](2026-12-19-managed-cloud-jsonl-session-import.md) | [简体中文](2026-12-19-managed-cloud-jsonl-session-import.zh-CN.md)

## Status

Proposed (Design & Feasibility Specification — 2026-12-19; tracking issue: [#21529](https://github.com/QwenLM/qwen-code/issues/21529)). No production code, schema migrations, or API routes are changed by this document.

## 1. Problem Statement & Motivation

In legacy `qwen serve` (Local Daemon), every session is persisted directly as a native `ChatRecord` JSONL file under `~/.qwen/projects/<sanitized-cwd>/chats/<sessionId>.jsonl`. Any valid native JSONL file copied into that directory—from CLI, TUI, headless `qwen -p`, or another machine—is immediately discoverable, readable, and resumable via `POST /session/:id/load` or `POST /session/:id/resume`.

In cloud multi-tenant `managed-agent-server`, local JSONL is deliberately not an authoritative store ([Managed Session Durable Authority Store](2026-09-21-managed-session-durable-store.md)). Session state is split across two durable layers backed by MySQL and Aliyun OSS:

1. **Private Session Authority Journal** (`ma_session_head`, `ma_session_journal_tx`, `ma_resource`, `ma_resource_ref`): owned semantically by the TypeScript Hosted Harness (`LocalManagedSessionAuthority` / `ManagedSessionRecordSink`), storing SHA-256 hash-chained journal transactions and immutable record resources used to reconstruct LLM model context on cold load and every subsequent Turn.
2. **Public Session & Transcript Layer** (`ma_session`, `ma_turn`, `ma_event_stream`, `ma_public_event`, `ma_message`): owned by the Java control plane, serving Public API, WebShell transcript pagination, session export, and tool-detail inspection.

Today, `managed-agent-server` has **no native JSONL session import API**:

- `LocalManagedSessionAuthority.open()` (`packages/core/src/managed-runtime/managed-session-authority.ts`) explicitly refuses legacy JSONL logs without a Managed header (`history import is not supported yet`).
- Public API (`PublicAgentController`), WebShell API (`WebShellAgentController`), and `SurfaceRegistry` expose no import endpoints.
- The only existing bridge (`POST /managed/local/fork-to-managed`, [On-Demand Local-to-Managed Session Context Fork](2026-12-15-managed-session-fork-from-local.md)) is local-daemon-only, lossy (16–32 KiB text summary injected into a new session's first prompt), and unusable for standalone cloud deployments or full structured transcript restoration.

Furthermore, a naive full-copy import of a large real-world native JSONL file (up to **1 GiB**) would catastrophically fail on the current runtime due to five verified code-level bottlenecks:

1. **Per-Turn V8 OOM & cache thrash**: `turn.ts` calls `sink.projectTurnRecords()` on every Turn, and `scanManagedModelEvents()` (`packages/core/src/managed-runtime/managed-session-message-projection.ts`) reads and `JSON.parse`s every `message.committed` body from sequence 1—even messages superseded by a later `context.compacted`. With `ManagedMessageBodyCache` capped at 256 MiB process-wide, a 1 GiB session evicts/bypasses cache on every Turn and parses 1 GiB of JSON into ~3–5 GiB of V8 heap.
2. **MySQL storage amplification & bypassed OSS**: `publishManagedMessageBody()` (`packages/core/src/managed-runtime/managed-message-chunks.ts`) pre-chunks any `ChatRecord` > 64 KiB into 60 KiB `managed-message-part` blobs before calling `resources.publish()`, causing every chunk to fall under the 64 KiB inline threshold and land in `MYSQL_INLINE` instead of `OSS_OBJECT`. `ProjectedMessageParts` (`packages/managed-agent-server/persistence/.../ProjectedMessageParts.java`) also forces >64 KiB `ma_message` bodies into `MYSQL_INLINE`. A 1 GiB import would inflate MySQL by 2–4 GiB and fail on single records > ~17–18 MiB (whose chunk manifest exceeds 64 KiB).
3. **Cold-load timeouts & resident heap bloat**: `LocalManagedSessionAuthority` retains all non-delta semantic events permanently in heap ([Managed Session Authority Resident Memory Optimization](2026-12-02-managed-session-authority-memory.md)), `replayJournal()` re-validates every transaction sequentially on cold open, and native snapshot validation enforces a 128 MiB / 4,096-transaction ceiling (`http-managed-session-store.ts`).
4. **Public materializer starvation & 8 MiB page limit**: Pushing tens of thousands of `ma_public_event` rows into the single-threaded `MessageMaterializer` (200 events/pass) starves sibling tenants. Any single `ma_message` exceeding `MESSAGE_PAGE_BYTES` (8 MiB, `AgentMessageProjection.java`) causes `413 message_page_too_large` in WebShell. `JdbcManagedToolDetailsStore` scans backwards at most 512 transactions / 8 MiB of `ma_session_journal_tx`, breaking tool inspection on early turns.
5. **Cloud ingress limits**: Synchronous HTTP upload of 1 GiB through gateways/SLB and Spring Boot/Tomcat causes timeouts and JVM memory spikes.

This document specifies a cloud-native, structured JSONL Session Import architecture (Plan B) that restores **full multi-turn WebShell history + O(1) tool-call inspection + lossless active model context for continuation**, while scaling cleanly from small sessions up to **1 GiB** JSONL files.

## 2. Goals & Non-Goals

### Goals

1. **Native Qwen `ChatRecord` JSONL import on cloud `managed-agent-server`**:
   - Accept native Qwen persisted JSONL transcripts (`ChatRecord` lines from `~/.qwen/projects/<hash>/chats/<sessionId>.jsonl`) and materialize them into a **brand-new Managed Session** bound to an authorized tenant, actor, Workspace (or unbound agent where allowed), and pinned `AgentDefinition`.
2. **Full UI fidelity + seamless model continuation**:
   - Restore the complete active conversation chain in WebShell (`ma_turn`, `ma_message` with user messages, assistant `output_text` & `reasoning`, and `tool_call` cards) with reverse keyset pagination.
   - Support O(1) tool-call input/output inspection (`tool-details/get`) across both cold (historical) and hot (active-context) turns.
   - Populate a valid, hash-chained private Managed Session Journal so the very next user Turn cold-loads via existing `QwenHostedHarnessConnector.loadSession` and continues with intact model context—including preserved `chat_compression` snapshots and normalized `settledPrompts` (`turn.settled` + `daemonPromptId`).
3. **1 GiB scale without OOM, MySQL bloat, or cross-tenant starvation**:
   - Direct-to-OSS staging upload (single presigned `PUT` ≤ 64 MiB; resumable OSS Multipart Upload up to 1 GiB), zero 1 GiB payload buffering in Java or API gateways.
   - **Hot/Cold separation**: full active chain in the paginated public layer (`ma_turn` + `ma_message` + OSS-offloaded large bodies), bounded hot context window (from the last `chat_compression` onward, capped at `hotJournalMaxBytes`) in the private Harness journal.
   - Bounded streaming memory in the import worker (≤ 64 MiB RSS delta per import job), direct batch write of `ma_turn`/`ma_message` bypassing `MessageMaterializer`, and automatic OSS GC on completion, failure, or TTL expiration.
4. **Preserve all Managed Agent architectural invariants**:
   - TypeScript (`packages/core` / Hosted Harness) remains the sole semantic parser of `ChatRecord` and sole writer of private journal records; Java never synthesizes private `ChatRecord` payloads.
   - Pull-only Harness scheduling via `HarnessWorkPoll` (zero push-launch), SQL-durable `ma_operation` fencing (`claim_generation` + `claim_until`), strict `Idempotency-Key` receipts, tenant/actor/Workspace isolation, and zero arbitrary host-path reads.
   - Zero Runtime container provisioning during import.

### Non-Goals

- **Non-native formats**: `/export jsonl` flattened format (`ExportMessage`), Claude Code JSONL, Codex JSONL, or arbitrary third-party chat formats are out of scope for v1.
- **Appending into an existing Managed Session** or **caller-chosen Session IDs**: every import creates a fresh server-allocated Managed Session ID.
- **Secret redaction or binary/media transcoding policies**: deferred per current scope (binary `inlineData` over per-record display limits follows generic size capping/offload rather than custom redaction rules).
- **Local-host coupled sidecar migration**: `file_history_snapshot` backups (rewind pre-images), subagent `agent-*.jsonl` files, host `attachments/` directories, and `.ledger.jsonl` files are not migrated as executable state.
- **Full pre-compaction private journal retention for 1 GiB files**: by default, turns strictly superseded by a valid `chat_compression` snapshot live in the public transcript layer + O(1) imported tool details, not in `ma_session_journal_tx` (see Section 5.4 for the hot/cold boundary and optional full-retention prerequisites).

## 3. Verified Current Baseline

| Component                                                                                                                 | Current State                                                                                                                                                                                                                                                                                        | Design Implication                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ToolPublicationObjectStore` & `AliyunToolPublicationObjectStore` (`packages/managed-agent-server/contracts`, `adapters`) | Private, non-versioned OSS bucket; supports `putIfAbsent`, `presign(key, GET\|PUT, exp)`, `open`, `openRange`, `deleteIfPresent`                                                                                                                                                                     | Extend with default-throwing multipart methods (`initiateMultipartUpload`, `presignPart`, `completeMultipartUpload`, `abortMultipartUpload`, `objectSize`) implemented only in `adapters` (`ModuleArchitectureTest` compliant)                   |
| `ma_operation` & `ma_request_receipt` (`V1__managed_schema.sql`..`V7__add_phase_timings.sql`, `ManagedSchemaContract`)    | Durable fenced async operations with `claim_owner`, `claim_generation`, `claim_until`, `attempt_count`, `deadline`, `request_json`, `result_json`; closed CHECK constraints `ck_ma_operation_kind` & `ck_ma_request_namespace`                                                                       | Reuse `ma_operation` directly for `SESSION_IMPORT` without inventing a second orchestration table; add additive Flyway migration `V8__session_import.sql` updating CHECK constraints and `ManagedSchemaContract`                                 |
| `HarnessWorkPoll` & `hosted-harness-work-poll.ts`                                                                         | Pull-only scheduling (`POST /internal/managed-harness-work/v1/poll`, `:reply`), supports session-free `WorkRequest` (`sessionId = null`) with `REPLY_TIMEOUT_MS = 10s`                                                                                                                               | Enqueue short `POST /internal/hosted-session-imports/start` pull request returning `202 Accepted` immediately; report dedicated `importSlots` on poll so 1 GiB imports never block `turnSlots` or `coldOpenLimit`                                |
| `ManagedSessionRecordSink` & `LocalManagedSessionAuthority` (`packages/core/src/managed-runtime/`)                        | Maps `ChatRecord` (`user`, `assistant`, `tool_result`, `custom_title`, `turn_result`, `chat_compression`, etc.) into private journal events; requires `record.sessionId === sessionKey.sessionId` and `activation` subject for `context.compacted` (`fromSequence >= 1, toSequence >= fromSequence`) | Install temporary `activation` (`epoch = 1`, `sequence = 1`) during import so `context.compacted` (`fromSequence = 1, toSequence = 1`), `message.committed`, and `turn.settled` pass every existing authority validator with zero protocol hacks |
| `hosted-harness-session/turn.ts` (`#L812-L836`)                                                                           | On Workspace-bound sessions (`session.toolProfile` set), filters out all non-system records unless `settledPrompts.has(entry.daemonPromptId)`                                                                                                                                                        | Import MUST synthesize deterministic `turnId`/`promptId` (`daemonPromptId`) per turn and commit `turn.settled` for every imported hot turn                                                                                                       |
| `managed-message-chunks.ts` & `http-managed-session-store.ts` (`#L1076-L1095`)                                            | Pre-chunks >64 KiB `ChatRecord` into 60 KiB inline parts, bypassing `OSS_OBJECT` externalization                                                                                                                                                                                                     | Add cloud OSS-direct mode in `publishManagedMessageBody` when `resources` advertises OSS externalization: publish >64 KiB `managed-message` directly as one `OSS_OBJECT`                                                                         |
| `ProjectedMessageParts.java`, `AgentMessageProjection.java` (`#L756-L786`), & `ChildMessageBodyText.java`                 | Stores >64 KiB `ma_message` parts in `ma_resource` with hardcoded `MYSQL_INLINE`; both `AgentMessageProjection.readParts` and `ChildMessageBodyText.read` read only `inline_bytes`                                                                                                                   | Extend `ProjectedMessageParts` to write `managed-message-parts` in `OSS_OBJECT` when object storage is enabled, and share one `OSS_OBJECT`-capable reader across `AgentMessageProjection.readParts` and `ChildMessageBodyText.read`              |
| `JdbcManagedToolDetailsStore.java`                                                                                        | Joins `ma_message` + `ma_turn`, then scans backwards ≤ 512 tx / 8 MiB of `ma_session_journal_tx`                                                                                                                                                                                                     | Add O(1) lookup path when `ma_message.attributes_json` carries `importedToolDetailsRef`, reading bounded `WebShellToolDetails` from `ma_resource` (`OSS_OBJECT` or `MYSQL_INLINE`)                                                               |
| `SessionResourceCollectionCollector` & `ManagedProjectionResourceCollector`                                               | Currently collect `MYSQL_INLINE` resources and deliverable OSS objects; do not collect generic `OSS_OBJECT` session/projection resources                                                                                                                                                             | Extend GC collectors to delete unreferenced `OSS_OBJECT` rows for retired sessions, failed imports, and expired staging uploads                                                                                                                  |

## 4. Architecture Overview & End-to-End Flow

```mermaid
flowchart TD
  Client["Client / WebShell / SDK"]
  JavaAPI["Java Control Plane API (Public & WebShell)"]
  DB[("MySQL (ma_operation, ma_session, ma_turn, ma_message, ma_session_journal_tx, ma_resource)")]
  OSS[("Aliyun OSS (Private Bucket)")]
  Coord["SessionImportCoordinator (Java)"]
  Poll["HarnessWorkPoll (Pull-Only)"]
  Worker["Hosted Harness Import Worker (TS / Core)"]

  Client -->|"1. Initiate import (Idempotency-Key)"| JavaAPI
  JavaAPI -->|"Create ma_operation (AWAITING_UPLOAD) + OSS staging key"| DB
  JavaAPI -->|"Initiate multipart / presign PUT"| OSS
  JavaAPI -->|"Return importId + presigned upload plan"| Client

  Client -->|"2. Direct PUT / Multipart Parts (up to 1 GiB)"| OSS

  Client -->|"3. Complete upload & start import"| JavaAPI
  JavaAPI -->|"Complete multipart + HEAD size verify"| OSS
  JavaAPI -->|"Create ma_session (IMPORTING) + ma_operation (QUEUED)"| DB
  JavaAPI -->|"202 Accepted (importId, sessionId)"| Client

  Coord -->|"4. Claim ma_operation lease"| DB
  Coord -->|"Enqueue SESSION_IMPORT_START work"| Poll
  Poll -->|"Pull work (importSlots)"| Worker
  Worker -->|"202 Accepted (async job started)"| Poll

  Worker -->|"5a. Pass 1 & 2 streaming read (presigned GET / range proxy)"| OSS
  Worker -->|"5b. Public batches (ma_turn, ma_message, OSS tool details)"| JavaAPI
  JavaAPI -->|"Atomic idempotent batch commit + checkpoint"| DB
  JavaAPI -->|"Offload >64 KiB parts & tool details"| OSS

  Worker -->|"5c. Hot context -> private journal (HttpManagedSessionStore)"| JavaAPI
  JavaAPI -->|"Commit genesis, compaction anchor, hot turns, seal"| DB
  JavaAPI -->|"Offload >64 KiB hot records"| OSS

  Worker -->|"6. import:complete (ImportReport)"| JavaAPI
  JavaAPI -->|"Atomic: ma_session IMPORTING -> ACTIVE, ma_operation SUCCEEDED"| DB
  JavaAPI -->|"Async delete staging JSONL object"| OSS
```

### Ownership Boundaries

| Layer                                        | Owns                                                                                                                                                                                                                                                                                                                           | Must Not Own                                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| **Client / WebShell / SDK**                  | Selecting local `.jsonl` file, direct OSS single/multipart PUT, polling `importId` status, rendering diagnostics                                                                                                                                                                                                               | Sending 1 GiB bytes through Java API or constructing private Managed records                                     |
| **Java Control Plane**                       | Tenant/actor/Workspace admission, `Idempotency-Key` receipts, OSS staging lifecycle & presigning, `ma_operation` claim fencing & retry recovery, atomic public batch commits (`ma_turn`/`ma_message`/`ma_resource`), atomic session activation (`IMPORTING -> ACTIVE`), OSS staging & retired-session GC                       | Parsing `ChatRecord` semantics, reconstructing `parentUuid` graphs, or synthesizing private journal transactions |
| **Hosted Harness Import Worker (TS / Core)** | Streaming JSONL framing (`parseLineTolerant`), `validateTranscriptRecord`, active-chain resolution, Turn grouping & `daemonPromptId` normalization, Hot/Cold split, building normalized public batches & bounded `WebShellToolDetails`, writing private journal via `LocalManagedSessionAuthority` + `HttpManagedSessionStore` | Holding DB or long-lived OSS credentials, reading arbitrary host paths, or provisioning Runtime containers       |
| **Aliyun OSS (Private)**                     | Immutable 1 GiB staging JSONL (short-lived), oversized `managed-message` hot bodies, oversized `managed-message-parts` public bodies, `managed-imported-tool-details` bundles                                                                                                                                                  | Ordering authority, writer fencing, or idempotency state                                                         |

## 5. Detailed Subsystem Design

### 5.1 Two-Phase Upload & Async Operation State Machine

To support both small files (a few KiB) and 1 GiB transcripts without taxing Java heap or cloud load balancers, import uses a **three-step public lifecycle** backed by one durable `ma_operation` row (`operation_kind = 'SESSION_IMPORT'`, `scope_kind = 'TENANT'`):

```mermaid
stateDiagram-v2
  [*] --> AWAITING_UPLOAD: POST /session-imports (initiate)
  AWAITING_UPLOAD --> EXPIRED: Upload TTL elapsed (1h)
  AWAITING_UPLOAD --> CANCELLED: POST .../cancel
  AWAITING_UPLOAD --> QUEUED: POST .../start (complete multipart + size check)
  QUEUED --> INDEXING: Harness worker claims & starts
  INDEXING --> INGESTING_PUBLIC: Active chain & hot/cold plan ready
  INGESTING_PUBLIC --> INGESTING_JOURNAL: All public batches committed
  INGESTING_JOURNAL --> FINALIZING: Hot journal committed & sealed
  FINALIZING --> SUCCEEDED: ma_session IMPORTING -> ACTIVE
  INDEXING --> FAILED: Invalid JSONL / non-retryable refusal
  INGESTING_PUBLIC --> FAILED: Budget exceeded / retry exhaustion
  INGESTING_JOURNAL --> FAILED: Journal commit refusal / retry exhaustion
  FINALIZING --> FAILED: Integrity verification mismatch
  QUEUED --> CANCELLED: POST .../cancel
  INDEXING --> CANCELLED: POST .../cancel
  INGESTING_PUBLIC --> CANCELLED: POST .../cancel
  INGESTING_JOURNAL --> CANCELLED: POST .../cancel
  SUCCEEDED --> [*]
  FAILED --> [*]
  CANCELLED --> [*]
  EXPIRED --> [*]
```

#### Why `ma_session` is created at `start` (not `initiate`) in `status = 'IMPORTING'`

1. **Before `start` (`AWAITING_UPLOAD`)**: No `ma_session` row exists. Abandoned browser uploads only clean up the OSS multipart upload / staging object when the 1-hour upload TTL expires.
2. **At `start` (`QUEUED`)**: Java atomically creates `ma_session` with `status = 'IMPORTING'`, `session_kind = 'PUBLIC'`, pinned Workspace/AgentDefinition/model/approval metadata, and `ma_event_stream` (`last_sequence = 0, covered_sequence = 0, replay_floor_sequence = 0`).
   - All existing session queries and mutations (`listSessions`, `getSession`, `submitTurn`, `rename`, `archive`, `close`, `delete`, `transcript`, `events/stream`, `acp`) MUST exclude or reject `status = 'IMPORTING'` (`AgentSessionQueries.listSessions`, which today filters `status <> 'DELETED'`, must filter `status NOT IN ('DELETED', 'IMPORTING')`; direct reads/mutations on ordinary public/WebShell session routes return `404 session_not_found` so half-imported sessions never leak or accept Turns before finalization).
   - Because `(tenant_id, session_id)` already exists during `INGESTING_PUBLIC` and `INGESTING_JOURNAL`, all `ma_turn`, `ma_message`, `ma_session_head`, `ma_session_journal_tx`, `ma_resource`, and `ma_resource_ref` rows carry the real target `session_id`.
   - If the import fails or is cancelled, Java marks `ma_session` as `status = 'DELETED', deleted_at = now, retired_at = now`, deletes the staging OSS blob, and enqueues the existing `SESSION_RESOURCE_GC` operation to reclaim every partial SQL row and OSS object cleanly.

### 5.2 Public & WebShell HTTP API Contract

All routes require standard tenant/actor authentication (`SignatureAuthFilter` / `TrustedActorHeaderFilter`) and follow `managed-agent-public-api.openapi.json` and `SurfaceRegistry` conventions. New `SurfaceRegistry.Capability` values: `SESSION_IMPORT_CREATE`, `SESSION_IMPORT_GET`, `SESSION_IMPORT_CANCEL`.

#### Public API (`/v1/agents/session-imports`)

| Method & Path                                            | Capability              | Purpose                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/agents/session-imports`                        | `SESSION_IMPORT_CREATE` | Initiate an import (`Idempotency-Key` required). Validates Workspace (`canCreateSession`), AgentDefinition, model/approval pins, and `expectedBytes` (`1 <= expectedBytes <= maxImportBytes`, default 1 GiB). Mints `importId`, `sessionId`, staging OSS key, and returns upload plan (`single_put` for ≤ 64 MiB or `multipart` with `partSizeBytes = 16 MiB` and initial presigned part URLs). |
| `POST /v1/agents/session-imports/{importId}/upload-urls` | `SESSION_IMPORT_CREATE` | Mint fresh short-lived (15 min) presigned `PUT` URLs for specified `partNumbers` (1..64) during resumable multipart uploads (or refresh an expired `single_put` URL while `AWAITING_UPLOAD`).                                                                                                                                                                                                   |
| `POST /v1/agents/session-imports/{importId}/start`       | `SESSION_IMPORT_CREATE` | Finalize OSS upload (`parts: [{ partNumber, etag }]` for multipart, optional `sha256`), verify actual object size via OSS `HEAD`, create `ma_session (IMPORTING)`, and enqueue async import (`202 Accepted`). Idempotent on repeated calls with matching digest.                                                                                                                                |
| `GET /v1/agents/session-imports/{importId}`              | `SESSION_IMPORT_GET`    | Query import status, `phase`, progress counters (`processedBytes`, `totalBytes`, `importedTurns`, `totalTurns`), target `sessionId` (once `SUCCEEDED`), `ImportReport` (`diagnostics`), and `failureCode`. Scoped strictly to `(tenantId, actorId)`.                                                                                                                                            |
| `POST /v1/agents/session-imports/{importId}/cancel`      | `SESSION_IMPORT_CANCEL` | Idempotently cancel an in-flight or awaiting-upload import, aborting OSS multipart upload / deleting staging blob and retiring any `IMPORTING` session.                                                                                                                                                                                                                                         |

#### WebShell Mirror Routes (`/api/agent/web-shell/v1/session-imports/*`)

Mirroring WebShell's POST-only RPC convention:

- `POST /api/agent/web-shell/v1/session-imports/create`
- `POST /api/agent/web-shell/v1/session-imports/upload-urls`
- `POST /api/agent/web-shell/v1/session-imports/start`
- `POST /api/agent/web-shell/v1/session-imports/get`
- `POST /api/agent/web-shell/v1/session-imports/cancel`

#### Request & Response Shapes (Key Fields)

`POST /v1/agents/session-imports` request:

```json
{
  "agentId": "qwen-code",
  "agentRevision": "1",
  "title": "Optional override title",
  "workspace": { "workspaceId": "ws_123", "cwdRelative": "." },
  "modelId": "optional-catalog-model-id",
  "approvalMode": "default",
  "sourceFormat": "qwen-chat-record-jsonl/1",
  "expectedBytes": 104857600,
  "expectedSha256": "optional-64-hex",
  "hotContextMode": "auto_compaction_cutoff"
}
```

- `sourceFormat`: closed enum, currently only `"qwen-chat-record-jsonl/1"`.
- `hotContextMode`: `"auto_compaction_cutoff"` (default; starts private journal at the last valid `chat_compression` or bounded trailing hot window).
- `initiate` response:

```json
{
  "importId": "imp_019...",
  "state": "pending",
  "phase": "awaiting_upload",
  "expiresAt": 1797691200000,
  "upload": {
    "mode": "multipart",
    "partSizeBytes": 16777216,
    "partCount": 7,
    "urls": [
      {
        "partNumber": 1,
        "url": "https://...",
        "method": "PUT",
        "headers": { "Content-Type": "application/octet-stream" },
        "expiresAt": 1797688500000
      }
    ]
  }
}
```

- `GET /v1/agents/session-imports/{importId}` response when `SUCCEEDED`:

```json
{
  "importId": "imp_019...",
  "state": "succeeded",
  "phase": "completed",
  "sessionId": "550e8400-e29b-41d4-a716-446655440000",
  "progress": {
    "processedBytes": 1073741824,
    "totalBytes": 1073741824,
    "importedTurns": 3842,
    "totalTurns": 3842
  },
  "report": {
    "sourceSessionId": "orig-uuid-from-jsonl",
    "activeRecords": 18420,
    "droppedBranchRecords": 612,
    "skippedMalformedLines": 1,
    "skippedOversizedLines": 0,
    "skippedUnsupportedRecords": 438,
    "hotTurns": 46,
    "coldTurns": 3796,
    "hotBoundaryKind": "source_chat_compression",
    "truncatedDisplayItems": 14,
    "closedDanglingToolCalls": 0,
    "diagnostics": [
      {
        "code": "unsupported_subtype_skipped",
        "subtype": "file_history_snapshot",
        "count": 412
      },
      { "code": "cold_turns_excluded_from_private_journal", "count": 3796 }
    ]
  }
}
```

### 5.3 Internal Control-Plane ↔ Hosted Harness Pull Protocol

To preserve pull-only Harness scheduling (`HarnessWorkPoll`) and keep long 1 GiB jobs from blocking normal `REPLY_TIMEOUT_MS = 10s` requests or interactive Turn capacity:

1. **Dedicated Harness poll capacity (`importSlots`)**:
   - Extend `HarnessWorkPoll` poll request with optional `freeImportSlots: number` (default `2` per Harness instance, isolated from `freeTurnSlots` and `coldOpenLimit`).
   - `SessionImportCoordinator` claims due `SESSION_IMPORT` operations (`phase IN ('QUEUED', 'INDEXING', 'INGESTING_PUBLIC', 'INGESTING_JOURNAL', 'FINALIZING')`) with database-time leases (`claim_until = now + 60s`, renewed every 15s) and enqueues a session-free `WorkRequest`:
     - `method = "POST"`, `path = "/internal/hosted-session-imports/start"`
     - Payload: `{ importId, tenantId, workspaceId, sessionId, claimGeneration, source: { url?, internalSourcePath, byteLength, expectedSha256? }, sessionConfig: { agentDefinition, toolProfile, approvalMode, modelConfigDigest, cwd, ... }, store: ManagedSessionStoreConnection, checkpoint: { phase, nextPublicBatchIndex, lastPublicSequence, nextHotRecordIndex, journalRevision }, limits: { maxLineBytes, maxRecords, hotJournalMaxBytes, hotJournalMaxTurns } }`.
2. **Immediate `202 Accepted` + Worker-Driven Internal Callbacks**:
   - The Harness route validates the request, registers the job in its bounded import executor (`importSlots`), and returns `202 Accepted` within milliseconds.
   - All subsequent progress runs over authenticated internal HTTP routes under `/internal/managed-session-store/v1/session-imports/{importId}/*` (authorized by the operation's scoped HMAC/bearer import token + `claimGeneration` check; never public):
     - `GET  .../source` (optional fallback streaming range reader with `Range: bytes=start-end` when direct presigned OSS GET is unavailable; calls `ToolPublicationObjectStore.openRange` with claim guard!)
     - `POST .../heartbeat` (renews `ma_operation.claim_until`, reports `phase` & `processedBytes`, returns `{ cancelled: boolean }` so cancelled jobs stop promptly)
     - `POST .../public-batches` (idempotently commits one ordered batch of `ma_turn` + `ma_message` + `managed-imported-tool-details` + advances `ma_operation` checkpoint in one MySQL transaction)
     - Existing `/internal/managed-session-store/v1/sessions/{sessionId}/writers:acquire`, `/resources:allocate`, `/resources/{id}:upload`, `/resources/{id}:finalize`, `/transactions:commit`, `/writers:seal` (writes the bounded hot private journal!)
     - `POST ...:complete` (verifies sealed private journal head + public counts, flips `ma_session` `IMPORTING -> ACTIVE`, marks `ma_operation` `SUCCEEDED`, triggers staging OSS delete)
     - `POST ...:fail` (records terminal refusal `failure_code` + `diagnostics`, retires `IMPORTING` session + triggers GC)
3. **Crash Recovery & Fencing**:
   - Every internal callback checks `claim_owner` + `claim_generation` + `claim_until > SQL_NOW`. A zombie Harness Pod whose lease expired is fenced with `409 import_claim_superseded` and aborts locally.
   - When a replacement Harness worker claims the operation (`claim_generation + 1`), it receives the latest durable `checkpoint` (`nextPublicBatchIndex`, `lastPublicSequence`, `journalRevision`) and resumes idempotently without duplicating turns, messages, or journal revisions.

### 5.4 Streaming JSONL Normalization & Hot/Cold Split Algorithm (Core / TS)

All JSONL parsing and normalization lives in a dedicated, pure-streaming module under `packages/core/src/managed-runtime/managed-session-jsonl-import.ts`, reusing existing `parseLineTolerant` (`utils/jsonl-utils.ts`) and `validateTranscriptRecord` (`utils/transcript-records.ts`).

#### Pass 1: Bounded Streaming Index & Active-Chain Resolution

1. **Streaming line reader**: Reads the OSS source in `256 KiB` chunks using `StringDecoder('utf8')`.
   - Tracks exact byte offsets (`byteOffset`, `byteLength`) of every physical line.
   - **Per-line hard cap**: `MAX_IMPORT_LINE_BYTES = 16 MiB` (configurable). Any line exceeding this cap is streamed past without allocating a JS string, incrementing `skippedOversizedLines` and recording a diagnostic.
   - **Record count hard cap**: `MAX_IMPORT_RECORDS = 500_000`. Exceeding it fails closed with `400 import_record_limit_exceeded`.
   - **SHA-256 verification**: Feeds every raw chunk into an incremental SHA-256 digest during Pass 1; if `expectedSha256` was supplied and mismatches at EOF, fails closed with `400 source_digest_mismatch` before any DB mutation!
2. **Compact index (bounded memory)**:
   - For each valid parsed record (`validateTranscriptRecord`), records ONLY minimal graph metadata: `(lineIndex, byteOffset, byteLength, uuid, parentUuid, type, subtype, timestampMs, hasCompressedHistory, daemonPromptId)`.
   - Up to `100,000` records, the index stays in compact parallel typed/string arrays (~12 MiB). Above `100,000` records, index entries spill to a bounded worker-local scratch file (deleted in `finally`), guaranteeing **≤ 64 MiB RSS delta** even for adversarial 1 GiB files with 500,000 lines.
   - Captures latest `custom_title` (if present in active chain) and `sourceSessionId` (first valid `record.sessionId`).
3. **Active main-chain extraction**:
   - Walks backwards via `parentUuid` from the last valid non-orphaned conversation record (handling cycles via a visited set and `session_clear` resets if present) to produce the ordered active chain `A[0..N-1]`.
   - Records off the active chain (rewound branches, duplicate retries) are counted in `droppedBranchRecords` and excluded.
   - If `A` contains zero `user` or `assistant` records, fail closed with `400 empty_import_transcript`.

#### Record Classification & Sanitization Matrix

| Source `ChatRecord` `type` / `subtype`                                                                                                                                                                                                                                                      | Public Layer (`ma_turn` / `ma_message`)                                                                                         | Private Hot Journal                                                                                                                                           | Handling Rule                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user` (plain or `mid_turn_user_message`)                                                                                                                                                                                                                                                   | Mapped to `ma_turn` (plain `user` opens a new turn) + `ma_message` (`role='user'`, `input_text`)                                | `message.committed` (`sessionId` rewritten, `daemonPromptId` assigned)                                                                                        | Preserved; large text > 2 MiB truncated in display preview with full raw body in OSS; binary `inlineData` stripped from `ma_message` with attachment badge note                           |
| `assistant` (plain)                                                                                                                                                                                                                                                                         | Mapped to `ma_message` (`role='assistant'`, `output_text` + `reasoning` parts) + `tool_call` items for any `functionCall` parts | `message.committed`                                                                                                                                           | Preserved; `thought: true` parts project to `reasoning`, text parts to `output_text`                                                                                                      |
| `tool_result` (plain or `code_mode_tool_result`)                                                                                                                                                                                                                                            | Updates matching `tool_call` item status (`completed`/`failed`) + populates O(1) `WebShellToolDetails`                          | `message.committed`                                                                                                                                           | Paired by `functionResponse.id === functionCall.id`; unmatched trailing `functionCall` at EOF closed with synthetic cancelled/interrupted `tool_result` so LLM API protocol remains valid |
| `system` / `chat_compression` (with valid `compressedHistory`)                                                                                                                                                                                                                              | Optional lightweight UI compression divider / skipped from bubbles (matching existing Managed behavior)                         | `context.compacted` (defines the **Hot Context Cutoff**!)                                                                                                     | Last valid `chat_compression` anchors the start of the hot private journal                                                                                                                |
| `system` / `custom_title`                                                                                                                                                                                                                                                                   | Updates final `ma_session.title` (unless caller passed explicit `title`)                                                        | `domain.committed` (`session_metadata`)                                                                                                                       | Latest active title wins                                                                                                                                                                  |
| `system` / `turn_result`                                                                                                                                                                                                                                                                    | Updates `ma_turn.status` (`COMPLETED` / `CANCELLED` / `FAILED`)                                                                 | `turn.settled`                                                                                                                                                | If missing for a turn, importer synthesizes a settled `turn_result` (`state: 'completed'`) so `turn.ts` `settledPrompts` includes the turn                                                |
| `system` / `microcompaction`, `slash_command`, `at_command`, `input_rejected`, `turn_attempt` (excluding `memory_catalog_snapshot` / `permission_context_snapshot`)                                                                                                                         | Skipped from public `ma_message` bubbles                                                                                        | Preserved in hot window if `ManagedSessionRecordSink.canCarry()` accepts it; explicitly skip source `memory_catalog_snapshot` / `permission_context_snapshot` | Prevents stale host environment/permission/memory snapshots from leaking into cloud Managed workspace context                                                                             |
| `system` / `file_history_snapshot`, `ui_telemetry`, `attribution_snapshot`, `session_source`, `goal_state`, `branch_checkpoint`, `rewind`, `session_sources_snapshot`, `generated_ui_state`, `agent_mention`, `agent_message`, `notification`, `cron`, `realtime_message`, unknown subtypes | Skipped & counted in `report.diagnostics`                                                                                       | Skipped & counted in `report.diagnostics`                                                                                                                     | Never fails whole import; never imports host-coupled rewind/subagent state                                                                                                                |

#### Deterministic Turn Grouping & `settledPrompts` Alignment

Every active chain `A` is partitioned into deterministic turns `T[0..M-1]`:

- Each plain `user` record opens a new turn `T[i]` with:
  - `turnId = "turn_imp_" + String(i + 1).padStart(6, '0')`
  - `promptId = "imp_" + sha256(targetSessionId).slice(0, 24) + "_" + String(i + 1).padStart(6, '0')` (always 35 chars ≤ `ma_turn.prompt_id VARCHAR(64)`, deterministic across crash-resume retries, and globally unique across sessions/re-imports so `uk_ma_turn_prompt_id` is never violated; raw source `daemonPromptId` is never reused as `ma_turn.prompt_id`)
- All subsequent `assistant`, `tool_result`, `mid_turn_user_message`, and trailing `turn_result` records until the next plain `user` record belong to `T[i]`, and every record in `T[i]` gets `record.daemonPromptId = T[i].promptId` and `record.sessionId = targetSessionId`.
- Leading `assistant`/`tool_result` records before the first `user` record (if any in a corrupted/truncated source) are grouped under a synthetic opening turn or skipped with a diagnostic.
- **Dangling tool-call closure**: If the final turn ends with an `assistant` `functionCall` part without a matching `functionResponse` in a following `tool_result` record, the importer appends a synthetic `tool_result` record (`{ error: "Tool call did not complete before session import." }`) in the hot journal and marks the public `tool_call` item `cancelled`, guaranteeing valid Gemini/OpenAI/Anthropic message alternation on the next turn.
- Every hot turn `T[i]` concludes with a committed `turn.settled` event (`payload.turnId = T[i].promptId`, `outcome = 'completed' | 'cancelled' | 'failed'`), satisfying `hosted-harness-session/turn.ts#L826-L836`.

#### Hot / Cold Split Policy (Key to 1 GiB Performance)

Let `H_max_bytes = 16 MiB` (configurable via `qwen.managed-agent.session-import.hot-journal-max-bytes`, hard ceiling `32 MiB`) and `H_max_turns = 200` (configurable).

1. **Case 1 — Small/normal session (no `chat_compression` and total active hot-eligible records ≤ `H_max_bytes` and ≤ `H_max_turns`)**:
   - `hotBoundaryKind = "full_history"`.
   - `hotStartTurnIndex = 0`: **100% of turns** are written to BOTH the public layer and the private journal. Zero loss.
2. **Case 2 — Source contains one or more valid `chat_compression` records**:
   - Let `C` be the **last** valid `chat_compression` record in active chain `A` (with non-empty `compressedHistory`).
   - All turns strictly before `C` are **Cold Turns** (`ma_turn` + `ma_message` + O(1) tool details only; omitted from `ma_session_journal_tx`).
   - If `C` plus the trailing turns after `C` fit within `H_max_bytes` and `H_max_turns`:
     - `hotBoundaryKind = "source_chat_compression"`.
     - Private journal starts with `context.compacted` carrying `C` (`fromSequence = 1, toSequence = 1, replacedMessageIds = []` right after temporary `activation.changed` at sequence 1), followed by every hot turn after `C`!
     - Because `buildSessionHistoryFromConversation()` starts model history from the last `chat_compression.compressedHistory` plus subsequent records, the restored model context is **100% identical** to what the local daemon would have sent to the LLM!
3. **Case 3 — No `chat_compression` (or tail after `C` still exceeds `H_max_bytes` / `H_max_turns`)**:
   - `hotBoundaryKind = "bounded_tail_window"`.
   - Starting from the most recent turn `T[M-1]` backwards, select the longest suffix of **whole turns** `T[k..M-1]` fitting within `H_max_bytes` and `H_max_turns` (if a single trailing `tool_result` body alone exceeds `4 MiB`, truncate its raw tool output text in the hot journal copy with a `[truncated on import; full output in public transcript]` marker while keeping valid JSON structure).
   - Commit a synthetic `context.compacted` record at the start of the private journal whose `compressedHistory` contains a concise system/user notice naming the omitted cold turn range (`T[0..k-1]`, count `k`), followed by the verbatim hot turns `T[k..M-1]`.
   - Surface `hotBoundaryKind = "bounded_tail_window"` and `coldTurns = k` prominently in `ImportReport.diagnostics`.

### 5.5 Public Layer Direct Batch Ingestion & O(1) Tool Details

#### Bypassing `MessageMaterializer` During Import

Writing 100,000+ `ma_public_event` rows for a 1 GiB import would both double MySQL writes and starve the single-threaded `MessageMaterializer` (200 events/pass). Instead, `SessionImportPublicBatchWriter` commits each batch `k` atomically:

1. Locks `ma_operation` (`FOR UPDATE`), verifies `claim_owner`, `claim_generation`, `claim_until > SQL_NOW`, `state = 'RUNNING'`, and checks `nextBatchIndex == batchIndex` (replaying idempotently if `< nextBatchIndex`, rejecting with `409` if `>`).
2. Allocates monotonic public `sequence` numbers starting from `checkpoint.lastPublicSequence + 1` (advancing `ma_event_stream.last_sequence`, `covered_sequence`, and `replay_floor_sequence` together—keeping both generated flags `is_projection_pending = 0` and `is_replay_floor_pending = 0`, so `MessageMaterializer` and replay-floor workers have zero work to do and SSE reconnects below the imported range cleanly fall back to `transcript/query`).
3. Bulk-inserts `ma_turn` rows (`status = 'COMPLETED'`, `input_json` bounded to ≤ 64 KiB, `payload_digest`, `gmt_create`, `completed_at`).
4. For each `ma_message` item in the batch:
   - Bounds single-item display text so serialized `parts_json` never exceeds `MAX_IMPORTED_MESSAGE_BYTES = 2 MiB` (safely below `AgentMessageProjection.MESSAGE_PAGE_BYTES = 8 MiB`, eliminating `413 message_page_too_large`).
   - If `parts_json` bytes `<= 64 KiB`: stores inline in `ma_message.parts_json`.
   - If `parts_json` bytes `> 64 KiB` (up to `2 MiB`): writes `ma_resource` with `kind = 'managed-message-parts'`, **`storage_kind = 'OSS_OBJECT'`** (via `ToolPublicationObjectStore.putIfAbsent` before the SQL tx, referencing it via `ma_resource_ref(owner_kind = 'MESSAGE')` and `ma_message.body_resource_ref`).
5. For tool calls in the batch:
   - Packs all bounded `WebShellToolDetails` entries for the batch (input ≤ 4 KiB, output/error bounded via `ManagedToolResultProjector.boundPreview`, plus optional `shellResult`) into one immutable JSON bundle (`kind = 'managed-imported-tool-details'`, schema version 1, `{ "entries": { "<itemId>": { input, inputStatus, output, error, truncated, resultStatus, media, shellResult } } }`).
   - Writes the bundle to `OSS_OBJECT` (if `> 64 KiB`, else `MYSQL_INLINE`) as one `ma_resource` referenced by `ma_resource_ref(owner_kind = 'MESSAGE')`.
   - Records `"importedToolDetailsRef": { "resourceId": "<rid>", "entryKey": "<itemId>" }` inside each `tool_call` item's `ma_message.attributes_json`.
6. Updates `ma_operation.result_json` checkpoint (`nextBatchIndex`, `lastPublicSequence`, `importedTurns`, `importedMessages`) in the same transaction.

#### O(1) Tool Details Read Path (`JdbcManagedToolDetailsStore`)

In `JdbcManagedToolDetailsStore.read(tenant, workspace, session, itemId)`:

1. Read `ma_message.attributes_json` as today.
2. **New fast path**: If `attributes` contains `importedToolDetailsRef` (`resourceId`, `entryKey`):
   - Validate `resourceId` belongs to `(tenant, session)` with `kind = 'managed-imported-tool-details'`, `state = 'REFERENCED'`, `deletion_operation_ref IS NULL` (works for both `MYSQL_INLINE` and `OSS_OBJECT` via `ToolPublicationObjectStore.open`, with SHA-256 + byte-length verification).
   - Extract `entries[entryKey]` and return `WebShellToolDetails` in **O(1)** without scanning `ma_session_journal_tx`!
3. Otherwise, fall through to the existing journal-scan path unchanged for live-created turns.

### 5.6 Cloud Runtime Storage & Projection Improvements (Shared Infrastructure)

Three targeted, backwards-compatible upgrades make both imported sessions and future long-lived cloud sessions immune to large-payload degradation:

1. **Direct `OSS_OBJECT` for >64 KiB `managed-message` in `publishManagedMessageBody`** (`packages/core/src/managed-runtime/managed-message-chunks.ts` + `http-managed-session-store.ts`):
   - Extend `ManagedSessionResourceStore` with optional `readonly supportsExternalObjects?: boolean` (set `true` on `HttpManagedSessionResourceStore` when server `restore`/capabilities advertise `sessionResources.enabled = true`).
   - When `supportsExternalObjects === true` and `body.byteLength > MANAGED_MESSAGE_INLINE_BYTES (64 KiB)`: publish directly as a single `MANAGED_MESSAGE_KIND ('managed-message')` resource—which `HttpManagedSessionResourceStore.publish()` already routes to `resources:allocate` → `:upload` → `:finalize` (`OSS_OBJECT`)—instead of pre-chunking into 60 KiB `MYSQL_INLINE` `managed-message-part` rows!
   - Keep `managed-message-chunks` fallback when OSS is disabled (local H2 / MySQL-only deployments) and keep full read compatibility for historical chunked messages.
2. **Compaction-aware model history scan** (`packages/core/src/managed-runtime/managed-session-message-projection.ts`):
   - In `scanManagedModelEvents` when `options.includeCompactions === true` and projecting model history (`projectModelRecords` / `turn.ts` model records): perform a cheap metadata pre-pass over in-memory `events` to find the **last `context.compacted` event** (`lastCompactionSeq`) and verify no `branch.switched` event occurs after `lastCompactionSeq`.
   - When that holds, skip fetching/decoding any `message.committed` or earlier `context.compacted` body with `event.sequence < lastCompactionSeq` (since `buildSessionHistoryFromConversation()` discards everything before the last `chat_compression` anyway!).
   - Keep `project()` (full reader-facing projection when explicitly requested) and rewind/branch histories unchanged.
   - Effect: Even if a session accumulates dozens of compactions over time, every subsequent Turn reads **only post-compaction hot bodies**—O(active context), never O(lifetime history).
3. **`OSS_OBJECT` support in `ProjectedMessageParts`, `AgentMessageProjection`, `ChildMessageBodyText`, and GC collectors**:
   - `ProjectedMessageParts`: when `objectStorage` is enabled and `parts_json > 64 KiB`, upload to OSS (`putIfAbsent`) and insert `ma_resource(storage_kind = 'OSS_OBJECT', object_key = ...)`; fall back to `MYSQL_INLINE` when OSS is disabled.
   - `AgentMessageProjection.readParts()` & `ChildMessageBodyText.read()`: share one `ProjectedMessageParts` reader that inspects `storage_kind` and reads via `ToolPublicationObjectStore.open()` + length/SHA-256 verification when `'OSS_OBJECT'`.
   - `SessionResourceCollectionCollector` & `ManagedProjectionResourceCollector`: extend collection loops to physically delete unreferenced `OSS_OBJECT` keys via `objects.deleteIfPresent(objectKey)` before marking `state = 'COLLECTED'`, matching the existing deliverable-object deletion pattern (`SessionResourceCollectionCollector.java#L634`). Add a scheduled `SessionImportStagingGc` sweep (every 5 minutes) to abort expired multipart uploads (`AWAITING_UPLOAD` past `deadline`) and delete orphaned staging blobs for `FAILED`/`CANCELLED`/`SUCCEEDED` imports.

### 5.7 Schema Migration (`V8__session_import.sql`) & Contracts

Following existing `V2`–`V7` migrations under `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/`:

- **`V8__session_import.sql`**:
  1. Drop and recreate `ck_ma_operation_kind` on `ma_operation` adding `WHEN 'SESSION_IMPORT' THEN 14`.
  2. Drop and recreate `ck_ma_request_namespace` on `ma_request_receipt` adding `WHEN 'SESSION_IMPORT' THEN 14`.
  - No new tables are required; `ma_operation` holds durable state, claim lease, progress checkpoint, and `ImportReport`, while `ma_resource` + `ma_resource_ref` hold all staging/message/tool-detail OSS references.
- **Synchronized Java contracts**:
  - `ManagedSchemaContract.OperationKind`: add `SESSION_IMPORT`
  - `ManagedSchemaContract.ReceiptNamespace`: add `SESSION_IMPORT`
  - `StoreModels.OperationKind`: add `SESSION_IMPORT`
  - Update `ManagedSchemaDdlAlterFolder` / schema contract tests as required so H2 and MySQL 8.4 catalogs validate identically.
- **Configuration properties (`qwen.managed-agent.session-import.*`)** in `ManagedAgentProperties` + `application.yml` + `configuration-descriptions.json` + regenerated docs:
  - `enabled` (boolean, default `false` — requires `qwen.managed-agent.object-storage.enabled=true` and `qwen.managed-agent.session-store.enabled=true`)
  - `max-import-bytes` (long, default `1073741824` = 1 GiB)
  - `upload-ttl` (Duration, default `PT1H`)
  - `presign-ttl` (Duration, default `PT15M`)
  - `part-size-bytes` (int, default `16777216` = 16 MiB)
  - `hot-journal-max-bytes` (int, default `16777216` = 16 MiB)
  - `hot-journal-max-turns` (int, default `200`)
  - `max-records` (int, default `500000`)
  - `max-line-bytes` (int, default `16777216` = 16 MiB)
  - `max-concurrent-per-tenant` (int, default `2`)
  - `max-attempts` (int, default `3`)

### 5.8 WebShell & SDK Integration

1. **OpenAPI & Generated Types**:
   - Add public & WebShell endpoints and schemas to `packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json`.
   - Regenerate WebShell types with `npm run generate:managed-agent-api --workspace=packages/web-shell`.
   - Update `SurfaceRegistry.java` and recapture `verification/src/test/resources/capability-parity/managed-surface.txt`.
2. **WebShell UI (`ImportJsonlSessionDialog.tsx`)**:
   - Entry point in Managed workspace header / session list action bar (gated on server capability / provider support).
   - Uses shared WebShell shadcn primitives (`Dialog`, `useWebShellPortalRoot()`, `Button`, `Progress`, `Badge`, `Alert`, `Select`) with `React.forwardRef` compatibility for React 18/19.
   - Client flow:
     1. User selects a local `.jsonl` file (File API `File.slice()`—never reads 1 GiB into a JS string in the browser!).
     2. Calls `session-imports/create` with `expectedBytes = file.size`, target workspace, optional title/model/approval mode, and fresh `Idempotency-Key`.
     3. Uploads `file.slice(start, end)` chunks directly to OSS presigned URLs with bounded concurrency (`3` parallel parts), live upload progress bar, and cancel button (with retry on transient part failure via `upload-urls`).
     4. Calls `session-imports/start`, then polls `session-imports/get` showing server phase (`Indexing` → `Importing history` → `Preparing context` → `Finalizing`).
     5. On `succeeded`: displays compact `ImportReport` banner (e.g., imported turns, hot/cold split note, skipped unsupported records) and navigates directly to the new Managed Session!
   - Full translations across all 5 WebShell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) kept out of the read-only transcript bundle via transcript stubs.

## 6. Performance & Capacity Budget (1 GiB Native JSONL)

Comparison of a realistic **1 GiB native JSONL** (e.g., 4,000 turns, 40,000 lines, ~3,950 cold turns before the last `chat_compression` + 50 hot turns ≈ 4 MiB after compression, plus several multi-MB tool outputs):

| Metric                                           | Naive Full Import (Current Runtime)                                     | Proposed Cloud Plan B (Cold/Hot Split + OSS)                                                                                                                            |
| ------------------------------------------------ | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **HTTP Upload through Java / Gateway**           | 1 GiB through SLB + Spring Boot → timeout / OOM                         | **0 bytes** through Java (direct OSS multipart `16 MiB × 64`, 3–4 parallel streams, ~15–40s)                                                                            |
| **Import Worker Peak Heap Delta**                | ~3–5 GiB (full parse) → V8 OOM                                          | **≤ 64 MiB** (256 KiB streaming read + bounded index + 50-turn batches)                                                                                                 |
| **MySQL Persistent Footprint**                   | **2–4 GiB** (`MYSQL_INLINE` private + `ma_public_event` + `ma_message`) | **~15–40 MiB** (4,000 `ma_turn` rows + compact `ma_message` metadata/inline texts + ~50 hot tx metadata)                                                                |
| **OSS Persistent Footprint**                     | 0 B (bypassed by 60 KiB pre-chunking)                                   | **~300–800 MiB** (only >64 KiB `managed-message-parts` + `managed-imported-tool-details` + >64 KiB hot bodies; 1 GiB staging blob deleted immediately after completion) |
| **Cross-Tenant `MessageMaterializer` Impact**    | ~200,000 events queued → starves other tenants for minutes              | **Zero** (`ma_message` written directly with `covered_sequence = replay_floor_sequence = last_sequence`)                                                                |
| **End-to-End Import Time (1 GiB)**               | Fails / OOM                                                             | **~45–120 seconds** (upload + 2-pass OSS streaming + ~80 SQL public batches + ~5–20 hot journal commits)                                                                |
| **First-Turn Cold Load Latency**                 | > 60s / `loadTimeout` / 128 MiB snapshot refusal                        | **< 1 second** (private journal holds only ~4 MiB / ~50 hot turns)                                                                                                      |
| **Per-Turn Continuation Cost**                   | Re-fetches ~750 MiB + parses 1 GiB → OOM crash                          | **< 50 ms & < 16 MiB heap** (compaction-aware hot window fits in `ManagedMessageBodyCache`)                                                                             |
| **WebShell Open Latency**                        | `413 message_page_too_large` on >8 MiB items                            | **< 100 ms** (reverse keyset pagination on `ma_message`, items capped ≤ 2 MiB)                                                                                          |
| **Tool Detail Click Latency (Turn #1 of 4,000)** | `404` / `413` (exceeds 512-tx / 8 MiB journal scan)                     | **< 50 ms** (O(1) `ma_resource` lookup via `importedToolDetailsRef`)                                                                                                    |

## 7. Security, Isolation & Operational Invariants

1. **Tenant & Actor Isolation**:
   - Every public/WebShell route validates `(tenantId, actorId)` and Workspace `canCreateSession` at BOTH `initiate` and `start` (preventing TOCTOU if workspace access is revoked while uploading).
   - `GET /session-imports/{importId}` and `cancel` enforce strict `(tenantId, actorId)` ownership; foreign or nonexistent `importId` shares one `404 session_import_not_found` response with zero cross-tenant existence leak.
2. **OSS Trust Boundary**:
   - Staging keys are server-minted UUIDs under `<prefix>/session-imports/<tenantId>/<importId>/<uuid>.jsonl`. Callers never supply object keys, bucket names, or host filesystem paths.
   - Bucket remains private with versioning disabled (`AliyunToolPublicationObjectStore.validateConfiguration()`). Presigned URLs are short-lived (15 min upload, 5 min Harness read) and method-pinned.
   - Harness never receives database credentials or long-lived OSS credentials.
3. **Abuse & Resource Exhaustion Guards**:
   - Per-tenant concurrent import cap (`max-concurrent-per-tenant = 2`, enforced via `ma_operation` count under tenant scope; rejects excess with `429 session_import_concurrency_limit`).
   - Strict byte (`max-import-bytes = 1 GiB`), line (`max-line-bytes = 16 MiB`), record count (`max-records = 500,000`), and per-item display (`2 MiB`) ceilings.
   - Multipart upload CORS rules on the OSS bucket must allow `PUT` from configured WebShell origins with `ETag` exposed in `Access-Control-Expose-Headers` (documented in the deployment guide; server-proxied chunk upload is deferred to a follow-up for air-gapped/intranet environments that block browser-to-OSS direct PUT).
4. **Failure, Crash & GC Guarantees**:
   - Every failed, cancelled, or expired import cleans up its staging OSS object and retires any `IMPORTING` `ma_session` via `SESSION_RESOURCE_GC`, preventing orphaned 1 GiB blobs.
   - `ma_session` never becomes visible in `listSessions` or accepts `TURN_SUBMIT` while `status = 'IMPORTING'`.
   - Partial failures during `INGESTING_PUBLIC` or `INGESTING_JOURNAL` are resumable across Harness worker restarts via `ma_operation` lease reclamation and deterministic `batchIndex` / `commandId` idempotency.

## 8. Phased Implementation Plan

| Phase                                                           | Scope                                                                                                                    | Key Deliverables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1: Cloud OSS & Large-Payload Runtime Foundations**      | `managed-agent-server` (`contracts`, `adapters`, `persistence`), `packages/core`                                         | Shipped as 4 independent, reviewable PRs:<br>1A. Compaction-aware skip in `scanManagedModelEvents` (`projectModelRecords`).<br>1B. Direct `OSS_OBJECT` path in `publishManagedMessageBody` when OSS is enabled.<br>1C. `OSS_OBJECT` support in `ProjectedMessageParts`, `AgentMessageProjection.readParts`, `ChildMessageBodyText`, `SessionResourceCollectionCollector`, and `ManagedProjectionResourceCollector`.<br>1D. Multipart OSS operations & `objectSize` on `ToolPublicationObjectStore` + `AliyunToolPublicationObjectStore`. |
| **Phase 2: Streaming JSONL Importer & Private Journal Seeder**  | `packages/core/src/managed-runtime/`, `packages/cli/src/serve/`                                                          | 1. `managed-session-jsonl-import.ts`: 2-pass streaming scanner, `parentUuid` active-chain resolver, Turn grouper, dangling tool-call closer, Hot/Cold splitter.<br>2. Hosted Harness pull route `/internal/hosted-session-imports/start` + `importSlots` reporting in `hosted-harness-work-poll.ts` + crash-resumable batch driver.                                                                                                                                                                                                      |
| **Phase 3: Control-Plane API, Coordinator & O(1) Tool Details** | `managed-agent-server` (`V8__session_import.sql`, `persistence`, `control-plane`, `server`, `contracts`, `verification`) | 1. `V8__session_import.sql` + `ManagedSchemaContract` updates.<br>2. `JdbcSessionImportStore`, `SessionImportPublicBatchWriter`, `SessionImportCoordinator`, `SessionImportStagingGc`.<br>3. Public & WebShell controllers, internal import callback controller, O(1) `importedToolDetailsRef` path in `JdbcManagedToolDetailsStore`.<br>4. OpenAPI spec, `SurfaceRegistry`, `managed-surface.txt`, `configuration-descriptions.json`.                                                                                                   |
| **Phase 4: WebShell UI & 1 GiB Verification**                   | `packages/web-shell/`, `verification/`                                                                                   | 1. Regenerated API types + `ImportJsonlSessionDialog.tsx` with `File.slice()` multipart upload, progress, cancel, and `ImportReport` display (5 locales).<br>2. Real MySQL 8.4 + OSS integration tests, Harness crash-resume fault test, and synthetic **1 GiB JSONL** scale/memory/latency benchmark.                                                                                                                                                                                                                                   |

## 9. Validation Plan & Acceptance Criteria

### Unit & Contract Tests

- **Core / TS (`packages/core`, `packages/cli`)**:
  - `managed-session-jsonl-import.test.ts`: valid multi-turn JSONL, `}{`-glued lines, torn tail, rewound/orphaned branches, missing `daemonPromptId` & `turn_result` synthesis, dangling trailing `functionCall` closure, `chat_compression` hot/cold cutoff, `bounded_tail_window` fallback without compression, oversized line (>16 MiB) skip without OOM, unsupported subtype diagnostics, `sessionId` rewrite verification.
  - `managed-session-message-projection.test.ts`: compaction-aware `projectModelRecords` skips pre-compaction `message.committed` body reads (`readBody` call count asserted = post-compaction count only).
  - `http-managed-session-store.test.ts`: >64 KiB `managed-message` routes to `OSS_OBJECT` when OSS enabled and falls back to 60 KiB chunks when disabled.
  - `hosted-harness-work-poll.test.ts`: `importSlots` isolation from `turnSlots` and immediate `202` async handoff.
- **Java (`packages/managed-agent-server/verification`)**:
  - `ModuleArchitectureTest`, `ClassSizeRatchetTest`, `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, `ManagedSurfaceCaptureTest`.
  - Checkstyle (`checkstyle:check` & `checkstyle:check@runtime-broker-checkstyle`) and SpotBugs (`compile spotbugs:check`).
  - `SessionImportServiceTest` / `SessionImportMySqlIT` (real MySQL 8.4 + OSS fixture): full 3-step initiate → multipart upload → start → complete lifecycle; idempotency replay & `409` conflict; cross-tenant `404` isolation; workspace access revocation between initiate and start; `IMPORTING` session invisibility; failed/cancelled import retirement + OSS staging & resource GC.
  - `ManagedToolDetailsMySqlIT`: O(1) read of `importedToolDetailsRef` on both cold and hot imported tool calls.

### Fault-Injection & 1 GiB Scale Acceptance Gates

1. **Crash-resume proof (real MySQL 8.4 + real Harness process)**: Kill the Hosted Harness worker mid-`INGESTING_PUBLIC` (after batch 3 of 10) and mid-`INGESTING_JOURNAL`; verify a replacement Harness worker reclaims the expired lease (`claim_generation + 1`), resumes without duplicating `ma_turn`, `ma_message`, or `ma_session_journal_tx` rows, and completes cleanly.
2. **End-to-end continuation proof**: After importing a multi-turn JSONL containing tool calls and a `chat_compression`, submit a new user Turn asking about both the compressed summary and the latest tool output; verify `QwenHostedHarnessConnector` cold-loads the sealed journal, the model request contains exact post-compaction history, and the new Turn completes normally.
3. **1 GiB scale benchmark**: Generate a deterministic 1 GiB native `ChatRecord` JSONL (e.g., 4,000 turns with multiple `chat_compression` checkpoints and multi-MB tool outputs). Verify:
   - Import completes without OOM with Harness worker RSS delta ≤ 128 MiB (target ≤ 64 MiB);
   - MySQL stored data for the imported session stays ≤ 64 MiB (large bodies in OSS);
   - Staging OSS object is physically deleted after completion;
   - First-page `transcript/query` succeeds (< 200 ms, zero `413`);
   - `tool-details/get` succeeds on turn #1 (cold) and turn #4000 (hot);
   - Subsequent user Turn cold-loads in < 2s and completes normally.

## 10. v1 Scope Decisions

Resolved design choices before starting Phase 1 implementation (tracked in [#21529](https://github.com/QwenLM/qwen-code/issues/21529)):

1. **1 GiB Ceiling & Independent Phased PRs**: Keep **1 GiB** as the v1 scale target (direct OSS multipart upload, spilled streaming index, and lease-fenced crash-resumable checkpoints), and land Phase 1 through Phase 4 as small, independent, reviewable PRs (starting with orthogonal runtime/storage improvements `1A`–`1D` that also benefit live cloud sessions immediately).
2. **Browser-to-OSS CORS Prerequisite**: v1 requires OSS bucket CORS configuration (`PUT`, `Access-Control-Expose-Headers: ETag`) for WebShell browser uploads; an optional server-streamed chunk proxy for air-gapped/intranet environments is deferred to a follow-up.
3. **Deterministic Trailing Window When No `chat_compression` Exists**: For rare > 16 MiB native JSONL files that never underwent `chat_compression`, Case 3 uses deterministic zero-LLM-cost trailing-turn windowing (`bounded_tail_window`) in v1; opt-in import-time LLM summarization is deferred.
4. **Read-Only Archive Option (Plan C) Deferred**: v1 focuses exclusively on Plan B full structured import (`status = 'ACTIVE'` upon completion); an optional `initialStatus: "archived"` / `readOnlyArchive` compliance mode is deferred to a follow-up.
