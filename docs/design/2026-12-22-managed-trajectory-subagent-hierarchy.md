# Managed Agent Trajectory Subagent Hierarchy Projection

[中文版](./2026-12-22-managed-trajectory-subagent-hierarchy.zh-CN.md)

## Overview

Close the remaining parity gap in the Web Shell Trajectory panel for Managed Agent sessions: project direct child sessions (`child_agent` and `workflow` runs) underneath their spawning parent tool calls at `depth = 1` using existing authenticated read surfaces, with zero backend, OpenAPI, or persistence changes.

## Motivation

Previously, Managed sessions ran subagents (`agent` / `workflow` tool calls) in independent child sessions and projected only the parent session's own transcript into `TrajectoryPanel`. Every row stayed at `depth = 0`:

- The timeline overview never displayed Lane 2 (`Subagent requests`).
- Spawning `agent` / `workflow` tool rows showed neither `subagentSummary` (`N req · M tools · Xs`) nor the subagent icon / inspector label.
- Child model requests, child tool calls, and child assistant messages were invisible in the parent session's trajectory, and clicking a child tool could not load its persisted input/output/diff details.

All required correlation data already exists on `origin/main`:

- `session-activity/query` (`kind: 'tools'`, already fetched by `managed-trajectory.ts`) returns `functionCallId`, `toolName`, and `taskId` on every tool invocation that launched a child task (both foreground and background `agent` and `workflow` calls).
- `session-agent-trace/query` (`provider.diagnostics.listAgentTrace`) returns server-validated `taskId -> { childSessionId, description }` entries for `child_agent` invocations.
- `tasks.get` (`provider.tasks.get`) resolves remaining child-session tasks (such as `workflow` runs or trace pages beyond the trace limit) to `{ kind, childSessionId }`.
- Child sessions expose the same `getTranscript`, `diagnostics.listActivity`, `diagnostics.getStatistics`, and `diagnostics.getToolDetails` read surfaces.

## Design

### 1. Correlation and Zero-Overhead Fast Path

- `readToolTimings` in `managed-trajectory.ts` collects `taskLinks: { parentCallId, taskId, toolName }[]` from matched `ManagedActivityInvocation` entries **before** checking whether `measurements.executionDurationMs` is present, so in-progress or unmeasured spawning calls still link to their child session.
- Tool names known to produce non-child-session tasks (`run_shell_command`, `shell`, `bash`, `monitor`) are excluded before any subagent lookup.
- Sessions or pages with no candidate `taskId` make **zero extra network requests** — `listAgentTrace` and `tasks.get` are not called.
- When candidate links exist:
  1. Walk `provider.diagnostics.listAgentTrace` (up to `AGENT_TRACE_PAGE_BUDGET = 2` pages, `limit = 50` per page, with a cursor-progress guard) until all candidate `taskId`s are seen or exhausted; tasks already reported by trace (including unattached `childSessionId: null` or invalid self-references) are marked seen so they are not re-queried via `tasks.get`.
  2. For remaining unresolved links appearing before `MAX_SUBAGENT_CHILDREN_PER_PAGE = 12` trace-resolved children are already guaranteed, fall back to bounded `provider.tasks.get(parentSessionId, taskId)` calls (up to `TASK_LOOKUP_BUDGET = 12`, concurrency `4`), accepting only `kind === 'child_agent' | 'workflow'` with a non-empty `childSessionId !== parentSessionId`.
- Distinct resolved `childSessionId`s are capped at `MAX_SUBAGENT_CHILDREN_PER_PAGE = 12` (first spawning call wins on duplicate `childSessionId`, and `childSessionId === parentSessionId` is rejected).
- **Cross-page deduplication**: `createManagedTrajectoryTranscriptClient` tracks already-projected `(parentCallId, childSessionId)` sets per `olderCursor` (reset on latest-page reload), so a spawning tool call straddling two transcript pages (`tool_requested` on an older page, `tool_completed` on a newer page) projects its child session exactly once without duplicating requests, tools, or text.

### 2. Bounded Child Projection (`managed-trajectory-subagents.ts`)

For each resolved child (worker pool concurrency `SUBAGENT_FETCH_CONCURRENCY = 4`, respecting caller `AbortSignal`):

