# Web Shell terminal tabs

[English](ws-terminal-tabs.md) | [简体中文](ws-terminal-tabs.zh-CN.md)

## Problem and scope

Open currently creates another shell. Counting tabs duplicates titles after a middle close, and closing can stop work without warning. Change daemon session UI only, not managed terminals, message components or PTY lifetime.

## Decisions

- In `App.tsx` use the current session's panel tabs and exact workspace. Prefer the active terminal, then the most recently selected one, then the latest matching tab for old snapshots. Persist selection order metadata and reuse the stored title for rename. Never persist process state.
- In `ArtifactPanel` keep empty-state and message actions on Open. The plus menu creates explicitly with the first free localized title and offers rename for the active terminal. Ctrl+Backquote toggles visibility without releasing; respect input owners and modal surfaces.
- In `RightPanelShell` distinguish terminal close from panel collapse. No reliable command busy signal exists. Confirm a close set containing terminals once before any release or tab removal. System cleanup remains independent.

## Verification and follow-up

Check reuse, workspace isolation, numbering, reload, shortcut conflicts and atomic cancel/confirm with focused tests and isolated Chromium. Reload restores labels, not a promise of process survival. Integration must exclude exited and failed terminals from reuse once `TerminalPanel` supplies lifecycle state.
