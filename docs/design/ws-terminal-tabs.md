# Web Shell terminal tabs

[English](ws-terminal-tabs.md) | [简体中文](ws-terminal-tabs.zh-CN.md)

## Problem and scope

Open currently creates another shell. Counting tabs duplicates titles after a middle close, and closing can stop work without warning. Change daemon session UI only, not managed terminals, message components or PTY lifetime.

## Decisions

- In `App.tsx` use the current session's panel tabs and exact workspace. Prefer the active terminal, then the most recently selected one, then the latest matching tab for old snapshots. In split view use the active pane's session and workspace; if that ownership is unresolved, ignore the shortcut instead of falling back to the outer session. Persist selection order metadata and reuse the stored title for rename. Never persist process state.
- In `ArtifactPanel` keep empty-state and message actions on Open. The plus menu creates explicitly with the first free localized title and renames the active terminal in a localized dialog (trimmed, nonempty, up to 256 characters). Refuse a title already held by another terminal tab in the same panel and keep the dialog open with an inline error; closing the dialog returns focus to the Add panel trigger.
- Ctrl+Backquote opens a terminal from a closed panel or another tab such as Files, including split view and its floating drawer, retaining fullscreen when switching tabs. If a terminal is visible, collapse the panel and exit fullscreen without releasing, regardless of workspace. Terminal input, other editable fields outside the composer and covering modal surfaces keep the shortcut; wait until the current panel state key finishes restoring and bail out while an approval is pending.
- In `RightPanelShell` distinguish terminal close from panel collapse. No reliable command busy signal exists. Confirm a close set containing live terminals once before any release or tab removal, skipping exited and not-yet-attached tabs. System cleanup remains independent.

## Verification and follow-up

Check reuse, workspace isolation, numbering, reload, shortcut conflicts and atomic cancel/confirm with focused tests and isolated Chromium. Reload restores labels, not a promise of process survival. `TerminalPanel` reports exits and non-retryable failures in memory and flags replayed exits separately from live exits. Skip unavailable tabs even after collapse; if reusing a terminal confirms it exited, continue with another live tab in the same session and workspace or create a shell, only for that reuse. Unavailable panes stay inert across remounts without recreating a PTY, including deferred restores after a capability or panel-item flip; retain their exit state in memory until restored or removed. Transient reconnects and their error notices stay eligible for reuse.
