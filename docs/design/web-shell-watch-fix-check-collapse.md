# Web Shell Watch and Fix Conversation Display Optimization (S3): Collapsing Consecutive Unchanged Watch Checks

[English](web-shell-watch-fix-check-collapse.md) | [简体中文](web-shell-watch-fix-check-collapse.zh-CN.md)

Status: Implemented (slice S3). Static transcript exports keep the original records for S1–S3.

Date: 2026-12-17

## Problem Statement

Long-running `/autofix-pr` watches run periodic automatic check turns inside a session. When a PR stays quiet (for example while CI checks are still pending across multiple ticks), each automatic tick adds a full turn to the Web Shell conversation — user trigger row, tool call/turn-collapse row, and optional assistant acknowledgement. Over dozens of minutes, repeated no-change checks bury meaningful PR events, fix rounds, user prompts, and human-action notices.

Existing Web Shell background-round collapsing (`background_round_collapse`) does not cover these checks for two verified reasons:

1. `background_round_collapse` operates inside a single turn on `background_notification_turn_started` segments, whereas each scheduled `/autofix-pr` watch tick starts its own top-level `user` turn (`source: 'cron' | 'loop'`).
2. `autofix_pr` is explicitly excluded from the generic read-only background-round tool allowlist because `autofix_pr` also executes mutating commands (`prepare`, `push`, `reply`, `rerun`, `round-finish`, `sync --discard`, `stop`, etc.).

## Verified End-to-End Data Sources

Before designing display collapsing, the real trigger, tool result, persistence, and replay paths were verified in source code and live session transcripts:

1. **Automatic trigger identity (live and replay):**
   - `packages/cli/src/commands/autofix-pr/schedule.ts` and `packages/cli/src/serve/routes/pr-link-lifecycle.ts` schedule watch prompts formatted as `Run /autofix-pr tick <owner>/<repo>#<pr>...`. When wrapped by `packages/core/src/services/cron-gate.ts` (`buildGatedFirePrompt`), the first line preserves that exact tick prompt before `\n\nGate output. ...`.
   - Live delivery (`packages/cli/src/acp-integration/session/Session.ts`) emits `_meta.source = 'cron'` (or `'loop'`). Persisted records store `type: 'user', subtype: 'cron'` for cron-triggered fires (`chatRecordingService` normalizes the persisted supertype to `cron`).
   - Replay (`packages/acp-bridge/src/transcript-replay.ts`) re-emits `_meta.source = 'cron'`; `packages/web-shell/client/adapters/transcriptToMessages.ts` preserves `message.source` on `DaemonUserMessage`, and `isAutomaticTriggerSource` accepts both `cron` and `loop`.
2. **Structured tool result (live and replay):**
   - `packages/core/src/tools/autofix-pr.ts` returns the helper's exact JSON stdout as both `llmContent` and `returnDisplay`.
   - Live ACP (`tool-call-emitter.ts`) sets `rawOutput: resultDisplay`. Persistence stores `toolCallResult.resultDisplay`. Replay (`transcript-replay.ts`) emits `rawOutput: resultDisplay`, and `transcriptToMessages.ts` keeps `tool.rawOutput` (as well as unwrapping deferred `tool_call` wrappers for `autofix_pr`).
   - Primary check helper `round-begin` (`packages/cli/src/commands/autofix-pr/round.ts`) emits a structured `RoundBeginOutcome` JSON object containing `action`, `pr`, `repo`, `host`, `headSha`, `synced`, `moved`, `autoDiscarded`, `dropped`, `unpushed`, `abandonedFix`, `proactiveAuditDue`, `baseBehind`, `lagging`, `truncated`, `eventsOmitted`, `eventCount`, `eventTypes`, `events`, `ciLogs`, `ciNoiseHints`, `preparedHere`, and `autoCompressRecommended`.
   - Standalone fallback helper `snapshot` (`packages/cli/src/commands/autofix-pr/snapshot.ts`) emits `SnapshotSummary` (`action`, `url`, `headSha`, `lagging`, `baseBehind`, `truncated`, `events`, `eventTypes`), optionally preceded by `sync` (`packages/cli/src/commands/autofix-pr/sync.ts`: `synced`, `moved`, `dropped`, `discardedChanges`, `unpushed`, `abandonedFix`, `timedOut`).
3. **Pre-collapse inspection requirement in `MessageList.tsx`:**
   - `applyTurnCollapse` runs on completed turns before `applyBackgroundRoundCollapse` and replaces hidden intermediate steps (including `tool_group` messages) with a `turn_collapse` summary item that does not retain tool arguments or `rawOutput`.
   - Consequently, S3 must inspect pre-collapse `displayItems` as the authoritative source of truth and map qualifying turns onto strictly contiguous slices of post-turn-collapse items.

