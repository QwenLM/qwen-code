# D22: Managed LOCAL clone reservations

[English](managed-git-d22-clone-ledger.md) | [简体中文](managed-git-d22-clone-ledger.zh-CN.md)

## Boundary

Ordinary creation prepares a directory and can replay it. A clone needs an unpublished destination until completion. D22 is internal persistence logic, pending joint verification. No HTTP, scheduler, network, clone command, credentials or cleanup. A public GitHub URL is syntax, not proof of public access.

## Admission and control

`WorkspaceGitCloneLedger` uses the existing V15 `WorkspaceGitJournal`. Authorize even replays. Bind request IDs to actor, tenant, operation and original arguments. In `admit`, reserve a `PENDING` actor creation receipt and a fresh registration under a pinned tenant parent, not a workspace. `WorkspaceCreationStore` rejects ordinary replay of clone receipts. `WorkspaceCreationRoots` keeps ordinary preparation separate from reservation.

Cancel queued jobs without dispatch; running jobs enter `cancelling`. Only stopped failures and cancellations can retry. Lock the source, link its receipt and reserve one fresh successor in one transaction. Never reclaim the old directory.

Git may repeat percentages or restart at zero between phases. Persist only increases below 100% and report 100% only after publication succeeds.

## Publication

`WorkspaceGitClone` exclusively creates a private leaf before calling the trusted runner outside SQL. Pin its identity, require a matching reported and locally resolved commit, exact fetch and push origin, and safe paths. Only an independently verified `exited` proof for this execution and isolation domain permits registration. Neither progress nor reboot establishes completion. Uncertainty blocks publication.

Before registration, require a clean index and tracked working tree. Reject `skip-worktree` and `assume-unchanged` entries because Git can omit their changes from status. Verify that every tracked path exists and has a distinct file identity. On a case-insensitive volume, two names with identical content can collapse to one file even when Git reports a clean checkout.

Registration is separate and may leave inaccessible residue. Recheck authorization, receipt, root and exclusive physical ownership in the journal transition. Commit workspace, OWNER, completed receipt and success together. V15 accepts `proof` and `published`, not `head`; validate HEAD before settlement, do not invent a stored HEAD. Replay reads the durable result. No SQL or journal changes.

## Acceptance and integration

Run clone and creation regression suites on H2 and MySQL 8.4. Require one reservation under contention, one successor, rollback invisibility, replay after lost commit reply, and refusal on identity, origin, HEAD or stop mismatch. A future supervisor must isolate the precreated root against external writers, bind isolation before dispatch, report the expected commit and independently attest exit. The old absent-path runner is not compatible. Keep production disabled until that boundary is verified.
