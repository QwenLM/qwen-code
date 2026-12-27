# Web Shell Analysis Post-Merge Follow-ups

[简体中文](web-shell-analysis-post-merge-followups.zh-CN.md) | [English](web-shell-analysis-post-merge-followups.md)

## Problem and current state

The A1–A12 data-analysis slices are merged into `main`. Review after merge identified several bounded follow-ups. The current implementation already preserves result-shelf state through replay, disables SQL drafting while syncing, exports charts through a hand-rolled download anchor, and restores table previews after edited prompt text. The remaining work is mostly test coverage and small repeated-work reductions, plus narrow restored-preview guards for quoted markers and questions typed on the same line after a closed preview.

## Goals

- Avoid repeated `compareResults` work and repeated `pair` string allocation during result-shelf interaction.
- Pin the contract that SQL draft actions are unavailable while transcript replay is syncing.
- Make chart-label truncation and multiline wrapping tests exercise their actual branches.
- Use the shared blob-download helper for chart SVGs.
- Run the analysis report/download and chart-download browser cases in the PR smoke suite.
- Make restored table-preview detection less likely to remove ordinary user text that merely quotes a marker or follows a closed preview on the same line.

## Scope boundaries

Included:

- `ResultShelf` pair memoization.
- `ResultComparison` comparison-result memoization.
- Focused unit and browser regression coverage.
- `chart-image.ts` download-helper reuse and chart-image branch tests.
- Smoke tagging for existing analysis report/download browser cases.
- Narrow `table-preview.ts` marker matching and restored-preview tests.
- Keep the question after a closed preview line, including edited previews whose annotation is invalid.

Not included:

- A new `ResultMeta` component. The SQL preview and result card have different layout and semantic contexts; extraction would be a visual refactor without a current defect.
- A general `acpDataResult` cache. Tool objects are mutated during transcript assembly, so an identity cache needs an explicit text/version invalidation design and profiling evidence first.
- Hashing or shortening `stateKey`. The full result value intentionally invalidates renamed, pinned, selected, and comparison state when a result is replaced; hash collisions would be a correctness risk.
- New provider integrations, execution metadata, or Managed result-list product behavior.
- Bounding the skip span for a malformed preview whose closing braces were deleted. The current conservative skip avoids leaking partial preview data into recall history; changing it needs a dedicated privacy review and remains a separate follow-up.

## Proposed changes

### Result shelf performance

Memoize `pair` from the two selected `stateKey` values. Memoize `compareResults` using the result objects, key selections, and field mapping as dependencies. Preserve the existing full `stateKey` semantics and state-reset behavior.

### Replay contract coverage

Extend the transcript viewport regression coverage so a syncing viewport does not expose SQL draft actions, while the same result can still be viewed and the action returns after syncing ends. Keep this as an integration assertion over the existing `SqlDraftSession.Provider` wiring; do not alter production behavior solely for the test.

### Chart export correctness and download plumbing

Call `triggerBlobDownload` from `downloadChart`, retaining the `chart.svg` filename and SVG MIME type. Add chart-image tests with labels longer than the horizontal caption limit and labels that require multiple 14-character lines, plus a download test that observes the shared helper boundary.

### Smoke coverage

Mark the existing analysis-panel report/export cases as `@smoke` so the PR smoke workflow exercises report preview/download behavior. Keep the tests offline and mock-backed.

### Restored-preview marker boundaries

Require the serialized table-preview marker to include its structural value prefix and a structural neighbour (`"columns":[` or `"rows":[`) rather than matching any quoted `"rowBasis":` substring. Preserve recognition of intact previews and the existing omitted-row fallback, and add tests for quoted prose in an ordinary question. In `withoutRestoredSnapshots`, anchor the scan at the preview object's own opening brace (after the banner when present, or the outer brace enclosing its markers), track JSON string/escape/brace depth across preview lines so quotes and braces inside sample values cannot end the preview early, and re-run preview and `@`-mention filtering on the trailing text after a close so a second preview or reference token on the same line is stripped. Structural continuation tails are limited to JSON continuation shapes, so a question starting with a quote, brace or colon survives; malformed previews with no structural close remain conservatively skipped. One desktop Line download cell is tagged `@smoke`; the full download matrix and report cases remain in the full E2E suite.

## Files

- `packages/web-shell/client/components/messages/ResultShelf.tsx`
- `packages/web-shell/client/components/messages/ResultComparison.tsx`
- `packages/web-shell/client/components/DaemonTranscriptViewport.shelf.test.tsx`
- `packages/web-shell/client/components/table-analysis/chart-image.ts`
- `packages/web-shell/client/components/table-analysis/chart-image.test.ts`
- `packages/web-shell/client/e2e/web-shell.analysis-panel.spec.ts`
- `packages/web-shell/client/hooks/composer-submission.ts`
- `packages/web-shell/client/hooks/composer-submission.test.ts`
- `packages/web-shell/client/utils/table-preview.ts`
- `packages/web-shell/client/utils/table-preview.test.ts`
- `docs/design/web-shell-analysis-post-merge-followups.md`
- `docs/design/web-shell-analysis-post-merge-followups.zh-CN.md`

## Constraints and risks

- Keep result data out of DOM attributes and persistent storage.
- Preserve keyboard, touch, light/dark, desktop, and narrow-layout behavior.
- `triggerBlobDownload` appends the anchor to `document.body` and stops propagation for embedding hosts; chart downloads must retain those semantics.
- `stateKey` changes must continue to clear stale comparison mappings when a result payload is replaced.
- Smoke tests must not require a live daemon, model, or network.

## Validation plan

- Run focused Vitest files for result shelf, comparison, chart image, table-preview, composer submission, and transcript viewport wiring.
- Run `npm run typecheck`, `npm run build`, and the Web Shell production build.
- Run the analysis-panel smoke cases and the result-shelf Chromium regression against the production preview.
- Inspect the complete diff, including both design languages and the E2E plan, in two clean audit passes.

## Acceptance criteria

1. `pair` and `compareResults` are memoized without changing comparison output or replacement invalidation.
2. A syncing transcript has no SQL draft action; the action returns after replay completes.
3. Chart-image tests cover horizontal truncation and multiline captions, and SVG download uses `triggerBlobDownload`.
4. One representative desktop Line chart-download case passes under `@smoke`; the full download matrix and report cases remain active in the full E2E run and pass offline.
5. A user question quoting `"rowBasis":` or `"rowBasis":"worksheet"` is not treated as a restored table preview, while intact/edited previews (including banner-less and split-marker shapes) remain recognized. A question before or after a structurally closed preview survives restore filtering, including questions containing `}}`, tails starting with quotes/braces/colons, and edited previews whose sample values contain quotes or braces; multiple previews on one line are stripped together.
6. Focused tests, typecheck, build, production Web Shell build, and browser smoke/regression checks pass.

## Open questions

- If profiling later shows long live sessions spend measurable time in `acpDataResult`, design a bounded cache keyed by complete wire text or an explicit transcript version.
- Next-stage product work should separately decide whether to expose generic execution metadata, a provider-neutral data-asset catalog, or a Managed result-list contract; none is assumed by this follow-up.
