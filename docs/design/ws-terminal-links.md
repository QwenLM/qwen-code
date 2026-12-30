# Web Shell terminal previews (T7)

[English](ws-terminal-links.md) | [简体中文](ws-terminal-links.zh-CN.md)

## Problem and scope

Daemon terminal output is untrusted. Copying a URL or diagnostic by hand loses context, and a remote localhost can refer to the wrong machine. Keep the toolbar, PTY, managed terminal and resource lifecycle unchanged.

## Decisions

- `TerminalPanel` and `TerminalAi` host an independent `TerminalLinks` action in the existing selection overlay. Select one complete target, then activate a button. Never scan scrollback, intercept dragging, fetch on selection or launch an external browser. Exclude the text surface from drawer drag-to-dismiss. Override xterm's default OSC 8 navigation; hidden destinations are not trusted.
- `App` binds the resolved owner and available preview callbacks. `ArtifactPanel` passes them only to terminals with matching roots; only the active terminal shows the action. A different session worktree root disables file links. Use `parseWebPreviewUrl` and the Web Preview locality checks. Suppress remote loopback and aliases instead of guessing a tunnel.
- Use `workspaceRelativeChangePath` for absolute and relative files. Show the resolved workspace target before activation: the launch root is not live shell cwd after `cd`. Do not guess missing owners. Pass optional one-based `:line[:column]` separately to the read-only CodeMirror preview; ignore nonexistent lines and clamp columns to line ends. Rich previews without a text location keep their usual behavior.

## Acceptance and open questions

Focused tests and isolated Chromium must verify explicit activation, selection and copy coexistence, owner and URL boundaries, source positioning, narrow layout and keyboard activation. No new protocol. Live cwd tracking is out of scope.