- Fetch `provider.getTranscript(childSessionId, { limit: 100 })` and (when `modelStats` is enabled) `readManagedTrajectoryStats(provider, childSessionId)` in parallel; if child tool calls exist and `toolTiming` is enabled, fetch `readToolTimings(provider, childSessionId, ..., pageBudget = 2)`.
- Any failure on `listAgentTrace`, `tasks.get`, or an individual child read degrades cleanly without failing the parent trajectory page.
- Stamp `_meta.subagentType = label` on the **parent** spawning tool frame (`tool_call` / `tool_call_update`) so the parent tool receives `UsersIcon` and the `Subagent` inspector row, while child tool rows omit `subagentType` so `read_file`, `edit`, and `run_shell_command` keep their own icons.
- Label sanitization trims whitespace, strips `#` (preventing `promptId` delimiter collisions), caps length at 48 characters, falls back to `'workflow'` or `'subagent'`, and removes `-` if a hyphen suffix of `${label}-${parentCallId}` would collide with another `parentCallId` on the same page so `resolveParentToolCallId` is mathematically unambiguous.
- Project child transcript events with `_meta.parentToolCallId = parentCallId`:
  - **Omit** `'accepted'` and `'user_shell'` so child prompts never open synthetic top-level turns in the parent trajectory (`sdk-protocol` ignores `parentToolCallId` on `user` blocks).
  - **Keep** `assistant_delta`, `assistant_thought`, `context_compacted`, and `tool_requested` / `tool_started` / `tool_completed`.
  - Scope child `transcriptIdentity` (`managed-child:${encodeURIComponent(childSessionId)}:${encodeURIComponent(rawItemId)}`) and child `toolCallId` (`${encodeURIComponent(childSessionId)}/${encodeURIComponent(rawCallId)}`) deterministically so child blocks can never collide with parent blocks or across pages when older parent pages are prepended.
- Project child model request timing frames from `stats.statistics.recent[]` (`source === 'main'`):
  - Emit `kind: 'request'` timing frames stamped with `subagentId = `${label}-${parentCallId}``and a scoped`qwen.session.recordId`.
  - Anchor chronologically against child transcript frames (or at the start of the child slice when the child emitted no transcript blocks, such as an immediate failed request).
  - **Never** emit `singleRequestUsageFrame` for child requests so child tokens cannot pollute parent main-request rows.
- Project child tool timing frames immediately after each child tool's last frame with `callId = scopedCallId`, `subagentId`, and `#`-safe `promptId`.
- Splice each child's projected frames into the parent event list immediately after the parent tool call's last frame (`order: 2`, right after the parent tool's own timing frame at `order: 1`).

### 3. Shared Trajectory & Detail Adjustments

- **`buildTrajectory.ts`**: `addToolTiming` checks `timing.subagentId ?? subagentIdFromPromptId(timing.promptId)` (matching `addRequest`), allowing subagent tool timing attribution even when `parentCallId` contains `#`.
- **`summarizeTrajectory.ts`**: Track optional `subagentRequestCount` and `subagentRequestFailures` only when `depth > 0` rows exist, so `applyTrajectorySummarySupplement` compares authoritative main-session request counts against main-session rows (rather than main + subagent) and preserves projected subagent counts/failures when merging.
- **`managed-tool-details.ts` & `ManagedTrajectoryView.tsx`**: Maintain a per-`(provider, sessionId)` `Map<scopedItemId, { sessionId, itemId }>` (capped at 2,000 entries) fed by `onChildToolTargets`. `managedToolDetailsLoader` resolves child tool targets to `reader.get(childSessionId, rawItemId, ...)` so clicking any `depth = 1` child tool row loads its persisted input, output, diff, and shell result on demand.

## Constraints and Non-Goals

- **Two-level depth (`depth = 0` / `depth = 1`).** Managed hosted runtime already enforces `childDepth === 0` for child sessions (`docs/design/2026-10-09-managed-workflow-child-kind.md`), and `TrajectoryPanel` is two-level (`0` main, `1` subagent). Recursive grandchild fetching is explicitly out of scope.
- **No live child SSE multiplexing.** Live child internal events are not subscribed separately; child activity appears on initial load, manual refresh, and parent turn settlement (`onTurnSettled`), matching `user_shell` and `context_compacted`.
- **Single latest transcript page per child (`limit = 100`).** Full pagination of a child session remains available by opening the child session directly.
- **No changes to backend APIs, OpenAPI schemas, database tables, or `ManagedTrajectoryCapabilities` shape.**

## Acceptance Criteria

1. A parent Managed session with no child-session `taskId`s makes zero calls to `listAgentTrace`, `tasks.get`, or child session endpoints.
2. A parent Managed session whose `agent` or `workflow` tool call has a `taskId` resolves the child session, stamps `subagentType` on the parent tool, and projects child requests (`depth = 1`, Lane 2), child tools (`depth = 1`, scoped `toolCallId`), and child assistant/thought messages (`depth = 1`) nested under the parent tool.
3. The parent spawning tool shows `subagentSummary` (`requests`, `tools`, `requestMs`) rolled up from child request and tool timing frames; child `accepted` prompts never open bogus top-level turns; child tokens never contaminate parent request rows.
4. Colliding raw `toolCallId`s between parent and child (or across two children) never merge or corrupt blocks, including across "Load older" pagination.
5. Clicking a `depth = 1` child tool row in `TrajectoryPanel` fetches tool details from `childSessionId` + raw `itemId` and renders its real input/output/diff.
6. When main-session `recent[]` is truncated and subagent requests are also projected, `applyTrajectorySummarySupplement` preserves both the authoritative main-session request count/duration and the projected subagent request count/failures.
7. Missing or failing `listAgentTrace`, `tasks.get`, or child session reads degrade cleanly without breaking parent trajectory rendering.
