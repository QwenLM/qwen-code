# Web Shell composer manual compression visibility (S2)

[English](2026-12-14-web-shell-composer-compress-visibility.md) | [简体中文](2026-12-14-web-shell-composer-compress-visibility.zh-CN.md)

Status: Implemented in the S2 slice.

## Problem

Manual context compression in the Web Shell composer is a synchronous LLM
operation, but the composer gave almost no in-place feedback. The context usage
ring stayed visually static while compression ran, the popover result could
disappear as soon as the pointer left the ring, no before/after numbers or
elapsed time were shown, failures had no retry affordance, and high context
usage had no proactive guidance. On mobile, particularly in the simplified
composer layout, the user could not see any compression state at all.

## Current state

Before this slice:

- The context usage ring was an inline SVG inside `ChatEditor.tsx` and only
  consumed the percentage and severity level; it did not read
  `contextUsageControls.compressing` or `contextUsageControls.result`.
- Compression feedback lived only in the hover/touch popover and the right-side
  context panel, with no persistent strip above the composer.
- The status stack above the composer rendered only queued prompts and the
  active goal, and the host mounted it only for those two conditions.
- High context usage had no dedicated guidance in the composer.

## Goals

- Extract the context usage ring button into a reusable component that forwards
  its ref and spread props to the native button, keeps every existing hook and
  accessibility contract, and shrinks `ChatEditor.tsx`.
- Show a clear running state on the ring (`aria-busy`, `data-compressing`, a
  rotating loading arc that honors reduced motion, and the compact localized
  "Compressing…" label in the wide layout) and a short completion highlight
  after a successful compression.
- Add a compact single-line compression strip above the composer, hosted by the
  status stack so it is visible on desktop, touch, and the mobile simplified
  composer.
- Prioritize three mutually exclusive strip states: running compression with
  elapsed time and optional cancel/view actions, transient completion/noop or
  persistent failure/cancel/interrupt/refresh-failed feedback with relevant
  actions, and high-watermark guidance at 80% or more with per-session ignore
  memory.
- Keep the strip independent of the S1 compression hook changes by remembering
  the pre-compression reading locally and consuming the existing
  `ContextCompressionControls` contract.

## Non-goals

- Redesigning the popover, popover deduplication, or desktop ring
  click-to-open-panel behavior (S1/S3).
- Supporting one-off model selection for manual compression.
- Changing slash command parsing or managed backend contracts.

## Design

### Context usage ring button

A new component renders the button and its SVG ring. It remains the direct
child of the popover anchor and uses `React.forwardRef` to pass the anchor ref
to the native `<button>`, while spreading the anchor's event and ARIA props.
The button keeps `data-hide-during-mobile-voice`,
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
styles still follow the mobile composer shell.

### Compression strip

A new `ComposerCompressionStrip` component renders one of three mutually
exclusive states, in priority order:

1. **Running**: spinner, localized "Compressing context…" text, elapsed seconds
   (for example `6s`), optional compact Cancel button when
   `onCancelCompress` is provided, and optional View button when
   `onOpenContextUsage` is provided.
2. **Result**:
   - `completed` / `compressed`: when both a pre-compression reading and an
     after reading exist, show the localized before/after percentages and
     released token count (for example, 84.2% → 21.5% with 62.7k tokens
     released); otherwise show the localized completion fallback. Auto-hides
     after 5 seconds and has an immediate close button.
   - `noop`: localized "No compression needed." message, auto-hides after 4
     seconds, and can be closed manually.
   - `failed` / `cancelled` / `interrupted` / `refreshFailed`: persistent until
     dismissed or a new compression starts. `failed` renders an inline Retry
     button that is enabled only while `controls.canCompress` is true.
     `refreshFailed` renders a View details button when `onOpenContextUsage` is
     available. Every result state has a close button.
3. **High watermark**: shown only when not compressing, no visible result strip
   is open, `controls.canCompress` is true, usage is known, and the percentage
   is at least 80%. It shows the current percentage, a Compress now button, and
   an Ignore control.

