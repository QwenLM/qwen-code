# Managed Agent On-Demand Tool Details in Trajectory Inspector

[English](2026-12-19-managed-trajectory-tool-details.md) | [简体中文](2026-12-19-managed-trajectory-tool-details.zh-CN.md)

Status: Implemented

## Problem statement

Managed Agent sessions reuse the shared `TrajectoryPanel` and `TrajectoryDetail` inspector, but `HarnessEventProjector.safeToolData()` deliberately strips tool arguments, outputs, and diffs from projected session events and transcript items. As a result, opening any Managed tool call in the Trajectory inspector previously rendered no `Input`/`Command` section, no `Path`/`Pattern` facts, no Unified Diff for `edit` calls, and only `Not recorded` under `Output`—even though the server already exposes bounded, tenant-authorized on-demand tool payloads via `POST /api/agent/web-shell/v1/tool-details/get` (`provider.toolDetails`).

In addition, the existing `managedToolDetailsLoader` (used by chat tool cards) always stripped prefixes before the last `:` because chat tool cards key `callId` as `${turnId}:${itemId}`. The server already folds recorded errors into `WebShellToolDetails.output` while also copying the same text into `error`, so the loader reads `output ?? error` to render a recorded error exactly once and still fall back when `output` is absent.

## Goals and non-goals

Goals:

- Reuse the existing `POST /api/agent/web-shell/v1/tool-details/get` endpoint and `ToolDetailsContext` / `useToolDetails` caching pipeline inside `ManagedTrajectoryView` and `TrajectoryDetail` with zero duplicated UI or daemon runtime imports.
- Load tool inputs, outputs, structured shell results, recorded tool errors, and Unified Diffs on demand only when a settled Managed tool row is opened in `TrajectoryDetail`, caching responses per `(provider, sessionId, clientId)` so revisiting rows issues zero extra requests.
- Render honest loading status (`Loading…`) while fetching and explicit server notes (`input_too_large`, `result_unavailable`, `media_omitted`) without showing misleading `Not recorded` placeholders or dead Copy buttons.
- Preserve colons inside persisted item ids when loading directly by `itemId`, and abort in-flight detail requests when a keep-alive Managed Trajectory tab becomes inactive.
- Keep Daemon mode and tools without persisted item ids or still in flight (`pending` / `in_progress`) completely unchanged.

Non-goals:

- Eagerly prefetching tool details for every row in the Trajectory list (avoids N-request fan-out per page).
- Enabling P4 repeated-read (`read`) or repeated-failure (`failure`) list-level insights from un-fetched tool inputs (requires bounded list-level summaries from the server and is handled separately).
- Server-side API or OpenAPI schema changes.

## Design

### 1. Reusing `managedToolDetailsLoader` (`managed-tool-details.ts`)

- Add an optional `options?: { stripTurnPrefix?: boolean }` parameter (default `true` for chat cards) so callers that already hold the raw persisted `itemId` pass `{ stripTurnPrefix: false }` without truncating ids that contain `:`.
- Use `detail.output ?? detail.error` as the legacy text `rawOutput` (preferring `detail.shellResult` when present and appending the truncation notice when `detail.truncated` is true). Because the server folds recorded errors into `output` and copies the same text into `error`, reading `output` first renders each recorded error once in both chat cards and the Trajectory inspector, while the `??` fallback preserves payloads that omit `output` (and preserves a recorded empty string).

### 2. Providing `ToolDetailsContext` from `ManagedTrajectoryView`

- Memoize `managedToolDetailsLoader(provider.toolDetails, sessionId, clientId, t('managed.truncated'), { stripTurnPrefix: false })` whenever `provider.toolDetails` is present.
- Wrap `<TrajectoryPanel>` in `<ToolDetailsContext.Provider value={active ? toolDetailsLoader : undefined}>`:
  - When `active` turns `false` (hidden keep-alive tab), `useToolDetails` aborts any in-flight HTTP request via its `AbortController`.
  - When `active` returns to `true`, the same memoized loader instance is restored, immediately serving previously loaded items from its `WeakMap` cache and retrying aborted items.
  - Because `ManagedTrajectoryView` owns the provider scoped to `(provider, sessionId, clientId)`, every Managed Web Shell host (unified Web Shell, standalone `qwen serve --managed`, embedded `ManagedAgentWebShell`) gains on-demand tool details automatically with zero prop drilling or cross-session bleed.

