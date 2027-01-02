# Session Title History and Auto-Title Guard

[English](2027-01-01-session-title-history-and-auto-title-guard.md) | [简体中文](2027-01-01-session-title-history-and-auto-title-guard.zh-CN.md)

## Problem & Motivation

Users locate long-running sessions in the sidebar by remembering their opening intent or an established title. Two gaps make sessions disappear from view after model auto-titling or renames:

1. **Late off-topic auto-titling after compression / resume**:
   - `ChatRecordingService.maybeTriggerAutoTitle()` resets `autoTitleAttempts` in memory whenever a session reloads and has no `custom_title`. A session that ran for hours and already underwent `chat_compression` can silently get auto-titled on a later short reply (e.g. `"按建议执行"`).
   - `filterToDialog(..., anchorOpening = true)` in `packages/core/src/services/sessionTitle.ts` passes `includeCompressed: true` to `getStartupContextLength()`, skipping the compressed prefix (`<state_snapshot>`) where the original opening intent lives. `takeInitialDialog` then summarizes the first post-compression fragment (an incidental mid-task sub-step) and overwrites the session display title with an unrecognizable name.
2. **No preserved title history across Daemon and Managed Agent**:
   - `.title.json` stores only `{ version: 1, displayName, source, updatedAt }` and overwrites the file on every write, erasing the original `'prompt'` title and prior `'auto'` / `'manual'` titles.
   - `ma_session` in `packages/managed-agent-server` stores only the current `title` (plus `preview`) and overwrites `title` on rename without retaining displaced titles.
   - Neither Daemon search nor Managed session search indexes former titles, and Web Shell's rename dialog and hover tooltip (`SessionDetailsTooltip`) cannot show prior titles or restore a previous title in one click.

## Goals

1. **Prevent late/off-topic auto-titling** in `packages/core` (shared by CLI, Daemon, and Managed harness):
   - Do not discard opening intent when history starts with a compressed summary prefix.
   - Restrict background auto-title to the early opening window (no prior `chat_compression`, real user turn count `<= 3`).
2. **Persist bounded, deduplicated title history** in both local Daemon sessions and Managed Agent sessions:
   - Local `.title.json`: keep `version: 1` with optional `history?: SessionTitleHistoryEntry[]` (backward-compatible with older daemons and the Rust scanner, which already skips unknown keys).
   - Legacy `.jsonl` sessions without `.title.json` `history`: reconstruct on demand from the opening user prompt + deduplicated `custom_title` records.
   - Managed Agent Server (`packages/managed-agent-server`): persist displaced titles in `ma_session_title_history` (plus `ma_session.title_source`, `title_updated_at`, and an immutable `opening_prompt` captured at creation/admission) without deriving prompt history from the mutable latest-message `preview`.
3. **Expose title history for lookup, search, and one-click recovery** without adding permanent sidebar chrome or inflating `POST /sessions/catalog`:
   - On-demand single-session title history endpoints on both Daemon (`GET .../title/history`, capability `session_title_history`) and Managed Agent Server (`POST /api/agent/web-shell/v1/sessions/title-history`, surface capability `SESSION_TITLE_HISTORY`).
   - Include historical titles in both Daemon session search and Managed `/api/agent/web-shell/v1/sessions/search`, returning `matchField: 'title_history'` with a matched snippet.
   - Surface title history in Web Shell's shared `SessionRenameDialog` (for both Daemon and Managed sessions), hover details card (`SessionDetailsTooltip`), and search hit snippets — with zero permanent sidebar vertical overhead.

## Non-Goals

- Adding full `history` arrays to `POST /sessions/catalog` or `GET /workspaces/:ws/sessions` list payloads (preserves the `MAX_MEMBER_BYTES = 512 KiB` budget and avoids hot-path `.title.json` I/O in `catalog.rs`).
- Adding new permanent sidebar sections, extra rows per session, or automatic migration of existing `.jsonl` files.
- Disabling explicit user-triggered AI title suggestions (`suggestSessionTitle`) on long/compressed sessions.

## Design

### Slice 1 — Core (`packages/core`)

#### 1.1 Auto-Title Opening Guard & Compression Safety

