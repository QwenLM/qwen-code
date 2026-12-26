# Workspace browsing and editing in Web Shell

[English](workspace-file-editing.md) | [简体中文](workspace-file-editing.zh-CN.md)

## Problem and scope

The Daemon Files tab can preview files but cannot save edits. Managed file references read selection-time attachments, not editable documents. An active session can have a different worktree from the registered workspace. An edit must reach the file the user opened, not a namesake in another checkout.

The first increment covers browsing, preview and explicit editing of existing, complete UTF-8 text files up to 256 KiB, including empty files. It does not add file management operations, persistent drafts, multiple editor tabs, Git integration, global search or model calls.

## Design

- **S1 — Browser.** Keep the Pierre tree, lazy expansion and existing Daemon preview. Separate host actions from `WorkspaceFileBrowser` in `packages/web-shell/client/components/artifacts`. Only offer actions supplied by the host. Managed must not depend on the Daemon runtime, show host paths or imply that an incomplete listing is complete.
- **S2 — Editor.** Use CodeMirror 6 on demand. An explicit Edit action opens one focused editing surface. Read a fresh, complete snapshot with a content hash before editing. Preserve BOM and line endings, guard unsaved changes on dismissal and page unload, and support Save and Ctrl/Cmd+S. Never persist source in browser storage. A failed or conflicting save retains the draft; reloading requires a deliberate choice. Never automatically retry with a new hash. Refresh the preview after a successful save.
- **S3 — Daemon.** Bind the tab to the selected trusted workspace and session worktree, not just the primary workspace. Use the existing qualified filesystem routes and atomic `replace` with `expectedHash`. Resolve worktrees under server authority; when the target cannot be verified or the peer does not support it, refuse the operation. Do not infer a write target from a display path or use a partial preview as the source.
- **S4 — Managed reads.** Extend the Web Shell `workspaces/files/query` and `read` operations through `WorkspaceFileStore` and `packages/serve` bootstrap. Use stable, bounded directory pages and a distinct `editor` read mode. Keep ordinary references at 24 KiB, nonempty, and preserve their wire behavior. Respect the bootstrap envelope limit and reject changed or incomplete full reads. Check actor, binding, storage and scope revision; no fallback from unsupported storage.
- **S5 — Managed saves.** Add a separate `workspaces/files/save` operation. Bind `expectedScopeRevision`, path, `expectedSha256`, operation identity and new content to the same authorized target. Reuse durable storage admission and receipt reconciliation without weakening create-only uploads. Recheck the target and version before atomic replacement; do not follow symlinks, write missing files or expose source in logs. A stale hash is a conflict, not permission to overwrite. Old peers must not interpret saves as uploads.
- **S6 — Managed panel.** Use `ManagedRightPanel` and the Managed provider for the current session. Gate editing on advertised capabilities. Ignore late responses across binding changes. Reuse the shared browser and editor; no terminal commands or Daemon client in the Managed host.

## Verification and risks

Exercise empty, non-ASCII, BOM/CRLF, binary, oversized and paginated fixtures. Check save, repeat save, conflict with an external edit, cancel and explicit reload. Check transitions between identically named files in different worktrees, stale scopes, revoked access, symlinks, old peers and retry after uncertain completion. Confirm unchanged attachment and upload behavior. Verify the Managed API contract and the host import boundary, focused tests, desktop and narrow layouts, light and dark themes, and the bundled CLI against temporary files. Mock browser responses alone do not establish filesystem behavior.

Atomic rename prevents partial output, not arbitrary concurrent external writers. Retain version checks close to commit and serialize cooperating writers. If a storage backend cannot enforce the required checks it must not offer editing.
