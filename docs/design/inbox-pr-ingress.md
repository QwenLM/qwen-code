# Inbox GitHub PR ingress

[English](inbox-pr-ingress.md) | [简体中文](inbox-pr-ingress.zh-CN.md)

## Boundary

Wave 1 defines tasks, not trusted observations. The unmounted `routes/inbox-github-pr.ts` accepts only uncompressed JSON up to 1 MiB. Verify HMAC-SHA256 over the original bytes before parsing. `inbox/github-pr-ingress.ts` validates the delivery UUID, action, base repository, PR number, state and SHA. Project only `kind`, `deliveryId`, `repository`, `prNumber` and `headSha`; never take workspace or action from the sender. No daemon wiring or automatic tasks.

## Reconciliation and verification

`inbox/github-pr-reconcile.ts` checks the repository allowlist and reads authoritative state for webhook and poll candidates. Delivery IDs are unsigned: the 4096-entry delivery cache only coalesces retries. A separate 4096-entry PR cache suppresses unchanged state and SHA, except for a push following a reopen. A rejected webhook fences older reads of other heads without suppressing a matching push or overriding a newer admitted close or head. Explicit reopen and poll-detected reopen only lift closure. A fresh push confirmed open at its SHA also queues that head, even after restart: the scheduler checks delivery replay before clearing closure and persists both changes together. Merge remains terminal. Neither cache survives restart; durable replay protection belongs downstream. Test with Supertest and injected reads: reject invalid signatures and oversized bodies before reads, retry failed admission, ignore stale open results, let closure or merge proceed without waiting for pushes, and emit `pr_reopened` even at the same SHA after closure.