- **`packages/core/src/services/sessionTitle.ts`**:
  - Export `hasCompressedStartupPrefix(history)` to detect histories whose opening turns have already been folded into a `chat_compression` summary prefix.
  - In `filterToDialog(history, modPromptKeys, skipCompressedPrefix)`: preserve the existing post-compaction opening behavior when a new user turn follows compaction, but if skipping the compressed prefix leaves **no** user turn (only orphan assistant fragments, as in the `41bede6e` incident), return `[]` so an incidental mid-task reply is never summarized as the opening goal.
- **`packages/core/src/services/chatRecordingService.ts`**:
  - Record compression when writing or replaying a `chat_compression` event, restoring a projection carrying `hasChatCompression` (or legacy `summaryTurns`), or detecting a compressed startup prefix in the live chat via `peekHistory()`. Restoring a tool branch re-derives the latch from the retained records so rewinding to a checkpoint before compression clears it. Once set, `hasChatCompression` lasts for the rest of the recording branch.
  - `maybeTriggerAutoTitle()` allows background attempts through real user turn 3. It stops after compression or when `turnParentUuids.length` exceeds `AUTO_TITLE_MAX_OPENING_USER_TURNS = 3`. The separate `AUTO_TITLE_ATTEMPT_CAP = 3` still limits retries. Explicit title requests remain available.

#### 1.2 Bounded Title History in `.title.json`

- **`packages/core/src/services/session-title-sidecar.ts`**:
  - Keep `version: 1` (TS `parseSessionTitleSidecar` and Rust `catalog.rs:read_title_sidecar` both ignore unknown fields).
  - Schema:

    ```ts
    export interface SessionTitleHistoryEntry {
      displayName: string;
      source: SessionTitleSidecarSource; // 'manual' | 'auto' | 'prompt'
      updatedAt: string;
    }

    export interface SessionTitleSidecar {
      version: 1;
      displayName: string;
      source: SessionTitleSidecarSource;
      updatedAt: string;
      history?: SessionTitleHistoryEntry[];
    }
    ```

  - Store displaced titles oldest first. De-duplicate by `displayName` across the entire history (keeping the newest occurrence), never include an entry equal to the current title, and reject malformed entries individually while defaulting unknown timestamps to an empty string. At the `MAX_SESSION_TITLE_HISTORY_ENTRIES = 20` limit, retain the earliest prompt and the newest 19 other entries, or the newest 20 if there is no prompt.
  - Read the existing file before replacing it atomically. If an I/O error prevents reading it, skip the replacement to preserve titles stored only there. Rewriting the same name does not add a history entry.
  - Merge the previous label with the transcript `timeline` up to the rename and filter out entries whose title equals the new current title. Prefer the transcript's explicit title and source if the sidecar has fallen behind. If reconstruction fails, append the rename to the transcript and leave the sidecar intact for a later retry.
  - Live renames reconstruct the transcript timeline before appending the title record (after awaiting pending record writes) and pass it into the queued sidecar write, so a slow transcript scan never blocks the record write queue.

- **`sessionService.ts` and `chatRecordingService.ts`**
  - For the first rename of a legacy session, stream the opening user prompt and `custom_title` records from the transcript. Recover adjacent JSON records on interrupted lines. A full or projected resume may seed the current label but must leave the complete history recoverable. A live rename reads up to its own record UUID under the writer lock.
  - `getSessionTitleHistory(sessionId, { archived, signal })` checks session identity and project membership. It returns `{ current?, history }` with former titles newest first. A consistent sidecar with history needs only a bounded transcript title check. Missing history or a conflicting transcript title triggers reconstruction, and the result never lists the current title as displaced. `forkSession` carries the source sidecar history into the fork's sidecar. Cancellation rejects the request.
  - Harness sessions use the opening prompt and their existing `ai-title` and `custom-title` records. Lookup streams those records. Search reuses the transcript text it already read. Both apply the same 20-entry limit. This slice leaves Harness writers and their own title generation unchanged.

