# Web Shell terminal tabs

[English](ws-terminal-tabs.md) | [简体中文](ws-terminal-tabs.zh-CN.md)

## Problem and scope

Open currently creates another shell. Counting tabs duplicates titles after a middle close, and closing can stop work without warning. Change daemon session UI only, not managed terminals, message components or PTY lifetime.

## Decisions

- In `App.tsx` match both the session and the workspace. A draft can reuse only its own unassigned terminals. Wait for the current panel to finish restoring before opening or creating terminals from any entry point. Prefer the active terminal, then the most recently selected one, then the latest matching tab for old snapshots. In split view use the active pane's session and workspace for the shortcut and the panel Open/New menu actions. Ignore the action until the pane has an owner. Draft-created terminals inherit the materialized session id when the first prompt creates the session. Persist selection order metadata and reuse the stored title for rename. Never persist process state.
- In `ArtifactPanel` keep empty-state and message actions on Open. The plus menu creates explicitly with the first free localized title and renames the active terminal in a localized dialog (trimmed, nonempty, up to 256 characters). Refuse a title already held by another terminal tab in the same panel and keep the dialog open with an inline error. Closing the dialog returns focus to the Add panel trigger. Switching tabs discards an unfinished rename.
- Ctrl+Backquote opens a terminal from a closed panel or another tab such as Files, including split view and its floating drawer, retaining fullscreen when switching tabs. If a terminal is visible, collapse the panel and exit fullscreen without releasing, regardless of workspace. When the terminal has focus, only Ctrl+Backquote toggles the panel. Split and overview shortcuts stay with the terminal. Leave editable fields outside the composer and covering modals alone. Wait for panel restoration and skip the toggle during approvals, including those in the active split pane.
- In `RightPanelShell` distinguish terminal close from panel collapse. No reliable command busy signal exists. Confirm a close set containing non-exited terminals once before any release or tab removal, including restored background tabs whose server-side PTY may still be alive. Skip only exited (`unavailable`) tabs. System cleanup remains independent.

## Verification and follow-up

Check reuse, workspace isolation, numbering, reload, shortcut conflicts and atomic cancel/confirm with focused tests and isolated Chromium. Reload restores labels even if the process has ended.

The daemon snapshot carries an `exited` flag. Only exits already known at attach count as replayed. A live connection, including one already open in the background, completes the reuse request. Switching tabs or hiding the panel cancels it. If a candidate has exited, process all exits in the current batch before selecting another terminal in the same session and workspace. Create a shell only if no candidate remains.

Keep exited terminals inert after remount. When a capability or panel setting delays restoration, remember the exit in memory until the tab is restored or removed, including when a draft becomes a session. Transient disconnects leave the terminal eligible for reuse.
