# Serialize PR cleanup with session PR writes

[English](session-pr-delete.md) | [简体中文](session-pr-delete.zh-CN.md)

## Problem and scope

An atomic rename can restore `.pr.json` after unlocked deletion if a writer already read the old bindings. Transfer already holds the active lock through synchronous cleanup; reacquiring it would block itself.

## Decision and limits

For ordinary and batch cleanup, queue the lexically first path and acquire both existing PR locks in archive/restore order. Hold both across active then archived unlink so a move cannot escape between them. Exclude an endpoint if its parent is a regular file or is read-only with neither binding nor lock. Lock every remaining endpoint before unlinking. Recheck ownership after waiting. Lock acquisition errors propagate without unlocked fallback; transcript removal is not rolled back. Locking can create parent directories but not empty bindings. Existing stale-lock behavior is unchanged.

Only cooperating mutations are serialized. A later refresh sees no bindings; a new upsert may still create one. No tombstone, command change or read outside the mutation lock is required.

## Acceptance

Pause a locked writer after reading in a disposable process for each state. After successful deletion and writer completion neither file may remain. Check missing files, failed second acquisition, ownership loss, reverse moves, deletion-first refresh and subsequent creation.
