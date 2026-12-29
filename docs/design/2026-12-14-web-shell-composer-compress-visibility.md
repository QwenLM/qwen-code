# Web Shell Composer Context Compression Visibility

[English](2026-12-14-web-shell-composer-compress-visibility.md) | [简体中文](2026-12-14-web-shell-composer-compress-visibility.zh-CN.md)

Status: Implemented in the S2 slice.

## Problem

Manual context compression in the Web Shell composer is a synchronous LLM
operation, but the composer previously gave almost no in-place feedback: the
context usage ring stayed visually static while compression ran, popover results
could disappear as soon as the pointer left the ring, no before/after numbers
were shown, failures had no in-place retry affordance, and on mobile simplified
composers users had no inline way to see high context usage or active
compression. At the same time, because auto-compaction already triggers
automatically, surfacing a persistent high-watermark banner above the composer
on desktop or mobile wastes vertical space and interrupts typing.

## Current state

Before this slice:

- The context usage ring was an inline SVG inside `ChatEditor.tsx` and only
  consumed the percentage and severity level; it did not read
  `contextUsageControls.compressing` or `contextUsageControls.result`.
- Compression feedback lived only in the hover/touch popover and the right-side
  context panel, with no lightweight result summary in the composer area.
- The status stack above the composer rendered only queued prompts and the
  active goal, and the host mounted it only for those two conditions.

## Goals

- Extract the context usage ring button into a reusable component that forwards
  its ref and spread props to the native button, keeps every existing hook and
  accessibility contract, and shrinks `ChatEditor.tsx`.
- Show a clear running state on the ring (`aria-busy`, `data-compressing`, a
  rotating loading arc that honors reduced motion, and the compact localized
  "Compressing…" label in the wide layout) and a short completion highlight
  after a successful compression.
- Keep the space above the composer completely free of proactive high-watermark
  banners on both desktop and mobile (auto-compaction handles routine
  compaction; manual compression stays opt-in via the ring popover or
  `/compress`). On the mobile simplified composer, surface the 44px ring inline
  inside the composer only at `>= 80%` usage or while compressing, then hide it
  again below 80%.
- Fold running compression into the existing single-line `StreamingStatus` on
  both desktop and narrow viewports so progress, elapsed time, and scoped
  Cancel never stack a second row above the composer.
- Render settled compression outcomes (`completed` / `compressed`, `noop`,
  `failed`, `cancelled`, `interrupted`, `refreshFailed`) as a frameless compact
  single line with before/after comparison, released token delta, auto-hide for
  completed/noop, and Retry / View / Dismiss controls without depending on S1.

## Non-goals

- Redesigning the popover, popover deduplication, or desktop ring
  click-to-open-panel behavior (S1/S3).
- Adding proactive high-watermark banners above the composer.
- Supporting one-off model selection for manual compression.
- Changing slash command parsing or managed backend contracts.

## Design

### Context usage ring button

A new `ContextUsageRingButton` component renders the button and its SVG ring. It
remains the direct child of the popover anchor and uses `React.forwardRef` to
pass the anchor ref to the native `<button>`, while spreading the anchor's event
and ARIA props. The button keeps `data-hide-during-mobile-voice`,
`data-web-shell-context-usage`, the disabled rule, and the existing click
handler contract.

New optional props are `compressing` and `resultKind`. While compressing, the
button sets `aria-busy="true"` and `data-compressing="true"`, swaps the ring to
a spinning partial arc, updates the accessible label to the compressing label,
and replaces the percentage text with a compact localized "Compressing…" label
in wide containers. When `compressing` transitions from true to false with a
`completed` or `compressed` result, the button sets `data-just-compressed="true"`
for 1.5 seconds and uses a smooth `stroke-dashoffset` transition plus a success
color highlight. Spinner rotation and transitions are disabled under
`prefers-reduced-motion: reduce`.

The ring-specific CSS moves into its own CSS module; the mobile padding reset
is scoped through `:global([data-web-shell-mobile-composer])` so the moved
styles still follow the mobile composer shell. In the mobile simplified composer
(`isSimple`), `ChatEditor` reveals the ring inline inside `toolbarRight` only
when `!mobileVoiceActive` and usage is at least 80% or compression is running,
and hides it again once usage falls below 80%.

### Single-line progress in `StreamingStatus`

While `controls.compressing` is true, `StreamingStatus` handles the running
state on both desktop and narrow viewports (`data-compression-status="compressing"`),
including backend/managed paths that run outside a daemon turn
(`streamingState === 'idle'`). It displays the spinner, localized
"Compressing context…" (or short "Compressing…" at `<= 520px`), the existing
single elapsed timer, and a Cancel control wired to `controls.cancelCompress()`
(hidden when `controls.canCancel === false`) plus `onReturnFocus()` on non-touch
pointers. `ComposerCompressionStrip` returns `null` while compressing, so there
is never a duplicate banner or twin timer above the composer.

