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

- **Concrete invocation identity**: every transcript tool call is keyed by its persisted `itemId` when present (falling back to bare `callId` only when absent). Activity entries are paired with concrete invocations only when the match is unique on both sides — matching `callId` (and `toolName` when both sides report it) — and duplicate activity records of the same invocation identity keep the newest measurement. If a `callId` is reused across turns and cannot be matched uniquely, the association is skipped rather than attaching one turn's label, timing, child frames, or summary to another.
- **Cross-page activity binding**: `createManagedTrajectoryTranscriptClient` carries an activity-entry-to-concrete-invocation binding state across transcript page loads (reset on latest-page reload). Every paired activity entry — including spawning calls whose child projection was skipped by the 12-child page cap — is owned by its persisted invocation. When an older transcript page is loaded, activity entries already owned by another invocation are excluded; the bounded activity walk continues to older activity pages until the page's invocations are covered or the budget is exhausted, and an invocation that still cannot be matched uniquely skips association instead of inheriting a newer turn's timing or child task.
- `readToolTimings` in `managed-trajectory.ts` collects `taskLinks: { parentKey, parentCallId, taskId, toolName }[]` from matched `ManagedActivityInvocation` entries **before** checking whether `measurements.executionDurationMs` is present, so in-progress or unmeasured spawning calls still link to their child session.
- Tool names known to produce non-child-session tasks (`run_shell_command`, `shell`, `bash`, `monitor`) are excluded before any subagent lookup.
- Sessions or pages with no candidate `taskId` make **zero extra network requests** — `listAgentTrace` and `tasks.get` are not called.
- When candidate links exist:
  1. Walk `provider.diagnostics.listAgentTrace` (up to `AGENT_TRACE_PAGE_BUDGET = 2` pages, `limit = 50` per page) until all candidate `taskId`s are seen, `hasMore` is false, `nextCursor` is absent, or the 2-page budget is reached; tasks already reported by trace (including unattached `childSessionId: null` or invalid self-references) are marked seen so they are not re-queried via `tasks.get`.
  2. For remaining unresolved links appearing before `MAX_SUBAGENT_CHILDREN_PER_PAGE = 12` trace-resolved children are already guaranteed, fall back to bounded `provider.tasks.get(parentSessionId, taskId)` calls (up to `TASK_LOOKUP_BUDGET = 12`, concurrency `4`), accepting only `kind === 'child_agent' | 'workflow'` with a non-empty `childSessionId !== parentSessionId`.
- Distinct resolved `childSessionId`s are capped at `MAX_SUBAGENT_CHILDREN_PER_PAGE = 12` (first spawning call wins on duplicate `childSessionId`, and `childSessionId === parentSessionId` is rejected).
- **Cross-page deduplication**: `createManagedTrajectoryTranscriptClient` stores per-page `(parentKey, childSessionId)` deltas as an immutable predecessor chain keyed by `olderCursor` (O(P) memory across P pages, reset on latest-page reload), so a spawning tool call straddling two transcript pages (`tool_requested` on an older page, `tool_completed` on a newer page) projects its child session exactly once without duplicating requests, tools, or text, while re-reading an older cursor stays idempotent and a different persisted item in another turn reusing the same raw `callId` remains independent.

### 2. Bounded Child Projection (`managed-trajectory-subagents.ts`)

For each resolved child (worker pool concurrency `SUBAGENT_FETCH_CONCURRENCY = 4`, respecting caller `AbortSignal`):

