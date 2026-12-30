# Auto Approval CLI UI

[简体中文](auto-approval-cli-ui.zh-CN.md)

## Status

Proposed for the S3 CLI slice. The shared `AutoApprovalSnapshot` lifecycle already exists in core and is available on `ToolCall`; this change is limited to the CLI UI projection and rendering.

## Problem statement

AUTO approval decisions are already published as explicit snapshots, but the OpenTUI CLI tool transcript currently drops them before rendering. Users therefore cannot distinguish an AUTO review that is still running from a manual confirmation, and they cannot see whether the completed AUTO decision was approved, blocked, a fallback to human review, or cancelled. Existing tool execution glyphs and results are intentionally independent of approval decisions and must remain so.

## Current state

- `ToolCall.autoApproval` contains the lifecycle snapshot, including `source`, `result`, optional `durationMs`, and `stages` for `fast`, `thinking`, and `main` classifier work.
- `InteractiveModToolScheduler.onToolCallsUpdate` receives the snapshot but OpenTUI only emits tool description, confirmation, queue, result, and execution events.
- `LiveToolItem`, the local stream event union, and the CLI tool display type do not retain the snapshot.
- Tool-card status currently describes confirmation or execution; it must not be reused to infer AUTO approval.
- The CLI already calls the user-facing mode `Auto mode`; no `Classifier Approval` terminology should be introduced.

## Goals

1. Render an explicit, compact Auto approval status on CLI tool cards without exposing classifier reasoning, tool parameters, raw errors, or chain-of-thought.
2. Show `reviewing` only after the review has been visible for approximately 500 ms, with the current stage distinguished as `fast`, `thinking`, or `main`.
3. Show terminal Auto outcomes as `approved`, `blocked`, `fallback`, or `cancelled`, together with source and duration when available.
4. Show a real model name and token counts only when those values are present in the snapshot; never synthesize missing values as zero or infer them from another result.
5. Preserve legacy calls, non-Auto calls, manual confirmation behavior, execution results, incremental output, replacement by call id, cancellation, and narrow terminal layouts.
6. Avoid repeating the Auto entry notice on every render.

## Scope boundaries

### In scope

- `packages/cli/src/ui/**` production code, including OpenTUI event projection, live history folding, tool-card rendering, local CLI types, and existing Auto-mode localization if needed.
- Collocated CLI tests for projection, state mapping, rendering, localization, and compatibility.
- This design document and the `.qwen/e2e-tests/auto-approval-cli-ui.md` test plan.

### Out of scope

- Core approval lifecycle or classifier behavior.
- `packages/sdk-protocol/**`, Web Shell, ACP protocol contracts, statistics, or persisted core schema changes.
- Displaying classifier prompts, model reasoning, classifier raw reason text, tool arguments, or raw execution errors as Auto details.
- Changing approval policy or the meaning of `fallback`.

## Proposed solution

### Safe snapshot projection

Add an optional UI-only `autoApproval` field using the existing core `AutoApprovalSnapshot` type. The live scheduler callback emits an `auto-approval` neutral event whenever a call carries a snapshot. The event includes only the existing safe snapshot fields; no request arguments, user prompt, reasoning, or raw error is attached.

The local `IndividualToolCallDisplay` and `tool_group` path also carry the optional snapshot so an already-produced tool history item can be projected consistently. Old history items omit the field and remain unchanged. Canonical history projection emits the event only when the optional field exists.

### Incremental folding

`LiveToolItem` stores the latest snapshot. Folding an `auto-approval` event finds the last tool card for the same call id and replaces the snapshot with the newest value. Unknown call ids are ignored. Repeated snapshots are idempotent at the rendered state level and do not create extra cards or notifications. A missing snapshot never changes the approval or execution state.

### Display mapping

Introduce pure CLI UI helpers that map a snapshot to a safe display model:

- `reviewing` is eligible for display only after the snapshot has remained in review for about 500 ms; its label includes `Auto · reviewing` and the current stage.
- A terminal result uses the exact explicit result: `approved`, `blocked`, `fallback`, or `cancelled`.
- The source is rendered as a compact safe label such as `classifier`, `fast path`, `destructive guard`, `policy`, or `allow rule`; unknown future source values use a neutral `source` label rather than leaking raw internals.
- Stage rows show `fast`, `thinking`, and `main` only. A stage with no model or token field omits that field. Unknown or missing token values are omitted; a real zero remains visible as `0`.
- Duration is shown only when present and is formatted using the existing CLI duration conventions.
- The mapping never reads `tool-end.success`, `tool-end.summary`, confirmation resolution, tool output, args, or error text to create an Auto status.

### Tool-card layout

