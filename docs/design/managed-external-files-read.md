# Read-only file previews in bound Personal Worker sessions

[English](managed-external-files-read.md) | [简体中文](managed-external-files-read.zh-CN.md)

## Problem and scope

A model can read its registered EXTERNAL directory, but a user cannot inspect it from the session. The management directory picker is not a file reader. Enable explicit directory pages and small text previews only. No new-session picker, attachments, search, edits, uploads, worktrees, Git operations, Shell, terminal, model calls or approval changes.

## Design

- Keep `filesSupported: false` for the existing execution badge and attachment gates. `filePreviewSupported` is a session hint for opening a read-only Files panel, not evidence of a live Worker. Session listing does not probe machines. The panel never requests editor snapshots or supplies editing or upload actions, even if a peer advertises write limits.
- Reuse Web Shell `workspaces/files/query` (empty query, optional cursor) and `workspaces/files/read` (query revision required). Only an active bound session with a current grant, deployment opt-in and private EXTERNAL registration qualifies. Team session visibility does not grant file access: the actor must own the registration and retain OPERATOR or OWNER access. Resolve scope before and after I/O, including actor, tenant, session binding, registration, generation, mount and fence. Share the four read slots; never perform network I/O in a database transaction.
- Reuse the [external Git transport](managed-external-workspace-git.md) for the authenticated provider POST `/workspace-files`. Derive scope and storage on the server. The gateway checks owner, provider, physical key, registration revision, virtual mount, node and online capability `workspace/files/1`; it supplies the canonical root, never a caller path. Recheck after relay. Neither `files/1` nor `files/list-dir/1` suffices.
- `WORKSPACE_FILES` only accepts protocol 1 `query` and `read`. Recheck local allowed roots, pin device/inode during each read and use the existing Workspace file reader for relative paths, reserved segments, symlinks and race checks. At most four concurrent reads, 50 entries per page, 4096 scanned entries, 1 byte to 24 KiB of NUL-free UTF-8 per preview. Strip edit/upload limits and validate results. No local fallback or runtime provisioning.

## Risks and acceptance

The physical key alone binds only a path. Require the [registered directory marker](worker-workspace-menu.md) before and after each read. Older registrations without a marker require explicit re-registration; never silently adopt a replacement directory. An old gateway, old/offline Worker, revoked grant, mismatched scope or malformed reply must fail without returning contents. A stale UI hint may open an unavailable panel. Validate with isolated loopback Workers and distinct markers, denied traversal and symlinks, stale revisions, actor/tenant changes and oversized/binary files. Check that the real panel opens on demand, never offers writes, and LOCAL/SSH_LOCAL behavior is unchanged. Full control-plane and browser acceptance requires integration verification.
