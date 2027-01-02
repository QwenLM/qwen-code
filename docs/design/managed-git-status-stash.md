# Managed Git status: stash count

[English](managed-git-status-stash.md) | [简体中文](managed-git-status-stash.zh-CN.md)

## Problem and scope

The serve reader returns branch and file counts but omits the optional `status.data.stashCount` even with a stash. Keep status v2, authorization, Java, Web Shell and other operations unchanged. Return only the count, never messages or object IDs.

## Decision and limits

Reuse the selected checkout's resolved common Git directory. Linked worktrees share the repository stash, not HEAD, index or dirty files. Do not search ancestors again or expose logs in the private Git overlay. Resolve `refs/stash` through the existing Git runner so packed refs work. Read only `logs/refs/stash` with the nonblocking no-follow helper, capped at 1 MiB. Check complete records, object ID widths and the last ID against the tip; this is not an object integrity check.

Return `0` if both ref and log are absent. Omit the field for reftable, unreadable, oversized, malformed or inconsistent metadata, or a failed ref lookup. Existing scope refusals still take precedence. The extra Git call shares the request deadline and existing output and 5-second process limits. Timeout or output overflow fails the request. Filesystem reads are byte-bounded, not interruptible; recheck the deadline before returning.

## Acceptance

Use disposable repositories to compare zero, one and multiple entries, including packed refs, a subdirectory, a nested repository and a linked session. Confirm unchanged HEAD, refs, indexes and stash log. Exercise truncated, mismatched, oversized and missing logs and a delayed probe. Run the reader, managed scope, protocol and hardening suites. This does not verify a deployed API or client.