- **`session-search-scanner.ts`**
  - Apply the file budget in transcript modification order before asynchronously reading legacy title files. On the native path, when the file budget covers every transcript, stat only sidecar owners instead of every session file (falling back to the full order-preserving scan when the budget is tighter). Validate the transcript and apply `includeSession` before accepting a hit; reconstruct former titles on demand for legacy sidecars lacking `history`. Skip unreadable files and honor cancellation. Probe `maxResults + 1` so overflowing former-title hits report `truncated: true`.
  - For a case-insensitive match in a former title, set `matchField: 'title_history'` and return a snippet. Body hits may omit `matchField`. Prefer a title match within one session. Merge sessions by recency before applying `maxResults` and emitting `onHit`, including on the native search path.

### Slice 2 — Daemon & SDK (`packages/serve`, `packages/sdk-typescript`)

#### 2.1 Routes & Ownership Classification

Register `packages/serve/src/routes/session-title-history.ts` following `session-title-suggestion.ts`:

| Route                                                  | Ownership Scope                                     | Notes                                                                                                                                       |
| :----------------------------------------------------- | :-------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /session/:id/title/history`                       | `live-session-owner` with `legacy-primary` fallback | Active/archived session in the primary workspace; live-only sessions fall back to the bridge summary                                        |
| `GET /workspaces/:workspace/session/:id/title/history` | `selected-runtime` / `persisted-workspace`          | Enforces workspace trust, generation assertion, archive/delete boundaries, and live-owner conflict; never falls back to the primary runtime |
| `GET /standalone/sessions/:id/title/history`           | `process-global` (standalone store)                 | Standalone sessions only                                                                                                                    |

- Query parameter: optional `archived` boolean (`true`/`1`/`false`/`0`); unknown query fields or invalid values return 400 `invalid_request`. When omitted, the route resolves active/archived persisted location; any `archived` value probes conflicts so `conflict` returns 409, while explicit `archived=false` never falls back to a live bridge summary for an archived session. Missing sessions use the standard bridge 404 body (`code: 'session_not_found'`, `sessionId`). Responses carry `Cache-Control: no-store`.
- Register both GET routes in the execution-sandbox allowlist, add the primary route to the daemon telemetry catalog plus a workspace-qualified telemetry matcher, and keep the standalone archive/delete-journal 404 non-retryable.
- Response `200 JSON` (`current` may be `null`):
  ```json
  {
    "sessionId": "41bede6e-3cf8-4c7a-9a56-b3430b5dc178",
    "current": {
      "displayName": "修复 Web Shell 工作树选择逻辑",
      "source": "auto",
      "updatedAt": "2027-01-01T03:39:36.206Z"
    },
    "history": [
      {
        "displayName": "现在Local Managed Agent里面的Managed workspace...",
        "source": "prompt",
        "updatedAt": "2026-12-31T12:10:08.000Z"
      }
    ]
  }
  ```
- Capability tag: `session_title_history` added to `SERVE_CAPABILITY_REGISTRY`, `serve-features.ts`, `capability-parity.ts` (paired with Managed `SESSION_TITLE_HISTORY`), unit snapshots, `integration-tests/cli/qwen-serve-routes.test.ts`, and REST API docs/OpenAPI.

#### 2.2 Search Propagation & SDK

- Propagate optional `matchField?: 'content' | 'title_history'` on `GET /workspaces/:workspace/sessions/search`, `GET /workspace/:id/sessions/search`, `GET /standalone/sessions/search`, and `POST /sessions/search/stream` hit events.
- Add `DaemonSessionTitleHistorySource`, `DaemonSessionTitleHistoryEntry`, `DaemonSessionTitleHistoryResult`, `DaemonSessionTitleHistoryOptions`, and `DaemonClient.getSessionTitleHistory` / `getStandaloneSessionTitleHistory` (plus workspace-scoped `getSessionTitleHistory`) in `packages/sdk-typescript`; add `matchField` to session search result/stream types.

### Slice 3 — Managed Agent Server (`packages/managed-agent-server`)

#### 3.1 Schema (`V33__compat_session_title_history.sql`)

- Add nullable `title_source VARCHAR(16)` (`AFTER title_revision`), `title_updated_at BIGINT UNSIGNED` (`AFTER title_source`), and `opening_prompt VARCHAR(1024)` (`AFTER title_updated_at`) to `ma_session` via backward-compatible Flyway migration `V33__compat_session_title_history.sql`, keeping explicit projection order for `ManagedSchemaProjection`. `title_source = NULL` falls back to `'manual'` and `title_updated_at = NULL` falls back to `gmt_modified` for legacy rows.
- Add dedicated table `ma_session_title_history` following Managed schema conventions (`id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT` surrogate PK, `UNIQUE (tenant_id, session_id, ordinal)` business key, `recorded_at BIGINT UNSIGNED` epoch-ms timestamp, CHECK constraint on `title_source` in `('prompt', 'auto', 'manual')`, and index `(tenant_id, session_id, recorded_at)`).
  Using a dedicated table (rather than JSON inside `ma_session`) guarantees clean, UTF-8-safe SQL `LOCATE(LOWER(?), LOWER(h.title)) > 0` across both H2 and MySQL 8.4 without false positives on JSON keys or Unicode escapes.
- Update `ManagedSessionRetirementStore` to delete `ma_session_title_history` rows when a session is retired/deleted.

#### 3.2 Write & Read Semantics (`AgentSessionTitleHistory.java`)

- On rename (`AgentSessionCommands.settleRenameSync`) and session import override (`JdbcSessionImportStore`):
  - Capture an immutable `opening_prompt` from the initial input block at session creation/admission (and `COALESCE(opening_prompt, ?)` on the first queued user submit, plus the captured first imported preview); never derive prompt history from the mutable `preview` column.
  - Before writing `newTitle`: delete any existing history row whose title equals `newTitle` so the current title is never listed as a displaced title. If prior `title` exists and differs from `newTitle`, record `(oldTitle, oldTitleSource ?? 'manual', titleUpdatedAt ?? gmtModified)`; when history is still empty and `opening_prompt` is distinct from the displaced title and `newTitle`, first record `(opening_prompt, 'prompt', gmtCreate)`. If no explicit `title` exists and `opening_prompt` is present, record `(opening_prompt, 'prompt', gmtCreate)` when distinct from `newTitle`.
  - Deduplicate repeated titles, drop any occurrence equal to the new current title, cap at 20 rows per session, and always preserve the earliest `'prompt'` row.
  - Persist `title_source` (`'manual'` for API/WebShell renames; preserved on import) and `title_updated_at` (`now`) both at creation when a creation title is supplied and on rename/import completion.
- Read (`getSessionTitleHistory(tenantId, sessionId)`):
  - Returns `current` and `history` ordered newest-first. For a saved `title`, use its `title_source` (NULL → `'manual'`) and `title_updated_at` (NULL → `gmt_modified`), truncating `displayName` to the 512-char API limit. Without a title, use the immutable `opening_prompt` with source `'prompt'` and `gmt_create`.
  - If `ma_session_title_history` is empty while `title` and `opening_prompt` are both non-blank and distinct (pre-existing renamed sessions with a captured opening prompt), synthesizes the `'prompt'` entry from `opening_prompt`.

#### 3.3 Managed Search & WebShell Endpoint

- **`AgentSessionContentSearch.java`**:
  - Match `ma_session_title_history.title` (and `ma_session.opening_prompt` when `ma_session.title` is non-blank and distinct from `opening_prompt`) in addition to current `ma_session.title` and message content; never match the mutable `preview` column.
  - Use a Unicode case-insensitive `Pattern` on the original matched text to compute snippet highlight offsets, check the search deadline before the candidate query and before each per-candidate history lookup, and bound all history statements with remaining statement timeouts.
  - Return `WebShellSessionSearchMatch("title_history", snippet, matchStart, matchEnd, null)` when matched by former title (after current-title match priority, before body-content fallback).
- **`POST /api/agent/web-shell/v1/sessions/title-history`** (`WebShellAgentController.java`):
  - Request: `{ "sessionId": "..." }` (same tenant/actor read authorization and archived visibility as `/api/agent/web-shell/v1/sessions/get`).
  - Response: `{ "sessionId": "...", "current": { "displayName", "source", "updatedAt" } | null, "history": [...] }`.
  - Register `WEBSHELL_SESSION_TITLE_HISTORY` / `Capability.SESSION_TITLE_HISTORY` in `SurfaceRegistry.java`, regenerate `managed-surface.txt`, update `managed-agent-public-api.openapi.json`, and regenerate `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`.

### Slice 4 — Web Shell UI (`packages/web-shell`)

Zero permanent sidebar vertical overhead; all surfaces are shared across Daemon and Managed modes:

1. **Shared `SessionRenameDialog.tsx`**:
   - Accepts optional `onLoadTitleHistory?: SessionTitleHistoryLoader` and `titleHistoryCacheKey?: string`, loading through the shared `useSessionTitleHistory` hook and its bounded LRU cache.
   - Renders a compact "Title history / 历史标题" list below the rename input when history entries exist, each showing a subtle source tag (`Original prompt` / `Auto` / `Manual`) and title text. Clicking an entry populates the input for immediate confirmation (and saving writes `source: 'manual'`); cache entries for the session are invalidated after a successful rename.
   - Wired for Daemon (`WebShellSidebar.tsx`, `StandaloneRecents.tsx`) via `DaemonClient.getSessionTitleHistory` and Managed (`ManagedSessionsPage.tsx`, `JavaManagedAgentProvider`) via `POST /api/agent/web-shell/v1/sessions/title-history`.
2. **Hover Details Card (`SessionDetailsTooltip.tsx`)**:
   - Lazily loads title history only when the tooltip opens, cached in memory keyed by `(scope, sessionId, displayName)` (no requests during normal sidebar browsing); the hook keeps the latest loader in a ref so unrelated parent renders do not abort/restart an in-flight request.
   - When the session has a historical title distinct from the current `displayName`, renders one compact muted row showing the original prompt or most recent prior title (plus a subtle auto-titled label when `session.titleSource === 'auto'` or the loaded current entry has `source: 'auto'`). When an `onOpenTitleHistory` callback is provided (including Managed rows rendered with `readOnly` and the desktop/mobile details dialog sheet), the row reuses the shared actionable row button style/focus ring and opens the rename dialog; the hover helper tolerates a missing label, and the details dialog opens the rename flow for renameable sessions.
3. **Search Match Label (`WorkspaceSection.tsx`, `SessionSearchDialog.tsx`, `managed-sidebar-bridge.ts`, `useSessionContentSearch.ts`, `use-session-search.ts`)**:
   - Propagates `matchField?: 'content' | 'title_history'`.
   - Displays a concise localized prefix (`Former title: ` / `曾用名：`) on `title_history` hits so users immediately see why a renamed session matched, including highlighted former-title snippets in Managed archived search. Rename dialog history rows expose source badges, clamp clicked titles to 256 characters, and carry a visible focus ring.

## Verification & Acceptance Criteria

- [ ] **Core auto-title guard**: Compressed sessions and sessions beyond 3 real user turns never fire background auto-title on reload; the opening anchor strips a compressed prefix and fails closed when only orphan assistant fragments remain, while the tail path retains compressed summaries.
- [ ] **Core title history** retains the opening prompt and all in-budget former titles across a first rename, full or projected resume and archive. Repeated writes are idempotent. Older readers accept version 1. Legacy and Harness lookups and searches respect the cap of 20.
- [ ] **Core search** returns and streams the same ordered sessions on JS and native paths with mixed body and title hits, long first lines, unreadable files, cancellation and file and result limits.
- [ ] **Core/Daemon search & route**: Searching a former title returns `matchField: 'title_history'` with a highlighted snippet; `GET .../title/history` enforces workspace isolation and works for active, archived, and standalone sessions; `session_title_history` capability pins and OpenAPI/protocol docs pass all contract tests.
- [ ] **Managed Agent Server**: `ma_session_title_history` records displaced titles from the immutable `opening_prompt` (never mutable `preview`), deletes cleanly on retirement, matches in `POST /api/agent/web-shell/v1/sessions/search` with `field: "title_history"` and Unicode-safe offsets within the search deadline, serves `POST /api/agent/web-shell/v1/sessions/title-history` with full authz parity, and passes Maven targeted suites, Checkstyle (both configs), SpotBugs, and `capability-parity.test.ts`.
- [ ] **Web Shell UI**: Both Daemon and Managed modes render title history in `SessionRenameDialog` (one-click fill & save), lazily show prior/original title in `SessionDetailsTooltip`, and label `title_history` search hits cleanly without adding permanent sidebar space.