The Auto detail is an additional compact status row beneath the tool header and before tool output when it is available. It shares the existing card indentation and width budget, truncating safely on narrow terminals. Existing tool glyphs, descriptions, args setting, result body, and confirmation arrow remain unchanged. The Auto row is not shown for calls without `autoApproval`.

### Entry notice

Keep the current `Auto mode` user-facing wording and the existing mount/transition guard. The notice is emitted only when entering Auto from another mode, or once at mount when the session starts in Auto; rerenders and re-projections do not emit it again.

## Design decisions and rationale

| Decision                                                | Rationale                                                                                                                           |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Consume the explicit snapshot, not tool execution state | Approval and execution have different lifecycles; coupling them would mislabel failed approved tools and successful non-Auto tools. |
| Keep the snapshot optional throughout the CLI           | Older history and non-Auto calls do not have a snapshot and must preserve their current rendering.                                  |
| Replace the snapshot by call id                         | Core publishes incremental snapshots for the same review; appending would duplicate one tool call and show stale stages.            |
| Use a delayed reviewing label                           | Fast-path updates should not add distracting transient UI; a review lasting longer than the threshold remains observable.           |
| Omit absent model/token values                          | Missing metadata has semantic meaning and must not be presented as fabricated zero or an inferred model.                            |
| Render one compact row                                  | The tool card is already width- and height-budgeted; a compact row preserves narrow-screen behavior without a new panel or modal.   |
| Keep Auto terminology user-facing                       | `Auto` describes the mode and automatic approval behavior; `Classifier Approval` is an implementation term and is not user-facing.  |

## Constraints and risks

- The core snapshot type may gain new source or stage values. The UI must degrade to neutral labels and continue rendering without exposing raw internals.
- A live snapshot can arrive before the corresponding tool card. The event must be safely ignored or applied when the card exists; later tool-start/description events must not lose a retained snapshot for the same id.
- A tool call id can be reused across separate history batches. Existing render ids and canonical-history boundaries must continue to keep those cards separate.
- The 500 ms decision is UI presentation only; it must not delay approval or execution.
- OpenTUI rendering tests require the existing native surface mocks and must preserve current terminal width measurements.

## Files affected

Expected production files:

- `packages/cli/src/ui/types.ts`
- `packages/cli/src/ui/hooks/useReactToolScheduler.ts`
- `packages/cli/src/ui/opentui/event-adapter.ts`
- `packages/cli/src/ui/opentui/live-session.ts`
- `packages/cli/src/ui/opentui/live-session-model.ts`
- `packages/cli/src/ui/opentui/item-projection.ts`
- `packages/cli/src/ui/opentui/messages.tsx`
- `packages/cli/src/ui/opentui/transcript-view.tsx`
- `packages/cli/src/i18n/**` only if the existing Auto entry wording needs a localized key adjustment.

Expected test files are the collocated tests for the files above, primarily `live-session.test.ts`, `live-session-model.test.ts`, `messages.test.tsx`, `transcript-view.test.tsx`, `item-projection.test.ts`, `useReactToolScheduler.test.tsx`, and any focused localization test.

## Validation plan

1. Dry-run the baseline with the globally installed `qwen` CLI in an isolated HOME/runtime using the existing Auto approval E2E harness where available; record that current tool cards do not expose the S1 snapshot lifecycle.
2. Run focused CLI unit tests for event projection, folding, pure display mapping, tool-card rendering, localization, old-data compatibility, replacement, cancellation, and narrow widths.
3. Run `npm run build`, `npm run typecheck`, and the affected-package formatting/lint checks required by the repository.
4. Run the completed E2E plan against the local bundled CLI where the environment supports the Auto model fixture.
5. Read the complete diff twice in open-ended self-audit passes, rerun affected checks after any fix, and perform a focused code review before committing.

## Acceptance criteria

- A long-running Auto review displays `Auto · reviewing` and the current `fast`, `thinking`, or `main` stage only after the presentation threshold.
- Terminal snapshots render explicit `approved`, `blocked`, `fallback`, or `cancelled` labels with safe source and available duration; `fallback` is not rendered as rejection.
- Real model and token metadata appears only when supplied; unknown tokens are hidden and `0` remains visible.
- Snapshot updates for one call replace the prior row state; duplicate notifications do not duplicate cards; cancellation stays explicit.
- Missing/legacy snapshots, ordinary manual confirmations, and non-Auto tool calls have the previous output.
- No Auto row contains chain-of-thought, request parameters, raw classifier reasons, or raw execution errors.
- Narrow-width rendering remains bounded and does not alter tool result rendering.
- Auto entry notices are not repeated on rerender.
- Focused tests, build, typecheck, formatting/lint, E2E checks where runnable, and self-audit complete with results recorded in the final response.

## Open questions

None for this slice. If the core snapshot adds new fields later, the CLI should first preserve the optional safe projection and add a follow-up design only when a new user-visible behavior is requested.
