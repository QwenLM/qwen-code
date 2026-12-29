# Web Shell Analysis Post-Merge Follow-ups

[简体中文](web-shell-analysis-post-merge-followups.zh-CN.md) | [English](web-shell-analysis-post-merge-followups.md)

## Problem and current state

The A1–A12 data-analysis slices are merged into `main`. Review after merge identified several bounded follow-ups. The current implementation already preserves result-shelf state through replay, disables SQL drafting while syncing, exports charts through a hand-rolled download anchor, and restores table previews after edited prompt text; restored-preview detection still has two overly broad match conditions. The remaining work is mostly test coverage and small repeated-work reductions, plus narrow restored-preview guards for quoted markers and questions typed on the same line after a closed preview.

## Goals

- Avoid repeated `compareResults` work and repeated `pair` string allocation during result-shelf interaction.
- Pin the contract that SQL draft actions are unavailable while transcript replay is syncing.
- Make chart-label truncation and multiline wrapping tests exercise their actual branches.
- Use the shared blob-download helper for chart SVGs.
- Run one representative desktop Line chart-download browser case in the PR smoke suite.
- Make restored table-preview detection less likely to remove ordinary user text that quotes markers or JSON snippets, or surrounds a closed preview on the same line.

## Scope boundaries

Included:

- `ResultShelf` pair memoization.
- `ResultComparison` comparison-result memoization.
- Focused unit and browser regression coverage.
- `chart-image.ts` download-helper reuse and chart-image branch tests.
- Smoke tagging for one representative desktop Line chart-download case.
- Narrow `table-preview.ts` marker matching and restored-preview tests.
- Keep text before, between, and after previews, including edited previews whose annotation is invalid.

Not included:

- A new `ResultMeta` component. The SQL preview and result card have different layout and semantic contexts; extraction would be a visual refactor without a current defect.
- A general `acpDataResult` cache. Tool objects are mutated during transcript assembly, so an identity cache needs an explicit text/version invalidation design and profiling evidence first.
- Hashing or shortening `stateKey`. The full result value intentionally invalidates renamed, pinned, selected, and comparison state when a result is replaced; hash collisions would be a correctness risk.
- New provider integrations, execution metadata, or Managed result-list product behavior.
- Narrowing the conservative skip for a banner-anchored malformed preview whose closing braces were deleted. The current conservative skip avoids leaking partial preview data into recall history; changing it needs a dedicated privacy review and remains a separate follow-up.

## Proposed changes

### Result shelf performance

Memoize `pair` from the two selected `stateKey` values. Memoize `compareResults` using the result objects, key selections, and field mapping as dependencies. Preserve the existing full `stateKey` semantics and state-reset behavior.

### Replay contract coverage

Extend the transcript viewport regression coverage so a syncing viewport does not expose SQL draft actions, while the same result can still be viewed and the action returns after syncing ends. Keep this as an integration assertion over the existing `SqlDraftSession.Provider` wiring; do not alter production behavior solely for the test.

### Chart export correctness and download plumbing

Call `triggerBlobDownload` from `downloadChart`, retaining the `chart.svg` filename and SVG MIME type. Add chart-image tests with labels longer than the horizontal caption limit and labels that require multiple 14-character lines, plus a download test that observes the shared helper boundary.

### Smoke coverage

Tag one representative desktop Line chart-download case as `@smoke` so the PR smoke workflow exercises chart download behavior. The full download matrix and report preview/export cases remain in the full E2E suite. Keep all cases offline and mock-backed.

### Restored-preview marker boundaries

The daemon and composer use `hasPossibleTablePreview` to suppress recording raw prompts. Candidate discovery accepts whitespace around JSON separators. Only parsed preview records or sufficiently specific malformed fragments are removed, so a question quoting `"rowBasis":` or a small JSON example survives. The scanner bounds marker lookahead and tracks strings, escapes, and brace depth across lines.

The daemon and composer also recognize split keys and standalone `values` fields with closing row, array and preview delimiters. History keeps inline examples and ordinary JSON continuations. A values line separated from surrounding prose by blank lines on both sides is treated as an example unless it matches a known sample. Other standalone tails are filtered. The daemon suppresses raw history in both cases.

A draft records the positions of matching `values` arrays or a remaining quoted cell above the closing delimiters, starting with the intact preview. The extra metadata contains no cell text. Whitespace inside quoted strings is significant. The composer recovers the match from the draft text after a remount, including one between edits or when mobile moves inline tags. Hoisting inline references that rewrites the draft text remaps these positions against the shortened text and keeps only samples still present. Without a match or a saved index, a pasted sample between paragraphs looks identical to an example. A remembered preview alone does not trigger structural parsing of unrelated text. Switching sessions clears the remembered samples, while allocating a session for the current draft retains them.

The composer uses the original serialization to locate an edited preview. A single insertion, deletion or internal character replacement leaves at least one half intact. Matching that half only locates a candidate. The composer checks the entire remaining text of the preview on both sides of the edit before removing the span. A shared substring cannot remove a line of prose. A line matching a complete suffix or a bannerless prefix of a remembered preview is filtered from draft history when it contains at least 24 characters. Overlapping ranges are merged in the original text.

If a prefix deletion leaves a sample attached to the `omitted` field, the closing brackets identify the remaining rows even after remounting clears the cache. A complete first row anchors the start of the sample. For a partial cell, removal starts on the first surviving sample line. A question on the preceding line survives even without a blank separator. The filter only follows array continuations across adjacent lines with JSON syntax. It stops at a blank line or prose, including questions ending in a digit, comma or opening bracket.

