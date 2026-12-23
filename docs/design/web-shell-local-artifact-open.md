# Open workspace media locally

[English](web-shell-local-artifact-open.md) | [简体中文](web-shell-local-artifact-open.zh-CN.md)

## Problem

The preview panel offers downloads even when the original file is on the user's computer. The page policy also blocks the blob URL used by the video player.

## Design

- In Web Shell's ArtifactPanel, keep preview and download. Add a split Open button for workspace images, audio, video, PDF and Office files. Save As uses the browser picker, falling back to download where unavailable. Allow blob media in web-shell-static.
- WorkspaceDaemonClient calls POST `/workspaces/:workspace/open-file`. The CLI only advertises `workspace_local_file_open` on a local graphical host. Require the primary loopback listener, operator authority and a trusted selected runtime. Resolve a regular file within that workspace using its read policy. Reject links, traversal and unsupported extensions.
- Use the OS default opener or reveal the file in its folder. On macOS use NSWorkspace to list compatible applications. Recheck the selected identifier on launch so callers cannot supply executable paths.

## Boundaries and acceptance

Remote connections, previews without a local file, older servers and sandboxed hosts retain existing web actions. Windows and Linux use the default handler and folder action. Verify playback, picker cancellation, downloads, application selection, rejection paths and workspace isolation. No open questions.
