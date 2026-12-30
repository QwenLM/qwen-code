# Serialize PR cleanup with session PR writes

[English](session-pr-delete.md) | [简体中文](session-pr-delete.zh-CN.md)

## Problem and scope

An atomic rename can restore `.pr.json` after unlocked deletion if a writer already read the old bindings. Transfer already holds the active lock through synchronous cleanup; reacquiring it would block itself.

## Decision and limits

For ordinary and batch cleanup, queue the lexically first path and acquire both existing PR locks in archive/restore order. Hold both across active then archived unlink so a move cannot escape between them. Exclude an endpoint if its parent is a regular file, dangling symlink, cannot be created, or is read-only and has neither binding nor lock. Canonicalize endpoint lock paths so aliases sharing one lock acquire it once. Lock every remaining endpoint before unlinking. If only one endpoint qualifies, recheck the excluded path after acquiring the single lock. If it now needs locking, release the single lock and acquire both in the usual order before committing deletion. Recheck ownership after waiting. Prepare usage, artifact references and the batch snapshot index before admission. Commit transcript removal only after acquiring the locks, keep the existing worktree ownership fences, then release immediately after PR cleanup. Goal, history, artifact reclamation, deferred worktree snapshot pruning and metadata cleanup run outside the locks; snapshots left by a later ownership loss are reclaimed by the periodic pruner. Acquisition failure leaves the transcript and sidecars available for retry; it neither falls back to unlocked deletion nor rolls back later I/O failures. If ownership is lost while waiting or during a precheck, report the ownership error ahead of the lock or precheck error. A directory whose contents cannot be verified fails closed instead of skipping a possible live binding or lock. Journaled lifecycle deletion retains its separate transcript commit and recoverable cleanup phases. Locking can create parent directories but not empty bindings. Existing stale-lock behavior is unchanged.

Only cooperating mutations are serialized. A later refresh sees no bindings; a new upsert may still create one. No tombstone, command change or read outside the mutation lock is required.

## Acceptance

Pause a locked writer after reading in a disposable process for each state. After successful deletion and writer completion neither file may remain. Hold either lock through timeout. For single and batch deletion, verify byte-identical transcripts, goals and PRs, continued sibling progress, and successful retry after release. Check missing directories, ownership loss, concurrent opposite moves, deletion-first refresh and subsequent creation. Restore write access to a skipped path while a move is pending. Verify that deletion removes the moved binding or preserves the transcript for retry if the second lock stays busy.
