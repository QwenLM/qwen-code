# Web Shell terminal previews (T7)

[English](ws-terminal-links.md) | [简体中文](ws-terminal-links.zh-CN.md)

## Problem and scope

Daemon terminal output is untrusted. Copying a URL or diagnostic by hand loses context, and a remote localhost can refer to the wrong machine. Keep the toolbar, PTY and resource lifecycle unchanged.

## Decisions

- `TerminalPanel` and `TerminalSelection` host an independent `TerminalLinks` action in the existing selection overlay. Select one complete target, then activate a button. Never scan scrollback, intercept dragging, fetch on selection or launch an external browser. Exclude the text surface, its overlays and the managed terminal surface from drawer drag-to-dismiss. Override xterm's default OSC 8 navigation on the shared terminal surface; hidden destinations are not trusted. Hover reveals the destination in a non-executing tooltip without navigation, mounted in the shell portal root above drawers with a height cap and percent-escaped control, format and whitespace characters.
- `App` binds the resolved owner and available preview callbacks. `ArtifactPanel` passes them only to terminals with matching roots; only the active terminal shows the action. A different session worktree root disables file links. Use `parseWebPreviewUrl` and the Web Preview locality checks. Suppress remote loopback and aliases instead of guessing a tunnel.
- Use `workspaceRelativeChangePath` for absolute and relative files against the resolved file root (the owner root, or the remote `ssh.directory` for an SSH workspace while the preview still targets the local workspace identity). Relative paths under Windows drive or UNC roots are supported; absolute UNC targets are rejected. Bare targets without a path separator require a closed preview-extension set (or a single-letter filename with a line suffix), so ambiguous host-like tokens stay unlinked. Show the resolved workspace target before activation: the launch root is not live shell cwd after `cd`. Do not guess missing owners. Pass optional one-based `:line[:column]` separately to the read-only CodeMirror preview; ignore nonexistent lines and clamp columns to line ends. A location forces text-rich previews into source mode but keeps image and document previews intact, and is a one-shot hint that restored tabs do not persist. Rich previews without a text location keep their usual behavior.

## Acceptance and open questions

Focused tests cover explicit activation, selection and copy coexistence, owner and URL boundaries, source positioning and the link-only overlay. PR verification with isolated Chromium covers the real overlay, narrow layout and keyboard activation. No new protocol. Live cwd tracking is out of scope.