A complete JSON object needs evidence beyond row and column counts; a row sample array under a renamed key still identifies a preview record. For malformed records with a structural close, stop at the close to preserve the following question. A repaired leading key in a trailing `omitted` fragment, or a bounded terminator found after a damaged quote or split line, narrows the span before falling back. Filter consecutive inline `@` references after a preview. On subsequent lines, only consume one unindented reference per line. Preserve decorators and lines containing multiple tokens. Limit unclosed non-banner fragments to their paragraph. After a remount, a damaged quote can hide a balanced closing delimiter. Verify the samples or final metadata with JSON parsing before accepting that boundary. When neither the original serialization nor a structural close establishes the end of a banner preview, skip through the end of the text to keep sample values out of history. Apply the same filtering to local recall and workspace draft preservation. Leave submitted content unchanged.

## Files

- `packages/web-shell/client/components/messages/ResultShelf.tsx`
- `packages/web-shell/client/components/messages/ResultComparison.tsx`
- `packages/web-shell/client/components/DaemonTranscriptViewport.shelf.test.tsx`
- `packages/web-shell/client/components/table-analysis/chart-image.ts`
- `packages/web-shell/client/components/table-analysis/chart-image.test.ts`
- `packages/web-shell/client/e2e/web-shell.analysis-panel.spec.ts`
- `packages/web-shell/client/hooks/composer-submission.ts`
- `packages/web-shell/client/hooks/composer-submission.test.ts`
- `packages/web-shell/client/hooks/composer-preview-texts.ts`
- `packages/web-shell/client/hooks/composer-preview-texts.test.ts`
- `packages/web-shell/client/hooks/composer-draft-storage.ts`
- `packages/web-shell/client/hooks/composer-draft-storage.test.ts`
- `packages/web-shell/client/hooks/composer-draft-session.ts`
- `packages/web-shell/client/utils/composerTag.ts`
- `packages/web-shell/client/hooks/useComposerCore.ts`
- `packages/web-shell/client/hooks/useComposerCore.input-history-sync.dom.test.tsx`
- `packages/web-shell/client/utils/table-preview.ts`
- `packages/web-shell/client/utils/table-preview.test.ts`
- `packages/web-shell/client/daemon/session/actions.ts`
- `packages/web-shell/client/daemon/session/actions.table-history.test.ts`
- `docs/design/web-shell-analysis-post-merge-followups.md`
- `docs/design/web-shell-analysis-post-merge-followups.zh-CN.md`

## Constraints and risks

- Keep result data out of DOM attributes and persistent storage.
- Preserve keyboard, touch, light/dark, desktop, and narrow-layout behavior.
- `triggerBlobDownload` appends the anchor to `document.body` and stops propagation for embedding hosts; chart downloads must retain those semantics.
- `stateKey` changes must continue to clear stale comparison mappings when a result payload is replaced.
- Smoke tests must not require a live daemon, model, or network.

## Validation plan

- Run focused Vitest files for result shelf, comparison, chart image, table-preview, composer submission, table-history policy, and transcript viewport wiring.
- Run `npm run typecheck`, `npm run build`, and the Web Shell production build.
- Run the analysis-panel smoke case and the result-shelf Chromium regression against the production preview.
- Inspect the complete diff, including both design languages and the E2E plan, in two clean audit passes.

## Acceptance criteria

1. `pair` and `compareResults` are memoized without changing comparison output or replacement invalidation.
2. A syncing transcript keeps the result viewable, exposes no SQL draft action, and restores the action after replay completes.
3. Chart-image tests cover horizontal truncation and multiline captions, and SVG download uses `triggerBlobDownload`.
4. One representative desktop Line chart-download case passes under `@smoke`; the full download matrix and report cases remain active in the full E2E run and pass offline.
5. A user question quoting `"rowBasis":`, `"rowBasis":"worksheet"`, or JSON snippets such as `{"rows":[[1]]}` is not treated as a restored table preview, while intact/edited previews (including banner-less, brace-less fragment, and split-marker shapes) remain recognized; banner-less brace-less fragments are stripped at any column, unclosed non-banner fragments drop only their anchored paragraph, and banner-anchored malformed previews remain conservatively skipped. Text before, between, and after structurally closed previews survives restore filtering, including questions containing `}}`, unbalanced braces, tails starting with quotes, braces, colons, or JSON-like prose, and edited previews whose sample values contain quotes or braces; multiple previews on one line are stripped together. After a remount, JSON whitespace and prefix deletions down to a sample row or value still leave only the question in local recall and saved draft history. A newline before `values` or `omitted` preserves the question. Submission sends the full edited prompt.
6. Keep a quoted question above closing delimiters, an isolated values example, an indented decorator and an example containing dimensions. Remove a matching sample in the same draft before and after reopening it.
7. With a remembered preview, deleting one character or inserting a newline at any offset preserves a following question and leaves no sample. A stray quote inside a cell preserves the question after remount. A spaced, truncated preview ending after the rows array keeps the prose on either side. An unrelated draft sharing only a substring with a remembered preview stays intact.
8. Focused tests, typecheck, build, production Web Shell build, and browser smoke/regression checks pass.

## Open questions

- If profiling later shows long live sessions spend measurable time in `acpDataResult`, design a bounded cache keyed by complete wire text or an explicit transcript version.
- Next-stage product work should separately decide whether to expose generic execution metadata, a provider-neutral data-asset catalog, or a Managed result-list contract; none is assumed by this follow-up.