- Fetch `provider.getTranscript(childSessionId, { limit: 100 })` and (when `modelStats` is enabled) `readManagedTrajectoryStats(provider, childSessionId)` in parallel; if child tool calls exist and `toolTiming` is enabled, fetch `readToolTimings(provider, childSessionId, ..., pageBudget = 2)`.
- Any failure on `listAgentTrace`, `tasks.get`, an individual child read, or an individual child's projection degrades cleanly — dropping only that child's frames while keeping sibling children and the parent trajectory page intact.
- Parent and child tool timing frames and planned-insertion splices share `createManagedToolTimingFrame` and `splicePlannedInsertions` so the `_meta.timing` contract and insertion ordering stay in lockstep.
- Stamp `_meta.subagentType = label` only on the concrete parent spawning invocation's tool frames (`tool_call` / `tool_call_update`), so a different turn reusing the same raw `callId` never receives the label, while child tool rows omit `subagentType` so `read_file`, `edit`, and `run_shell_command` keep their own icons.
- Label sanitization trims whitespace, strips `#` (preventing `promptId` delimiter collisions), caps length at 48 characters, falls back to `'workflow'` or `'subagent'`, and removes `-` if a hyphen suffix of `${label}-${parentCallId}` would collide with another `parentCallId` on the same page, so same-page suffixes of `resolveParentTool` are unambiguous. Call ids that only exist on other loaded pages are not known at projection time; `resolveParentTool` handles those by preferring the current turn and skipping ambiguous candidates (section 3).
- Project child transcript events with `_meta.parentToolCallId = parentCallId`:
  - **Omit** `'accepted'` and `'user_shell'` so child prompts never open synthetic top-level turns in the parent trajectory (`sdk-protocol` ignores `parentToolCallId` on `user` blocks).
  - **Keep** `assistant_delta`, `assistant_thought`, `context_compacted`, and `tool_requested` / `tool_started` / `tool_completed`.
  - Scope child `transcriptIdentity` (`managed-child:item:${encodeURIComponent(childSessionId)}:${encodeURIComponent(rawItemId)}`, with `managed-child:seg:…:${encodeURIComponent(partId)}` for text part segments) and child `toolCallId` (`${encodeURIComponent(childSessionId)}/${encodeURIComponent(rawCallId)}`, adding `~${encodeURIComponent(occurrenceKey)}` when a child reuses a call id across persisted items) deterministically so child blocks can never collide with parent blocks or across pages when older parent pages are prepended.
- Project child model request timing frames from `stats.statistics.recent[]` (`source === 'main'`):
  - Emit `kind: 'request'` timing frames stamped with `subagentId = `${label}-${parentCallId}``and a scoped`qwen.session.recordId`.
  - Anchor chronologically against child transcript frames (or at the start of the child slice when the child emitted no transcript blocks, such as an immediate failed request).
  - **Never** emit `singleRequestUsageFrame` for child requests so child tokens cannot pollute parent main-request rows.
