# Touch keys for the Web Shell terminal (T8)

[English](ws-term-t8-mobile.md) | [简体中文](ws-term-t8-mobile.zh-CN.md)

## Problem and scope

Software keyboards lack shell controls. The artifact drawer can extend below the visible viewport. Target only the daemon terminal on coarse, non-hover devices. Leave desktop, Managed, transport, chat, links and tab ownership alone.

## Design

- Mount `TerminalMobileKeys` from `TerminalToolbar`. Provide an explicit Ctrl+C button, a four-column grid for the eight main controls, and a one-shot Ctrl letter picker that wraps all 26 letters in a 44px grid, rather than rewriting keyboard or IME input. Respect application cursor mode. Send through xterm `input` without clearing selection (while preserving user-input scroll behavior when nothing is selected), not through a new socket path. Do not intercept touch gestures on the terminal.
- Keep one Paste action using the existing clipboard generation, multiline preview and confirmation. On touch, keep all eight controls visible without sideways scrolling at 44px targets, size icon, search and confirmation controls to 44px, and block new auxiliary input during composition, search, preview and non-writable states while preserving an already captured preview across composition, search and preview gating; deactivation, disconnect or terminal replacement clears the staged preview and pending Ctrl. A visible confirmation stays usable while search is open, and desktop paste behavior is unchanged. Never queue input.
- Measure the visible inset on `TerminalPanel` via `useVisualViewportInset`, re-syncing when the panel box resizes so an already resized drawer is not charged twice. Let the existing container observer fit xterm. Preserve focus on key taps without focusing on viewport changes, let a visible paste confirmation win over opening search on touch (desktop keeps the search field focused), and lift the absolute selection action bar above the reserved inset.

## Acceptance and risks

Check exact bytes, selection, focus, composition, confirmation and recovery in component tests and isolated narrow Chromium. Check desktop and Managed regressions. Simulated occlusion cannot establish native keyboard, IME or scroll behavior; verify those separately on iOS and Android. No protocol decisions remain open.
