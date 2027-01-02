# Web Shell Markdown file previews

[English](web-shell-markdown-file-links.md) | [简体中文](web-shell-markdown-file-links.zh-CN.md)

## Problem and scope

A relative link in a chat message can point to different files in a session worktree and its workspace root. Opening the root copy while the checkout is unknown, or after a failed worktree request, can show the wrong revision. This change covers interactive chat panes with a local preview target. Remote panels, read-only transcripts and document exports keep their existing behavior.

## Resolution and preview

The main chat waits for checkout metadata on worktree-capable daemons. Embedded panes use their own session summary or the checkout supplied for a side task. When a local session panel has neither, it requests the displayed session’s status and checks the session ID and workspace before using the result. While the checkout is unresolved, relative links stay inactive.

The opener resolves paths inside the workspace or worktree and checks each candidate with the owning workspace’s stat action. Only HTTP 404 with `errorKind=path_not_found` permits fallback to the workspace root. A directory or other failure ends the request and displays a preview error. Both primary and workspace-qualified requests preserve the error kind.

Each click supersedes earlier requests in its pane. The opener checks the request sequence and session owner after each asynchronous step. Once it confirms a regular file, the panel or host opens it without a second asynchronous admission check. Other attachment previews keep their existing checks.

## Acceptance criteria

- A worktree link in a table or paragraph opens the correct image by mouse or keyboard. A cold load and the local sender panel never read the root copy before resolving the checkout.
- A missing worktree file falls back once. A directory, a server error or an unrelated 404 shows an error and never opens another file.
- A late response after a newer click, session or checkout change, or unmount cannot open a preview or show a stale error.
- External links, application routes and exported transcripts retain their existing behavior. Verify these cases with focused unit tests and the Web Shell Chromium smoke tests.
