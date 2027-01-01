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

- OpenTUI event projection and live history folding, Ink scheduler projection, shared display mapping, and both renderers' tool cards and tests.
- Localized labels from the shared i18n catalogs. The CLI neither persists snapshots nor reconstructs reviews on resume.

### Out of scope

- Core approval lifecycle or classifier behavior.
- `packages/sdk-protocol/**`, Web Shell, ACP protocol contracts, statistics, or persisted core schema changes.
- Displaying classifier prompts, model reasoning, classifier raw reason text, tool arguments, or raw execution errors as Auto details.
- Changing approval policy or the meaning of `fallback`.

## Proposed solution

### Safe snapshot projection

Add an optional UI-only `autoApproval` field using the existing core `AutoApprovalSnapshot` type. The live scheduler callback emits an `auto-approval` neutral event whenever a call carries a snapshot. The event includes only the existing safe snapshot fields; no request arguments, user prompt, reasoning, or raw error is attached.

Ink's `useReactToolScheduler` passes the optional snapshot to `IndividualToolCallDisplay`; that display item is also the canonical `tool-history` snapshot ingress for OpenTUI, reusing Ink's `mapToDisplay` behavior. OpenTUI therefore receives snapshots from two ingresses: live scheduler updates (`auto-approval` events) and canonical `tool-history` republishes. On a republish, a canonical snapshot replaces the retained snapshot when present; otherwise the retained snapshot survives. Older history and non-Auto calls remain unchanged.

### Incremental folding

`LiveToolItem` stores the latest snapshot. Folding an `auto-approval` event finds the last tool card for the same call id and replaces the snapshot with the newest value. Unknown call ids are ignored. Repeated snapshots are idempotent at the rendered state level and do not create extra cards or notifications. A missing snapshot in an `auto-approval` event never changes the approval or execution state; a canonical `tool-history` item without a snapshot keeps the retained snapshot.

### Display mapping

Introduce pure CLI UI helpers that map a snapshot to a safe display model:

- `reviewing` is eligible for display only after the snapshot has remained in review for about 500 ms; its label includes `Auto · reviewing` and the current stage.
- A terminal result uses the exact explicit result: `approved`, `blocked`, `fallback`, or `cancelled`.
- The source is rendered as a compact safe label such as `classifier`, `fast path`, `destructive guard`, `policy`, or `allow rule`; unknown future source values use a neutral `source` label rather than leaking raw internals.
- Stage rows show `fast`, `thinking`, and `main` only. A stage with no model or token field omits that field. Unknown or missing token values are omitted; a real zero remains visible as `0`. Model identifiers are flattened to one line with terminal control sequences stripped before display.
- Duration is shown only when present and is formatted using the existing CLI duration conventions.
- The mapping never reads `tool-end.success`, `tool-end.summary`, confirmation resolution, tool output, args, or error text to create an Auto status.

### OpenTUI and Ink layout

OpenTUI `transcript-view` and Ink `ToolMessage` use the same per-call rule: measure 500 ms from the first stage's `startedAt`, not group creation. Recheck at the deadline even without a props update. Clamp a future `startedAt` (for example from a remote daemon clock) to the first local observation so the reveal waits at most 500 ms. OpenTUI compact groups compute their summary from member snapshots under the same timer instead of freezing it at projection. Terminal results appear immediately. Use green for `approved`, yellow for `reviewing` and `fallback`, and red for `blocked` and `cancelled`.

Ink `CompactToolGroupDisplay` preserves the individual row for one call. For multiple calls, apply the gate independently before counting visible results in a single summary row. Preserve error tone for blocked or cancelled calls. Ink reserves height before the timer fires because the child can reveal its row without a parent render. Reserve one line per compact group with any snapshot. For expanded calls, `ToolGroupMessage` normally reserves one line per terminal snapshot or review with stages.

In a short terminal, reserve the tool headers, argument rows and the two rows that `MaxSizedBox` needs for truncated output. If individual approval rows would overflow, use one summary for the expanded calls. If even that row cannot fit, keep the tool output intact. Ctrl+O still shows each approval in full detail.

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
- The two snapshot ingresses can arrive in either order: a live `auto-approval` event can arrive before the card and be retained, then a canonical `tool-history` republish can arrive after it. On republish, a canonical snapshot replaces the retained snapshot when present; a republish whose calls carry no snapshot leaves the retained snapshot in place.
- A tool call id can be reused across separate history batches. Existing render ids and canonical-history boundaries must continue to keep those cards separate.
- The 500 ms decision is UI presentation only; it must not delay approval or execution.
- OpenTUI rendering tests require the existing native surface mocks and must preserve current terminal width measurements.

## Files affected

Production files and shared catalog dependency:

- `packages/cli/src/ui/types.ts`
- `packages/cli/src/ui/hooks/useReactToolScheduler.ts` — Ink scheduler projection, and the canonical `tool-history` snapshot ingress for OpenTUI.
- `packages/cli/src/ui/opentui/event-adapter.ts`
- `packages/cli/src/ui/opentui/live-session.ts`
- `packages/cli/src/ui/opentui/live-session-model.ts`
- `packages/cli/src/ui/components/messages/ToolGroupMessage.tsx` — Ink height budget.
- `packages/cli/src/ui/semantic-colors.ts` — Ink theme colors.
- `packages/serve/src/support/i18n/locales/*.js` — shared CLI label catalogs.
- `packages/cli/src/ui/opentui/auto-approval-ui.ts` — shared delay, labels and group counts.
- `packages/cli/src/ui/opentui/transcript-view.tsx`
- `packages/cli/src/ui/components/messages/ToolMessage.tsx`
- `packages/cli/src/ui/components/messages/CompactToolGroupDisplay.tsx`

Affected tests (run from `packages/cli`):

```bash
npx vitest run src/ui/hooks/useReactToolScheduler.test.tsx \
  src/ui/opentui/{auto-approval-ui,live-session,live-session-model,tool-history}.test.ts \
  src/ui/opentui/transcript-view.auto-approval.test.tsx \
  src/ui/components/messages/{ToolMessage.auto-approval,CompactToolGroupDisplay,ToolGroupMessage.heightBudget}.test.tsx
```

## Validation plan

1. From the repository root run `npm run build && npm run typecheck && npm run bundle`.
2. Run the CLI tests above.
3. Check that a delayed review appears without another frame, a terminal frame replaces it, and a legacy call adds neither a row nor reserved height.
4. In a disposable workspace with a configured model, compare global `qwen` and the bundled `node <repo>/dist/cli.js`. Enter Auto mode, ask for a file listing via the shell, then repeat in default mode. Compare the approval row separately from shell output; use the tests for timing and outcomes the model does not trigger.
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