The strip remembers the pre-compression `tokenCount` and `contextWindow` by
ref when a compression starts, so the completion comparison does not depend on
S1. For a `completed` result with valid daemon usage, the after reading comes
from the result's usage and must match the session; otherwise the component
falls back to the current props reading when known. Released tokens are
formatted with the existing context-token formatter (lowercase `k` / `M` with
one decimal). The controls' `cancelCompress()` hook owns cancellation for both
paths: the capability path aborts the in-flight `compressContext` request, and
the daemon prompt path calls the session action `cancel()` scoped to the active
compression prompt without the host turn-cancel side effects on queued shell
commands or prompt take-back. Typed `/compress` input routes through the same
compression controls when the backend supplies a `compressContext` capability
or the controls can compress right now; otherwise it keeps the existing
fall-through to prompt dispatch or mid-turn queueing so backends configured
with `contextUsage: false` and busy sessions retain the base behavior. The
strip renders Cancel only while `controls.canCancel` is not false: the hook
clears its cancellation handles before the post-compression usage refresh
settles, so the strip hides Cancel instead of leaving a dead control. Typed
`/compress` rejects attached images, files, and input annotations with a
localized error and returns false so the draft is preserved. When the daemon
advertises the built-in `compress` command, trailing text typed after
`/compress` is forwarded as focus instructions through the same
`compress({ instructions })` hook path used by the popover. ChatPane mounts the
strip from its available controls even when the host omits the optional
`onOpenContextUsage` View callback, while ChatEditor's `contextUsageControls`
prop keeps its existing host gate.

### High-watermark memory

Milestones are 80%, 90%, and 100%. Ignoring guidance records the current
session ID and the highest milestone reached. Guidance stays hidden while the
same session remains in that milestone or below, and reappears when usage
crosses the next milestone (for example from below 90% to at least 90%). When
the session ID changes, the memory resets. When a compression result is
`completed` or `compressed`, the memory also resets so that usage rising back
to 80% or above can guide again.

### Visibility helper and host wiring

A dependency-free policy module provides
`buildComposerCompressionStripProps(...)`, percentage/high-watermark helpers,
and the 80/90/100 thresholds. Hosts mount the strip whenever controls exist and
the component gates visibility itself: running or result state takes
precedence, and high-watermark requires `controls.canCompress`, known usage,
and at least 80%.

`ComposerStatusStack` accepts an optional `compression` slot and renders the
strip after the queued and goal strips. Its shared child reset and divider rules
include the new strip, and `.root:empty` hides the stack when the compression
strip is the only candidate and currently returns null. The main App surface
and split ChatPane panes build the props from their existing
`contextUsageControls`, token counts, context window, session ID, optional
open-context-usage callback, and focus-return callback, and keep the stack
mounted whenever context usage controls exist so per-session ignore/dismissal
memory survives ordinary turns that temporarily disable compression. Cancel is
taken from `controls.cancelCompress` so the strip never falls back to the
host's full turn cancel. Existing token/window/controls expressions in the
composer props and the ring click wiring were replaced with the same normalized
values so App and ChatPane stay within the 15-line slice growth budget.

### Mobile and accessibility

On narrow viewports (`(max-width: 520px)`), the composer avoids dedicating a
separate full-width banner row to context compression:

- High-watermark guidance does not render as a banner strip. Instead, the
  mobile simplified composer surfaces `ContextUsageRingButton` inline inside
  `toolbarRight` only when usage reaches 80% or higher (or while compression is
  running), keeping a 44px circular touch target that opens the existing
  `ContextUsagePopover` and automatically hides again once usage drops below
  80%.
- While compression runs on narrow viewports, `ComposerCompressionStrip`
  returns `null` and `StreamingStatus` renders a single compact status line
  (`Compressing… · <elapsed> · Cancel`, wired to `onCancelCompress`), avoiding
  stacked duplicate timers across daemon and managed/backend paths.
- Settled results (`completed`, `failed`, `cancelled`, `noop`, etc.) render as
  a frameless, compact single line (`data-compact="true"`) with shortened copy
  (e.g. `Compressed 84.2% → 20.0% (-64.2k)`) so before/after percentages and
  released tokens remain readable without truncation on narrow screens, with
  `::after` touch hit-box expansion on compact actions.

