# Local files in chat

[English](local-files-chat.md) | [简体中文](local-files-chat.zh-CN.md)

## Problem and scope

The sidebar can offer another picker while waiting for a session. Chat hides the directory and file tools can look alike. Improve the daemon sidebar and main chat without changing grants, registration, or split panes.

## Design

- S1: `LocalFilesPanel` emphasizes the next action and keeps diagnostics and disconnect available.
- S2: `App` supplies a memoized composer slot. `LocalFilesControl` portals a named status trigger there, sharing one bridge with the sidebar even when More is closed.
- S3: Offer localized examples only with a connected bridge and a chat editor. Insert into the draft, never send.
- S4: Show the session in the panel. Label known local and workspace file calls in the transcript by tool identity (keeping `On device` / `Workspace` available in transcript exports as well), never infer from paths or opaque names.
- S5: Add a modal browser backed by the same connected `LocalDirectory`, with lazy directory loading, filename filtering, text preview, preview race cancellation, and bounded error states.
- S6: Let the browser copy a relative path (with toast feedback) or reference the selected file into the chat composer without eagerly uploading its contents or exposing an absolute device path.
- S7: Add a `local-files` `@` mention provider (`local/`, `local-files/`, or the `@` category) with bounded subdirectory search. Selected local files produce a `local-device` reference tag (`@local-files/<path>`) that stays distinct from workspace files and never overrides built-in workspace `@` actions or triggers remote workspace file previews.

## Reference lifetime

Each bridge binding owns a unique ID. A transient reconnect on the same bridge preserves it. A replacement bridge, including after a page reload, cannot prove that a saved reference still targets the same directory. Reject stale references before sending and keep the draft so the user can reselect files. Directory names alone cannot distinguish two grants. During an active turn, keep local references as annotated prompts in the queue to avoid reading workspace attachments.

## Acceptance

Check waiting, reconnect, failure, disconnect, and session changes. Verify a long name fits, both triggers manage the same grant, examples preserve drafts, and unrelated or third-party MCP tools stay unmarked. Verify lazy browsing, preview race handling, copy feedback, local `@` selection (including subdirectories), intact workspace `@` mentions while connected, and that no eager attachment upload or absolute device path is used.

Switch between same-named directories and check that stale references cannot be sent. On narrow screens, check preview actions with a long listing. Cancelling returns focus to the opener or editor. Type both prefixes in English, Chinese and Japanese.