## Goals

- Merge consecutive completed, verified no-change automatic Watch and Fix check turns for the **same PR** into a single compact summary row displaying the PR number, unchanged check count, and optional elapsed time span.
- Allow expanding the summary row (via click or keyboard `Enter`/`Space`) to inspect all original turns verbatim in place, and collapsing it back again.
- Automatically expand a collapsed group when locating or scrolling to a message, tool call, or persisted record inside it, or when older-history pagination would swallow the viewport's scroll anchor.
- Support all five Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with proper pluralization and zero simplified-only glyphs in `zh-TW`.
- Keep the collapse implementation strictly in the presentation layer: do not alter stored transcripts, model context, or tool renderers. Integrated transcript-export gating in `UserMessage` / `ToolGroup` belongs to sibling S1/S2 summaries, not to S3 collapse logic.

## Scope Boundaries and Non-Goals

- **In scope:** `MessageList.tsx` minimal integration, dedicated Watch and Fix check collapse logic module, dedicated single-line row component, dedicated five-language i18n module + catalog wiring, bilingual design documentation, and targeted unit/DOM/i18n tests. Transcript-export stubs and gating needed by the integrated S1/S2/S3 bundles are also in scope.
- **Out of scope:**
  - Do not add S3 collapse logic to `UserMessage.tsx`, `ToolGroup.tsx`, or other tool renderers (S1/S2 own their own summaries and transcript gating there).
  - Do not add a persistent Watch status card or multi-line stats summary.
  - Do not alter backend routes, tool schemas, JSONL persistence, or model context.
  - Do not touch the running local daemon; repository-wide verification and joint E2E belong to the integrated PR #21015, not to the S3 collapse logic.

## Proposed Solution

### 1. Fail-Closed Turn Classification (`watch-fix-check-collapse.ts`)

A turn `[turnStartIdx, turnEndIdx)` in pre-collapse `displayItems` qualifies as a completed no-change automatic Watch and Fix check **only when every invariant below holds**:

1. **Completed, unclipped turn:**
   - If `isResponding === true`, the final turn in `displayItems` is never eligible.
   - Turns in `excludedTurnIds` (pagination edge turns, pagination-split expanded turns, or a hidden first user message) are never eligible.
2. **Verified automatic Watch and Fix trigger:**
   - Turn head is a `user` message with `isAutomaticTriggerSource(message.source)` (`'cron' | 'loop'`).
   - No `images`, `files`, `sentFrom`, or `agentMessage` metadata.
   - The first non-empty line matches `^\s*(?:Run\s+)?\/autofix-pr\s+tick(?:\s|$)/i` and does not include `--audit`.
3. **Allowed message roles only:**
   - Every item in the turn body must be a `message` with role `thinking`, `tool_group`, or `assistant`.
   - Any `parallel_agents`, `turn_outputs`, `background_round_collapse`, `system` (errors, notices, cancellations, mid-turn injections, compression notices, background notifications), `plan`, `user_shell`, `btw`, or `insight_*` item disqualifies the turn.
   - No `thinking` or `assistant` item (or compact `tool_group.thoughts` entry) may be streaming (`isStreaming === true`), scoped to a subagent (`parentToolCallId`), carry `reportedArtifacts`, `agentMessage`, `branchRecordId`, or `source === 'slash_command'`.
   - Only structured results prove inactivity. Assistant narration before the first verified check is hidden with the verified turn. Every non-empty assistant reply after the first verified check (including between multiple checks and as the final answer) must be a recognized short CI-pending or no-change acknowledgement; otherwise keep the whole turn visible.
4. **Strict tool allowlist and completion checks:**
   - Every tool call in the turn must have `status === 'completed'`, `wasCancelled !== true`, no pending approval (`pendingApprovalCallId`), no `backgroundResultPending`, `executionMode !== 'background'`, no `parentToolCallId`, no `subTools`, and no `subContent`. A managed `tool.toolResult` may fold only when it is successful, fully captured (not `partial`/`unavailable`), and `committed`; any warning badge the collapsed row would otherwise show disqualifies the turn.
   - Deferred `tool_call` wrappers targeting `autofix_pr` are unwrapped using the same `{ name, arguments }` contract as `transcriptToMessages.ts`.
   - Only these tool invocations are permitted:
     - `autofix_pr` with `command: 'round-begin'` (and `discard !== true`)
     - `autofix_pr` with `command: 'snapshot'`
     - `autofix_pr` with `command: 'sync'` (and `discard !== true`, only alongside a verified `round-begin` or `snapshot` check)
     - `tool_search` strictly querying `autofix_pr` (never sufficient by itself)
   - Any other tool or `autofix_pr` command (`prepare`, `schedule`, `push`, `reply`, `rerun`, `round-finish`, `fix-start`, `ci-log`, `stop`, `status`, `run_shell_command`, `read_file`, `write_file`, `edit`, `agent`, `cron_*`, etc.) disqualifies the turn.
