# D4: Legacy worktree lifecycle preview

[English](d4-worktrees.md) | [简体中文](d4-worktrees.zh-CN.md)

## Gap and scope

GitWorktreesDialog already batches status, scopes by workspace and links sessions. The wizard confirms normal and force removal. A clean checkout can still be ahead; protection reasons hidden in tooltips are hard to inspect across hundreds of rows. Keep the existing `workspace_git_worktrees` capability gate. No Managed host, global tasks, daemon status, API or background cleanup changes.

## Design

Extend worktree-cleanup-model with searchable session IDs, names, Agent creator IDs and PR references. Count blocked, ahead and occupied rows alongside existing filters. Reuse cached entries and render WorktreeFacts in the list and WorktreeCleanupWizard. Report session activity, not filesystem time; distinguish review references from ownership. Missing evidence stays unknown. Zero ahead can mean no upstream; positive ahead is local tracking evidence, not a remote check. Exclude positive ahead from both batch modes and wait for pending status checks before offering force. Only a server summary can establish zero sessions for filtering. Preserve individual confirmation and server checks. Do not scan disk usage or fetch remotes.

## Acceptance and limits

Test hundreds of entries, partial summaries, dirty and busy rows, filtered counts, preview without removal and capability gating. Compare global and bundled CLI in a disposable repository and inspect narrow and desktop layouts. Session details can be partial across workspaces; whether to extend the protocol for authoritative upstream and Agent data remains open.
