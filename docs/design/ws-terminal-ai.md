# Web terminal and chat drafts

[English](ws-terminal-ai.md) | [简体中文](ws-terminal-ai.zh-CN.md)

## Problem and scope

Copying output into chat and retyping shell snippets lose context. Link only the interactive workspace chat to its own Web terminal. No managed, daemon, tab lifecycle, persistence or automatic submission changes.

## Design

- `App.tsx` binds the restored panel owner, workspace, capability and composer guard. Reuse tab selection and creation (return the created id). `ArtifactPanel` passes the bridge only to the matching active `TerminalPanel`. Keep a staged command bound to its owner and active tab across temporary composer availability flips (shell mode, reconnect).
- Observe xterm selection, including after snapshot replacement. Read only selected text. Copy the selection or append up to 4096 UTF-16 units as quoted data, optionally with an analysis request. Show the full clipped excerpt in an LTR reading order, warn about secrets and clipping before insertion, preserve existing editor content, and block command drafts with cause-specific guidance. Keep selection actions inside the terminal viewport below the toolbar. The drawer leaves drag gestures within this viewport to the terminal. Keep terminal focus when a selection appears. Tab from the terminal focuses the selection actions while the selection is visible; shell keys pressed there are forwarded through xterm's keyboard encoding while Space and Enter still activate the focused action. Focus the staged-command preview when it appears. Escape dismisses a focused overlay and restores terminal focus. Reconnecting must preserve preview focus.
- `Markdown` shell fences and `UserShellMessage` offer current, named or new targets. Trim surrounding blank lines from a fence and strip only the leading prompt pattern belonging to its shell language before staging. Stage a volatile editable draft bound to owner and tab. Only an explicit fill gesture writes a nonempty single line without control characters or separators to a live terminal. No Enter, delayed writes or retries. A PTY may have a foreground application; users must check the prompt first.

## Acceptance and open questions

Verify selection isolation, clipping, draft preservation, target routing, unsafe input, disconnect and owner changes in focused tests and isolated Chromium. Check narrow layouts and keyboard access. No open protocol questions.