- Project child tool timing frames immediately after each child tool's last frame with `callId = scopedCallId`, `subagentId`, and `#`-safe `promptId`.
- Splice each child's projected frames into the parent event list immediately after the parent tool call's last frame (`order: 1`, right after the parent tool's own timing frame at `order: 0`; parent main-request insertions use `order: 2` and turn phases `order: -1`). Inside the child slice, child tool timing frames use `order: 0` and child request insertions `order: 1`.

### 3. Shared Trajectory & Detail Adjustments

- **`buildTrajectory.ts`**: Current-turn tool lookup resets with each user turn, so a different turn reusing the same raw `callId` resolves its own concrete tool row for labels, timings, child parent references, and summaries while preserving first-writer semantics for repeated call ids within one turn. If no current-turn tool matches a subagent's parent call id (for example, telemetry from a background agent arriving after a new user turn), resolution falls back to the unique matching tool row across the whole window; if that call id is reused ambiguously across the window, association is skipped. The same window-aware lookup is used for delayed depth-1 child tool counting and for tool timing / tool phase frames whose measurement arrives one or more turns after the tool block, so a late frame still measures its own row instead of being dropped. Parent resolution from `<label>-<parentCallId>` tries **every** hyphen suffix against the current turn before any of them may claim an older row, and skips attribution when more than one suffix candidate matches (in either scope), so a label suffix that happens to spell another page's call id cannot capture the child. `addToolTiming` checks `timing.subagentId ?? subagentIdFromPromptId(timing.promptId)` (matching `addRequest`) for `#`-safe parent ids. Subagent tool counts are accumulated from the union of depth-1 child tool blocks and subagent tool timing frames, deduplicated per parent row and child call id, so a child tool without a measured duration is still counted once and keeps an unknown timing rather than reporting `0 tools`.
- **`buildTrajectoryLayout.ts`**: Unresolved parent hints are emitted only when a row has depth > 0 without a parent reference, or when its parent reference is missing, ambiguous, or cyclic. A child whose parent tool resolves uniquely is not marked unresolved merely because the turn has no main request row to collapse under.
- **`summarizeTrajectory.ts`**: Track optional `subagentRequestCount` and `subagentRequestFailures` only when `depth > 0` rows exist, so `applyTrajectorySummarySupplement` compares authoritative main-session request counts against main-session rows (rather than main + subagent) and preserves projected subagent counts/failures when merging.
- **`managed-tool-details.ts` & `ManagedTrajectoryView.tsx`**: `managedToolDetailsLoader` decodes the child session and raw `itemId` directly from the row's persisted scoped segment identity (`managed-child:item:<session>:<item>`), avoiding any window-size-bounded target map. Clicking any `depth = 1` child tool row loads its persisted input, output, diff, and shell result on demand; a malformed synthetic `managed-child:` id returns empty without ever querying the parent session.

## Constraints and Non-Goals

- **Two-level depth (`depth = 0` / `depth = 1`).** Managed hosted runtime already enforces `childDepth === 0` for child sessions (`docs/design/2026-10-09-managed-workflow-child-kind.md`), and `TrajectoryPanel` is two-level (`0` main, `1` subagent). Recursive grandchild fetching is explicitly out of scope.
- **No live child SSE multiplexing.** Live child internal events are not subscribed separately; child activity appears on initial load, manual refresh, and parent turn settlement (`onTurnSettled`), matching `user_shell` and `context_compacted`.
- **Single latest transcript page per child (`limit = 100`).** Full pagination of a child session remains available by opening the child session directly.
- **No changes to backend APIs, OpenAPI schemas, database tables, or `ManagedTrajectoryCapabilities` shape.**

## Acceptance Criteria

1. A parent Managed session with no child-session `taskId`s makes zero calls to `listAgentTrace`, `tasks.get`, or child session endpoints.
2. A parent Managed session whose `agent` or `workflow` tool call has a `taskId` resolves the child session, stamps `subagentType` on the parent tool, and projects child requests (`depth = 1`, Lane 2), child tools (`depth = 1`, scoped `toolCallId`), and child assistant/thought messages (`depth = 1`) nested under the parent tool.
3. The parent spawning tool shows `subagentSummary` (`requests`, `tools`, `requestMs`) rolled up from child model requests and the deduplicated union of depth-1 child tool blocks and child tool timing frames; each child tool call is counted once even without a measured duration; child `accepted` prompts never open bogus top-level turns; child tokens never contaminate parent request rows.
4. Colliding raw `toolCallId`s between parent and child, across two children, or across turns (same page or across pages, including paginated activity entries and capped child projections) never merge or corrupt blocks, summaries, labels, timings, or child attribution; ambiguous reused call ids skip association instead of misattributing.
5. Clicking a `depth = 1` child tool row in `TrajectoryPanel` fetches tool details from `childSessionId` + raw `itemId` by decoding the row's scoped segment identity (regardless of how many pages are loaded), and malformed synthetic ids never query the parent session.
6. When main-session `recent[]` is truncated and subagent requests are also projected, `applyTrajectorySummarySupplement` preserves both the authoritative main-session request count/duration and the projected subagent request count/failures.
7. Missing or failing `listAgentTrace`, `tasks.get`, or child session reads degrade cleanly without breaking parent trajectory rendering.
8. A child row whose parent tool resolves uniquely is not marked "Parent call not located" when the turn has no main request row (for example when parent statistics fail); missing, ambiguous, cyclic, or parentless depth > 0 references still surface the hint.
9. Background subagent request/tool telemetry arriving after a later user turn still attributes to the unique spawning tool call in an earlier turn (requests, tools, requestMs, child parent refs), while a reused call id that is ambiguous across the window is skipped. A tool timing or tool phase frame arriving further turns after its tool block still measures that row, and a label suffix spelling another page's call id never captures the child: the current-turn parent wins, and several matching suffix candidates skip attribution.