On wide viewports (`> 520px`), the strip lives outside the editor shell above
the composer in `ComposerStatusStack`, with 44px touch targets under
`@media (pointer: coarse)`. Status strips use `role="status"` except failed and
refresh-failed feedback, which use `role="alert"`. Icon-only controls have
translated accessible labels and titles. The elapsed-seconds ticker is hidden
from assistive technology so the live region announces only state changes.
Actions that remove their focused control return focus to the composer except
on coarse-pointer devices, preserving the existing soft-keyboard guard.

### Localization

A standalone message module provides the `composerCompression.*` keys in
English, Simplified Chinese, Traditional Chinese, Russian, and Arabic. It is
wired into every catalog and has a transcript-build stub alias so the read-only
transcript bundle does not carry interactive composer copy.

## Constraints and risks

- The slice leaves `ContextUsagePopover.tsx`,
  `ContextCompressionFeedback.tsx`, `ContextUsagePanel.tsx`, and
  `localCommands.ts` untouched; the compression hook gains scoped cancellation
  for both the abortable `compressContext` capability and the daemon prompt
  path through the session cancel action so compression can leave the running
  state promptly without host turn-cancel side effects.
- `ChatEditor.tsx` shrinks below its previous size; App and ChatPane stay
  within the +15 line slice budget and far below the 5000-line file growth
  gate.
- Response timing and animation rely on CSS transitions; under reduced motion
  the state remains visible without motion.
- The local pre-compression reading is tied to the session ID, and a session
  change clears it along with transient result/ignore state.

## Validation plan

- New unit tests for the ring button cover ref/prop forwarding, disabled and
  unknown labels, compressing hooks, the 1.5-second completion highlight for
  `completed` and `compressed`, no highlight on failure, the 521px container
  visibility rule with the ChatEditor container, and reduced-motion / mobile
  stylesheet contracts.
- New unit tests for the strip cover the running state and aria-hidden elapsed
  ticker, optional cancel/view actions, completion comparison with released and
  zero-delta branches, cross-session usage rejection, session-change capture,
  auto-hide and immediate dismissal, persistent failure/cancel/interrupt/
  refresh-failed feedback, retry enablement, focus handoff callbacks, exact
  80/90/100% threshold boundaries, milestone/session ignore behavior, the
  post-compression reset, five-locale translation/zh-TW glyph parity, transcript
  stub wiring, and AST-level coarse-pointer 44px and reduced-motion CSS rules.
- Host tests cover typed `/compress` routing through compression controls,
  fallback forwarding when context usage is disabled and mid-turn queueing when
  controls cannot compress, capability `AbortSignal` cancellation, prompt-path
  `actions.cancel()` cancellation including post-race abort, and composer focus
  restoration after strip actions; the status stack tests cover slot ordering
  and CSS selectors.
- Existing `i18n.test.ts`, `build-artifact.test.ts`, related ChatEditor,
  ChatPane, and ContextUsagePopover tests, ESLint on changed files, the
  TypeScript file-size ratchet, web-shell/root typecheck, and the package build
  are run. Real-browser Playwright checks cover desktop, narrow mobile, typed
  `/compress`, dismissal persistence across ordinary turns, and focus
  restoration.

## Acceptance criteria

- While compression runs, both the ring and the strip show a running state, the
  strip shows elapsed seconds, and optional cancel/view actions work.
- A successful compression shows the before/after comparison when both
  readings are available, auto-hides after about 5 seconds, and can be dismissed
  immediately; noop auto-hides after about 4 seconds; failures remain until
  dismissed and expose Retry when compression is allowed.
- At 80% or above, high-watermark guidance appears on wide viewports (with
  per-milestone/session ignore, next-milestone re-triggering, and
  post-compression reset), while narrow viewports (`<= 520px`) avoid a separate
  banner row and instead expose the context ring inline in the simplified
  composer, reuse `StreamingStatus` as a single line while compressing, and
  show a frameless compact single-line result with untruncated metrics.
- New strings exist in all five locales and are stubbed out of the transcript
  build.
- Existing ring click/popover behavior, mobile attributes, and tests remain
  intact, and the file-size ratchet passes locally.