5. **Verified structured no-change payload:**
   - At least one `round-begin` or `snapshot` call must yield a valid structured JSON object (from `tool.rawOutput`, or a single JSON text content block only when `rawOutput === undefined`). Truncated, missing, or non-JSON outputs fail closed.
   - `round-begin` requires:
     - `action === 'wait'`, no `refused`, no `reason`, no `syncAction`
     - `synced === true`, `moved === false`, `autoDiscarded !== true`, no positive `dropped`/`unpushed`, no `abandonedFix`, `resyncAttempts <= 1`
     - `proactiveAuditDue !== true`, `lagging !== true`, `baseBehind !== true`, `preparedHere !== false`, `autoCompressRecommended?.recommended !== true`
     - empty `truncated`, zero `eventsOmitted`, empty `ciLogs`, empty `ciNoiseHints`
     - valid integer `eventCount >= 0`, `events.length === eventCount`, and every entry in both `eventTypes` and `events` strictly equal to `'ci_pending'` (rejecting `untrusted_comment`, `head_moved_externally`, `ci_failed`, `review_thread`, `review`, `issue_comment`, `conflict`, `merged`, `closed`, `abandoned_fix`, and any unknown future event type)
     - canonical PR identity from `host`, `repo` (`owner/repo`), `pr` (positive integer), and non-empty `headSha`, cross-checked against tool `args.pr` and any PR target named in the tick prompt.
   - Standalone `snapshot` requires equivalent strict `action === 'wait'` checks (`truncated: []`, `lagging !== true`, `baseBehind !== true`, non-empty `headSha`, `eventTypes` strictly `['ci_pending']` or empty with `events === 0`, canonical PR identity parsed from `url` and cross-checked with `args.pr`/tick prompt).
   - Standalone `sync` requires `synced === true`, `moved === false`, no `action`/`reason`/`abandonedFix`, zero `dropped`/`unpushed`, `discardedChanges !== true`, `timedOut !== true`, matching PR number.

### 2. Cross-Turn Merging and Presentation (`MessageList.tsx` + `WatchFixCheckCollapseRow.tsx`)

- `applyWatchFixCheckCollapse` maps qualifying turns from pre-collapse `displayItems` onto post-`applyBackgroundRoundCollapse` `items` by turn-start `user` message ID, double-checking that each post-collapse slice contains only the turn's `user` row plus non-live `turn_collapse` / `thinking` / `tool_group` / `assistant` items and that consecutive turns are strictly adjacent with no intervening items.
- Runs of **2 or more** consecutive qualifying turns sharing the exact same canonical `prKey` (`host/repo#pr`) and `headSha` collapse into one `watch_fix_check_collapse` `DisplayItem`. Single checks remain uncollapsed.
- `WatchFixCheckCollapseRow` reuses `TurnCollapseRow.module.css`'s `.backgroundRoundRow` styling (single compact line on desktop, 44px touch target on mobile coarse pointers) showing chevron, localized `PR #<n> · <count> unchanged watch checks`, and optional elapsed duration.
- Expanding renders the toggle row in expanded state followed by all original turns verbatim. Override state tracks every turn ID in the run so appending newer ticks or prepending older history preserves the user's expand/collapse choice, and resets on session switch or `/clear`.
- Collapsing is disabled whenever `collapseCompletedTurns` is false (including static HTML export) or when message deletion mode (`deletion.active`) is active.
- `scrollToMessage` and pending-scroll retry expand the outer watch-fix run and the target's inner collapsed turn together. Older-history anchoring expands the outer run through `expandForAnchor`; the existing turn-anchor pass then reveals an inner collapsed turn on the next layout pass.

## Design Decisions and Rationale

