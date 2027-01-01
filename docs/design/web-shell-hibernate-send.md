# Web Shell: first send from a retained worktree

[English](web-shell-hibernate-send.md) | [简体中文](web-shell-hibernate-send.zh-CN.md)

## Boundary

A 404 or offline session is not evidence of a retained checkout. S3 connects the editor to S1's manual restore path. S2 owns history and S5 owns failure copy. Only the provider's retained workspace conflict with restore support can enter automatic restoration.

## Decision

`useRetainedWorktree` shares a lock between manual restore and sending. Consume the automatic attempt synchronously per retained target, not per render. Return `false` so `useComposerCore` keeps text and attachments. Look up the matching active workspace row, following pagination. Require `worktreeRemoved.archiveKey` and `canRestore`. A failed or ambiguous attempt needs explicit reconciliation, not another Enter.

`restoreWorktreeSession` returns a detached client. Reject a different workspace, session, checkout path or missing `persisted-v1` attestation before adoption. Never overwrite a conflict or create another session. `loadSession` can resolve before React commits: wait for the connected render with the restored client ID and an unblocked editor. Navigation (including away and back), unmount or a changed draft cancels forwarding.

Consume the continuation before passing the original arguments once to the latest `submitComposerInput`. Mirror synchronous acceptance; deferred admission owns its own commit. No attachment cleanup before acceptance. Failures use the existing error callback. Manual recovery never replays a draft.

## Acceptance

The hook and editor tests cover missing proof, switches, edits and unknown results. `web-shell.hibernate-send.spec.ts` checks the production App and provider against controlled HTTP responses: repeated Enter yields one restore and one prompt with the original file under the restored client ID. A conflict keeps text and file, and switching sessions detaches the stale client without sending. In a real retained checkout also verify that the main tree is unchanged.