### Frameless compact result line

`ComposerCompressionStrip` renders only for settled, non-dismissed results
(`data-state="result"`, `data-compact="true"`), returning `null` at idle or high
watermark:

- `completed` / `compressed`: remembers the pre-compression `tokenCount` and
  `contextWindow` by ref when compression starts, chooses the matching-session
  after reading, and shows before/after percentages plus released tokens
  (`Context compressed: 84.2% → 21.5% (released 62.7k tokens)` on wide viewports,
  `Compressed 84.2% → 21.5% (-62.7k)` at `<= 520px`), or a localized fallback if
  no prior reading exists. Auto-hides after 5 seconds and can be dismissed
  immediately.
- `noop`: localized message, auto-hides after 4 seconds, manually dismissible.
- `failed` / `cancelled` / `interrupted` / `refreshFailed`: persistent until
  dismissed or a new compression starts. `failed` shows an inline Retry button
  enabled while `controls.canCompress` is true; `refreshFailed` shows View
  details (or short View at `<= 520px`) when `onOpenContextUsage` is provided.
  Every result state includes a Dismiss button with `::after` hit-box expansion.

When `ComposerCompressionStrip` is the sole child of `ComposerStatusStack` (no
queued prompts and no active goal), the stack drops its border, rounded top
frame, and background so the settled result renders as a light frameless line
directly above the composer.

### Scoped cancellation, typed `/compress`, and host wiring

`useContextUsageControls` owns scoped cancellation for both paths: the
capability path aborts the in-flight `compressContext` request via
`AbortController`, and the daemon prompt path calls `actions.cancel()` scoped to
the active compression prompt without host turn-cancel side effects. The hook
clears cancellation handles (`canCancel: false`) once cancellation has fired or
post-compression refresh starts.

Typed `/compress` routes through the same compression controls when the backend
supplies `compressContext` or `controls.canCompress` is true, forwards trailing
focus instructions through `compress({ instructions })`, and rejects attached
images, files, or input annotations with a localized error while preserving the
draft. Otherwise it preserves existing prompt fall-through / mid-turn queueing.

### Localization

A standalone message module provides the `composerCompression.*` keys in
English, Simplified Chinese, Traditional Chinese, Russian, and Arabic (including
compact narrow-viewport variants). It is wired into every catalog and has a
transcript-build stub alias so read-only transcript bundles do not carry
interactive composer copy.

## Constraints and risks

- Leaves `ContextUsagePopover.tsx`, `ContextCompressionFeedback.tsx`,
  `ContextUsagePanel.tsx`, and `localCommands.ts` untouched.
- `ChatEditor.tsx` shrinks below its previous size; `App.tsx` and `ChatPane.tsx`
  stay within the +30 line ceiling and far below file-size gates.
- All new CSS typography uses `--web-shell-text-*` font-scale tokens (zero new
  raw-px `font-size` declarations).
- Pre-compression reading and dismissal state are scoped to `sessionId` and
  reset when switching sessions.

## Validation plan

- Unit tests cover `ContextUsageRingButton` (ref forwarding, busy/compressing
  hooks, 1.5s completion highlight, reduced motion, CSS tokens),
  `ComposerCompressionStrip` (zero banner at idle/high watermark and while
  compressing, before/after comparison with released and zero-delta branches,
  narrow compact copy, cross-session guard, auto-hide/dismiss, persistent
  failures/retry/refreshFailed, five-locale parity & zh-TW glyphs, transcript
  stub, frameless CSS rules), `StreamingStatus` compression reuse (wide & narrow
  labels, idle backend path, scoped cancel & `canCancel: false`), `ChatEditor`
  simple-mode inline ring gating, and host `/compress` routing / instructions /
  attachment rejection / scoped cancellation.
- Verification runs `npm run build`, `npm run typecheck`, Prettier, test-file
  size gate, raw-px font-size ratchet, Playwright desktop and mobile compression
  E2E suites, and the local real `qwen serve` + Chromium environment rig.

## Acceptance criteria

- Neither desktop nor mobile shows a proactive high-watermark banner above the
  composer; the mobile simplified composer reveals the 44px ring inline only at
  `>= 80%` or while compressing and hides it again below 80%.
- While compression runs, the ring shows a running state and `StreamingStatus`
  renders a single compressing line with elapsed time and scoped Cancel on both
  desktop and mobile, with no second banner row.
- Completed compression shows a frameless compact comparison line (full copy on
  wide viewports, untruncated short copy at `<= 520px`) that auto-hides after
  about 5 seconds and can be dismissed immediately; noop auto-hides after 4
  seconds; failures persist with Retry until dismissed.
- All five locales stay complete and stubbed out of read-only transcripts, and
  all existing ring/popover tests, style ratchets, and size gates pass.
