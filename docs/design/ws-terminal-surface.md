# Session terminal surface

[English](ws-terminal-surface.md) | [简体中文](ws-terminal-surface.zh-CN.md)

## Problem and scope

The daemon tab accepts keystrokes as soon as the socket opens, even while old output is visible. Notices scroll away. There is no local search or guarded paste. This changes only session terminal interaction, not Managed, the wire format, tab management or AI.

## Design

- `TerminalPanel` owns connection state. Show connecting, restoring, connected, reconnecting, failure or exit with code. Retry transport failures with the same ID. An exited ID may still replay a dead shell: pass restart through `ArtifactPanel` to `App` to release and replace that ID in place, preserving the workspace.
- `TerminalSurface` accepts user data only from the installed, ready terminal in the active panel. Drop rather than queue. An unattached new shell can answer device queries; replay history cannot. Ignore stale callbacks and retain final output on normal close.
- A compact wrapping toolbar labels the launch directory, not live shell cwd. Use xterm search for wrapped lines, case, regex, result count and navigation; bind to the current terminal only. Copy selections, clear locally and route browser and explicit paste through the same multiline confirmation. Discard pending paste on disconnect or tab change. Keep Ctrl+C for the shell.

## Risks and acceptance

Test stale socket and write callbacks, unavailable clipboard, invalid regex and hidden tabs. Verify with package tests and isolated Chromium: no delayed input, one restart, retained output, keyboard search and focus return, readable narrow and wide layouts. No open protocol changes.