- **Require structured `autofix_pr` JSON instead of assistant text or tool success:** Tool completion alone is true for `action: 'fix'`, `action: 'stop'`, `moved: true`, and `untrusted_comment` rounds; assistant text is unreliable and may be empty on silent wait turns. Inspecting the real JSON payload guarantees zero false positives.
- **Allow only `'ci_pending'` inside `action: 'wait'` events:** Verified real transcripts show quiet wait streaks carry `eventTypes: ["ci_pending"]` while CI runs, or `[]` when idle. Every other event type (`untrusted_comment`, `head_moved_externally`, etc.) represents external activity the user should see.
- **Extract logic, row component, and 5-locale strings into sibling modules:** `MessageList.tsx` (>7,300 lines) and the main i18n catalogs are subject to the repository's oversized production file ratchet (`<= +30` net lines). Keeping integration minimal stays safely inside the ratchet and keeps the logic independently testable.
- **Zero daemon runtime imports:** `MessageList.tsx` is shared with the managed-host and transcript bundles, which must stay daemon-free.

## Constraints and Risks

- **Oversized file size ratchet:** Net line additions in `MessageList.tsx` and oversized i18n files must remain strictly `<= +30`.
- **Managed-host `safeToolProjection` / truncated outputs:** When `rawOutput` is omitted or truncated to a non-JSON preview, turns fail closed and remain visible rather than guessing.
- **Historical standalone shell fallback:** Older sessions that ran `autofix-pr` via `run_shell_command` instead of the `autofix_pr` tool intentionally do not collapse because shell stdout is not a reliable watch-tool contract.

## Validation Plan

1. Unit tests (`watch-fix-check-collapse.test.ts`):
   - Real-world `round-begin` `action: 'wait'` streaks (empty events, `ci_pending`, silent turns, pre-tool narration plus a short final acknowledgement, deferred `tool_call` wrapper, `tool_search` + `round-begin`, standalone `sync` + `snapshot`).
   - Strict negative tests ensuring fail-closed behavior for: user-authored messages, non-watch cron prompts, gate-failure notices, `--audit` ticks, missing/truncated/invalid `rawOutput`, `action: 'fix' | 'stop' | 'resync' | 'budget' | 'blocked' | 'skip'`, `moved: true`, `autoDiscarded: true`, `dropped > 0`, `unpushed > 0`, `abandonedFix`, `proactiveAuditDue`, `lagging`, `baseBehind`, `preparedHere: false`, `autoCompressRecommended.recommended: true`, `truncated`, `eventsOmitted`, `ciLogs`, `untrusted_comment` / `head_moved_externally`, different PR numbers / repos / hosts / `headSha`, intervening user/system/error/plan/btw/turn_outputs/parallel_agents messages, extra tools (`run_shell_command`, `edit`, `autofix_pr push`), pending approval, failed/cancelled/in-progress tools, streaming/responding tail turn, pagination-excluded turns, single check (`count = 1`), and deletion mode disabled.
2. Component & `MessageList` DOM tests (`MessageList.watch-fix-check-collapse.dom.test.tsx`):
   - Collapsing consecutive completed checks into one row (both with and without `applyTurnCollapse` hiding the inner `tool_group`).
   - Expanding via click and keyboard to restore all original turns, then collapsing again.
   - Preserving user messages, errors, mutations, and active streaming turns.
   - `scrollToMessage` auto-expanding both outer watch-fix collapse and inner turn collapse.
   - Disabling collapse in deletion mode, resetting overrides on session switch, and restoring an expanded group from session-reading folds.
3. Five-locale parity tests (`watch-fix-check-messages.test.tsx`):
   - Exact key parity across `en`, `zh-CN`, `zh-TW`, `ru`, `ar`, plural forms (EN, RU, AR), non-English translations, and zero `SIMPLIFIED_ONLY_GLYPHS` in `zh-TW`.
4. Repository static checks:
   - `node scripts/ts-file-size-ratchet.mjs` on diff
   - Package typecheck (`tsc --noEmit` in `packages/web-shell`), lint, format, and targeted vitest runs.

## Acceptance Criteria

- Consecutive (`>= 2`) completed, verified unchanged automatic Watch and Fix check turns for the same PR collapse into a single row with PR number and count, and expand on demand to show all original turns unchanged.
- No user message, non-watch message, mutating/non-whitelisted tool call, error/system notice, pending approval, or incomplete/streaming turn is ever collapsed or hidden.
- All five locales render accurate translations with no `zh-TW` simplified-only glyphs.
- S3 collapse logic does not change `UserMessage`, `ToolGroup`, or other tool renderers; those files only carry S1/S2 transcript-export gating in the integrated change.
- Targeted unit/DOM/i18n tests, `ts-file-size-ratchet`, typecheck, and lint pass cleanly.
