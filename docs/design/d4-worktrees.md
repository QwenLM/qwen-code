# D4: Legacy worktree lifecycle preview

[English](d4-worktrees.md) | [简体中文](d4-worktrees.zh-CN.md)

## Gap and scope

GitWorktreesDialog already batches status, scopes by workspace and links sessions. The wizard confirms normal and force removal. A clean checkout can still be ahead; protection reasons hidden in tooltips are hard to inspect across hundreds of rows. Keep the existing `workspace_git_worktrees` capability gate. No Managed host, global tasks, daemon status, API or background cleanup changes.

## Design

Search available session IDs, names and PR references. The session catalog hides Agent sessions, so the dialog omits Agent source IDs. Reuse cached entries and show WorktreeFacts in the list and WorktreeCleanupWizard. Localize session activity and distinguish review references from owned PRs. Without a server summary, show known session counts as lower bounds and leave empty counts unknown. Only a server summary establishes zero sessions for filtering.

Count protected, ahead and occupied rows within search results. Explicit selections persist across searches within the workspace scope. Without a selection, preview the visible candidates. Capture the ordinary exclusion count when opening the preview. Changing workspace scope closes the preview. The force preview counts opted-in targets and omits the ordinary exclusion notice.

Zero ahead can mean no upstream. Positive ahead reflects local tracking data and blocks both batch modes. Keep force unavailable during initial probes and retries, including single-path fallback. Preserve individual confirmation and server checks. Do not scan disk usage or fetch remotes.

## Acceptance and limits

Test hundreds of entries, partial summaries, dirty and busy rows, delayed status retries, selection across searches, preview without removal and capability gating. Compare the global and bundled CLI in a disposable repository and inspect narrow and desktop layouts. Session details are limited to the first page of the current workspace and the worktree summaries. Authoritative upstream and Agent data would require a separate protocol decision.
