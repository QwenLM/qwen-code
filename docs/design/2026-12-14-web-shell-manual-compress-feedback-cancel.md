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

`ContextCompressionControls` gains an optional `disabledReason` with the
ordered values `disconnected`, `loading`, `catching_up`, `busy`,
`write_blocked`, `goal_blocked`, and `unsupported`. The first matching
condition wins; compressing clears the reason because the operation itself
already explains the disabled state. The daemon hook now snapshots
`connection.tokenCount` and `connection.contextWindow` when compression starts,
records `startedAt`, and exposes `canCancel`, `cancelling`, and `cancel` only
for the daemon prompt path. Cancelling calls `actions.cancel()` and keeps the
cancelling state until the prompt settles or the cancel request rejects.
Custom `backendCompressContext` implementations and Managed compression keep
`canCancel: false` and no cancel callback.

Completed results retain `beforeTokens` when known, `beforeContextWindow`,
`afterTokens`, and `contextWindow`. Command failures sanitize the error into a
single-line, control-character-free message truncated to 160 characters and
store it as `failed.message`; an empty error still falls back to the default
failure copy.

### Feedback and interaction

While compressing, the shared feedback row shows a spinner and a single status
line with elapsed seconds, ticking on a one-second interval only while
compressing and clearing on settle or unmount. The popover and panel replace
the compress button with "Cancel compression" when `canCancel` is true, and
with "Cancelling…" disabled while a cancel request is in flight. Non-cancellable
backends keep a compact disabled spinner button whose accessible name remains
"Compressing…", so visible status text is not repeated.

Completed feedback compares readings when the before snapshot is valid and the
token count fell: same-window readings show percentages and released tokens,
and other cases fall back to a token before/after line or the existing refresh
completion copy without a negative release. Failed feedback with a message
shows a concise reason under `role="alert"` and offers an inline Retry button
when compression is available again. When compression is idle and disabled by
a known reason, the popover and panel show a visible one-line explanation and
associate it with the disabled button through `aria-describedby`, while
retaining the title text.

The popover meter's inner bar gains a 250ms width transition, disabled under
`prefers-reduced-motion: reduce`. All new composed text lives in
`context-compression-ux-messages` in `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`,
wired into the five catalogs and stubbed out of the transcript build.

## Files and validation

Update the context usage controls hook, managed compression compatibility,
feedback component, popover, context usage panel, their styles, the five i18n
catalogs, the transcript stub map, and focused tests including dedicated
sibling suites for control state, feedback rendering, popover, panel, and
message parity. Browser validation covers the existing compression scenario
plus light/dark before/after evidence for elapsed/cancel, disabled reasons,
comparison, and failure retry. Run package typecheck, targeted ESLint, i18n and
build-artifact tests, affected web-shell unit tests, build, and Playwright
compression scenarios.

## Acceptance, risks, and boundaries

Compression exposes an exact disabled reason whenever it is idle and
unavailable, supports in-place cancel only where a cancel API exists, shows
before/after readings without negative releases, and surfaces sanitized failure
reasons with retry. Existing mock controls and managed callers remain
backward-compatible because new control fields are optional. Remaining ring
trigger behavior, `/compress-fast`, instructions, and the composer status layout
stay for parallel slices; compression continues to use the configured
`compactionModel` so main-model KV cache sharing is preserved. No daemon route
or wire contract changes, and no open questions remain.
