# Registry names after a failed session switch

[English](session-registry-name-rollback.md) | [简体中文](session-registry-name-rollback.zh-CN.md)

## Why the name can drift

When `/resume` or `/branch` switches from session A to B, the registry starts
advertising B before the UI commits the switch. Initialization can still fail.
A second forward switch back to A can leave B's directory handle in the record.
A sidecar lookup only restores manual titles, so it cannot recover a live name
chosen by `/rename --auto`.

## Rollback

Both Ink and OpenTUI mark the return to A as a rollback only if the core
switched and the UI has yet to commit. A successful visit to A after B follows
the usual rules for a new switch.

Keep at most one outgoing handle with its source and session ID in
`SessionRegistryName`. Each transition consumes or replaces it. Registration
and teardown discard it. Only a rollback to that exact session can restore it.
Invalidate pending title reads from B and queue A's ID, directory and saved
handle together. If A was still waiting for its initial manual title, restart
that lookup. A known live title takes precedence over stale sidecar data.
Reasserting the record after a skipped write must use the restored handle.

## Verification

Fail initialization in both commands and both UIs. Test automatic and manual
names with B's title arriving before or after rollback. Check the registry
again after reassertion. Also cover an ordinary return to A and a successful
switch through B to C. Directory handles must remain stable on normal switches.
