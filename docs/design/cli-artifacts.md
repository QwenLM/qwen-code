# CLI workspace artifacts

[English](cli-artifacts.md) | [简体中文](cli-artifacts.zh-CN.md)

## Problem and scope

A new terminal session cannot find an earlier video through the session-scoped task list. Web Shell already has a [workspace library](workspace-artifact-library.md). Give interactive Ink and OpenTUI users read-only access to recorded local files in this workspace. Keep remote links, managed copies, deletion and new background work out of scope.

## Design

- Register `/artifacts` through the built-in command loader. Share selection, filtering and file checks across the two renderers. Show current-session files first, then history ordered by most recent update. Show file paths and sizes where available.
- Read persisted artifact snapshots for active and archived sessions through SessionService without resuming sessions. Use the existing session artifact journal for new local outputs, including generated images and videos. Do not scan arbitrary project files or build a second catalog.
- Enter requests the default application for a supported local file. Offer terminal PNG preview when supported. Require a trusted local context, verify paths and reject missing, changed or unsafe files. Opening the list never launches an application.
- Keep `/tasks` for progress and retries. Open files only through `/artifacts`.

## Verification

Check search, selection, escape, empty lists, fresh sessions, restart, PNG preview and rejected file actions using isolated fixtures and a stub launcher. Verify the task list still works. No unresolved design decisions.

## Web Shell

The sidebar already opens the workspace library. In the main composer, offer `/artifacts` when the workspace supports the library. Reuse the sidebar navigation and its workspace selection so the command opens the same page without sending a prompt or creating a session. Keep the existing backend and standalone restrictions. Hiding the sidebar entry only hides the button. Verify completion, navigation, unsupported workspaces and return to chat. The Web Shell keeps its own preview and file actions.
