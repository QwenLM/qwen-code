# Touch keys for the Web Shell terminal (T8)

[English](ws-term-t8-mobile.md) | [简体中文](ws-term-t8-mobile.zh-CN.md)

## Problem and scope

Software keyboards lack shell controls. The artifact drawer can extend below the visible viewport. Target only the daemon terminal on coarse, non-hover devices. Leave desktop, Managed, transport, chat, links and tab ownership alone.

## Design

- Mount `TerminalMobileKeys` from `TerminalToolbar`. Use a horizontal row of buttons with explicit Ctrl+C and a one-shot Ctrl letter picker rather than rewriting keyboard or IME input. Respect application cursor mode. Send through xterm `input` without clearing selection, not through a new socket path. Do not intercept touch gestures on the terminal.
- Keep one Paste action using the existing clipboard generation, multiline preview and confirmation. Block auxiliary input during composition, search, preview and non-writable states. Discard pending Ctrl on deactivation, disconnect or terminal replacement. Never queue input.
- Measure the visible inset on `TerminalPanel` via `useVisualViewportInset` so an already resized drawer is not charged twice. Let the existing container observer fit xterm. Preserve focus on key taps without focusing on viewport changes.

## Acceptance and risks

Check exact bytes, selection, focus, composition, confirmation and recovery in component tests and isolated narrow Chromium. Check desktop and Managed regressions. Simulated occlusion cannot establish native keyboard, IME or scroll behavior; verify those separately on iOS and Android. No protocol decisions remain open.
