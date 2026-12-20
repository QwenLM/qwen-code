# Web Shell manual context compression feedback and in-place cancel

[English](2026-12-14-web-shell-manual-compress-feedback-cancel.md) | [简体中文](2026-12-14-web-shell-manual-compress-feedback-cancel.zh-CN.md)

## Problem and scope

Manual context compression in Web Shell is a synchronous model call that can
take several seconds. While it runs, the popover and right panel only said
"Compressing…" twice, offered no elapsed time or cancel action, and hid why
compression was unavailable behind a native `title`. When it finished, the
result did not compare before/after context usage. Failures discarded the
underlying error, and there was no retry action on the feedback row.

This slice upgrades the compression control state, feedback component, popover
and right panel feedback surface, and the context meter transition. It does not
take over the ring click/hover trigger model, add `/compress-fast` or
instruction inputs to the popover, add a one-off compression model picker, or
edit composer entry wiring owned by parallel slices.

## Design

### Control state

`ContextCompressionControls` gains an optional `disabledReason` for daemon
controls with the ordered values `disconnected`, `loading`, `catching_up`,
`busy`, `write_blocked`, `commands_loading`, `unsupported`, `goal_loading`,
and `goal_blocked`. The first matching condition wins; missing command lists or
Goal state are reported as loading rather than as a definite backend or Goal
reason, and an unsupported backend is resolved before reading the Goal gate.
Compressing clears the reason because the operation itself already explains the
disabled state. The daemon hook now snapshots `connection.tokenCount` and
`connection.contextWindow` when compression starts, records `startedAt`, and
exposes `canCancel`, `cancelling`, and `cancel` only for the daemon prompt
path. Cancelling calls `actions.cancel()` and keeps the cancelling state until
the prompt settles or the cancel request rejects; the daemon prompt AbortSignal
is also forwarded into the built-in `/compress` command so the in-flight
compression can actually stop. Custom `backendCompressContext` implementations
and Managed compression keep `canCancel: false` and no cancel callback; Managed
intents persist their real `startedAt` so resumed compression can show elapsed
time, while unknown remote operations stay untimed. Managed controls only exist
while compression is supported or pending, so exact `disabledReason` copy is
scoped to daemon-backed sessions and Managed keeps its existing unavailable
tooltip.

Completed results retain `beforeTokens` when known, `beforeContextWindow`,
`afterTokens`, and `contextWindow`. Command failures sanitize the error into a
single-line, control-character-free message truncated to 160 characters and
store it as `failed.message`; an empty error still falls back to the default
failure copy.

### Feedback and interaction

While compressing, the shared feedback row shows a spinner and a single status
line. The status live region keeps constant copy across second ticks (the
elapsed seconds sit in an adjacent `aria-hidden` span) and the same live node
carries the settled result, ticking on a one-second interval only while
compressing and clearing on settle or unmount. Elapsed time is derived only
from a real `startedAt`; when it is absent the row renders untimed progress
instead of inventing a mount clock. The popover and panel replace the compress
button with "Cancel compression" when `canCancel` is true, and with
"Cancelling…" disabled while a cancel request is in flight. Non-cancellable
backends keep a compact disabled spinner button whose accessible name remains
"Compressing…", so visible status text is not repeated.

Completed feedback compares readings when the before snapshot is valid and the
token count fell: same-window readings show percentages and released tokens,
and other cases fall back to a token before/after line or the existing refresh
completion copy without a negative release. Token counts use the shared
context-usage formatter with one-decimal k/M units and round over from 999.9k to
1.0M. Failed feedback with a message shows a concise reason under `role="alert"`
and offers an inline Retry button when compression is available again; Retry
moves focus to the feedback root before starting the replacement operation so
focus never drops to the document body. When compression is idle and disabled
by a known reason, the popover and panel show a visible one-line explanation
with its own id, and the disabled button's `aria-describedby` names only that
reason paragraph even when an undismissed result is also shown, while retaining
the title text.

The popover meter's inner bar gains a 250ms width transition, disabled under
`prefers-reduced-motion: reduce`. All new composed text lives in
`context-compression-ux-messages` in `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`,
wired into the five catalogs and stubbed out of the transcript build.

## Files and validation

Update the context usage controls hook, managed compression compatibility,
feedback component, popover, context usage panel, their styles, the five i18n
catalogs, the transcript stub map, the built-in compression command's prompt
abort wiring, and focused tests including dedicated sibling suites for control
state, feedback rendering, popover, panel, message parity, and cancel/abort
behavior. Browser validation covers the existing compression scenario plus
light/dark before/after evidence for elapsed/cancel, disabled reasons,
comparison, and failure retry. Run package typecheck, targeted ESLint, i18n and
build-artifact tests, affected web-shell and CLI unit tests, build, and
Playwright compression scenarios.

## Acceptance, risks, and boundaries

Daemon-backed compression exposes an exact disabled reason whenever it is idle
and unavailable, supports in-place cancel only where a cancel API exists with a
real prompt abort into `/compress`, shows before/after readings without negative
releases, and surfaces sanitized failure reasons with retry. Existing mock
controls and managed callers remain backward-compatible because new control
fields are optional. Remaining ring trigger behavior, `/compress-fast`,
instructions, and the composer status layout stay for parallel slices;
compression continues to use the configured `compactionModel` so main-model KV
cache sharing is preserved. No daemon route or wire contract changes, and no
open questions remain.