### 3. On-demand loading and honest states in `TrajectoryDetail`

- Resolve `toolItemId` only for non-turn, non-execution `tool` rows via `row.block.segmentId?.trim() || row.block.sourceRecordIds?.find((id) => id.trim().length > 0)?.trim()`. Rows without a persisted item id never query `tool-details/get` using `toolCallId`.
- Invoke `useToolDetails(toolLookup, Boolean(toolItemId))`, where `toolLookup` derives from `daemonToolBlockToToolCall(row.block, false)` with `callId: toolItemId`. `useToolDetails` skips active statuses (`pending`, `in_progress`, `running`, `confirming`, `background`), skips blocks whose `rawInput` and `rawOutput` are already recorded, caches resolved results, and returns a module-level stable empty `notes` array while nothing is cached so consumer memo dependencies stay stable.
- Merge loaded `args` and `rawOutput` non-destructively onto `effectiveRow.block` (filling only `undefined` fields) before passing `effectiveRow` into the existing `rowContent` -> `toolCallContent` pipeline so `Path`/`Pattern` facts, `Command`/`Input`/`Output`/`Other`/`Raw JSON` sections, and `edit` Unified Diffs work identically to Daemon sessions.
- Keep an open inspector selection across a window refresh (for example the refresh triggered when a keep-alive tab becomes active again) as long as the refreshed window still contains its key, rendering the refreshed record in place; a refresh that drops the key marks the selection stale, and moving to another window still clears it.

- Pass `{ loading, notes }` into `rowContent` and render them cleanly in `sectionBody`:
  - `loading` with no output shows a `role="status"` loading message instead of flashing `Not recorded`.
  - `input_too_large` renders an `Input` section with the server-too-large notice and no Copy button.
  - `result_unavailable` replaces `Not recorded` on empty `Output` (and appends beneath `Output` diffs when an `edit` diff was synthesized from arguments).
  - `media_omitted` appends the omitted-media notice beneath the `Output` section whether or not text output is present.

## Constraints and risks

- **Zero-daemon boundary**: `ToolDetailsContext` and `managedToolDetailsLoader` are already part of the `managed-host` closure; verified via `client/chat-core/boundary.test.ts` and `npm run build:managed-host`.
- **Document export bundle budget**: `TrajectoryDetail` and `ManagedTrajectoryView` are excluded from the transcript export entry; verified via `npm run build --workspace=@qwen-code/web-templates`.
- **Error resilience**: If `tool-details/get` rejects (e.g., 404/500/network failure), `useToolDetails` clears the loading state without caching the failure, `TrajectoryDetail` falls back to `Not recorded`, and revisiting the row retries cleanly.

## Validation plan and acceptance criteria

- Unit tests (`managed-tool-details.test.ts`, `TrajectoryDetail.tool-details.test.tsx`, `ToolDetailsContext.test.tsx`): `stripTurnPrefix: false`, server-folded error-only and partial-output-plus-error payloads rendering the error once, the error-only fallback when `output` is absent, a stable empty `notes` reference, loading status vs. populated `Path`/Input/Output/Raw JSON, `edit` Unified Diff + notes, structured `shellResult` Command/Output/Other, `input_too_large`/`result_unavailable`/`media_omitted` without dead Copy buttons, failed/cancelled tool loading, `sourceRecordIds` fallback, skipping running/itemless/already-recorded rows, and rejection fallback.
- Integration tests (`ManagedTrajectoryView.tool-details.test.tsx`): lazy loading only on row open, colon-containing `itemId` preservation, WeakMap cache hit on revisit, abort on `active: false` and recovery on `active: true` with fresh window objects, and clean fallback when `provider.toolDetails` is absent.
- Build, static, and real-browser verification: `web-shell` typecheck/build/`build:managed-host`, `web-templates` export budget, Oxlint/ESLint/Prettier, `ts-file-size-ratchet.mjs`, `boundary.test.ts`, and headless Chromium against the built production `packages/web-shell/dist` bundle served by a local HTTP+SSE server implementing `/api/agent/web-shell/v1/tool-details/get`.
