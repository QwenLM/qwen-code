# Touch keys for the Web Shell terminal (T8)

[English](ws-term-t8-mobile.md) | [简体中文](ws-term-t8-mobile.zh-CN.md)

## Problem and scope

Software keyboards lack shell controls. The artifact drawer can extend below the visible viewport. Target only the daemon terminal on coarse, non-hover devices. Leave desktop, Managed, transport, chat, links and tab ownership alone.

## Design

- Mount `TerminalMobileKeys` from `TerminalToolbar`. Use a button row with explicit Ctrl+C and a one-shot Ctrl letter picker that wraps all 26 letters in a 44px grid; wrap the eight main controls into balanced rows when a single row cannot keep 44px targets, rather than rewriting keyboard or IME input. Respect application cursor mode. Send through xterm `input` without clearing selection, not through a new socket path. Do not intercept touch gestures on the terminal.
- Keep one Paste action using the existing clipboard generation, multiline preview and confirmation. Keep all eight touch controls visible without sideways scrolling at 44px height, and size icon, search and confirmation controls to a 44px target; block auxiliary input during composition, search, preview and non-writable states without discarding an already captured confirmation. Discard pending Ctrl on deactivation, disconnect or terminal replacement. Never queue input.
- Measure the visible inset on `TerminalPanel` via `useVisualViewportInset`, re-syncing when the panel box resizes so an already resized drawer is not charged twice. Let the existing container observer fit xterm. Preserve focus on key taps without focusing on viewport changes, and let a visible paste confirmation win over opening search.

## Acceptance and risks

Check exact bytes, selection, focus, composition, confirmation and recovery in component tests and isolated narrow Chromium. Check desktop and Managed regressions. Simulated occlusion cannot establish native keyboard, IME or scroll behavior; verify those separately on iOS and Android. No protocol decisions remain open.
