# D52: Cold LOCAL Clone drain

[English](managed-git-d52-drain.md) | [简体中文](managed-git-d52-drain.zh-CN.md)

## Boundary

[D51](managed-git-d51-ownership.md) (V27) consumes a permit but cannot establish quiescence. Existing publishers do not lock that gate. Only a dedicated Clone catalog, one tenant and actor, offline handover and unchanged published registrations are supported. Generation-zero provisioning requires an empty catalog and no Clone jobs; D54 must complete first provisioning before clone admission opens. No online cutoff, production bean, cleanup, retry or new public protocol.

## Evidence before SQL

CloneRestartFence adapts [D48](managed-git-d48-wiring.md). D54 must supply a trusted independent witness pinned to the same non-rollback catalog and physical domain. Before returning a watch it must freeze admission and reconnects, stop all writers, children and relay FDs, drain database sessions including publication commits, then inspect all directories, identities, markers and registrations outside SQL. It must authenticate a fresh one-use handover for the exact previous claim (explicit zero for provisioning), successor inventory and complete job manifest. Unpublished jobs require no residue. Maintain exclusion through consumption and permanently exclude old writers even on loss; notify revoke immediately and continuously monitor ownership. Closing only unsubscribes. If the witness starts listeners and then fails, times out or returns null without handing back a Watch, it must unsubscribe and revoke its callbacks itself while keeping previous writers excluded. No provider is shipped; without these guarantees stay disabled. Neither timeouts, process disappearance nor an empty scan suffice.

## Atomic decision

CloneColdDrain locks domain 1, checks the predecessor and history, locks all Clone jobs up to 1024 (overflow refuses), compares the manifest, reservations, retry links, publication and exclusive storage ownership. Unknown, running, cancelling or blocked jobs refuse, and terminal jobs only reconcile `notDispatched` or `exited` evidence (cross-boot `reboot` proofs refuse closed). Only pristine generation-zero queues can transition via WorkspaceGitJournal to cancelled. Keep receipts and history. Stage the exact approval and consume it with CloneOwnership in the same transaction so no stale permit survives a crash. Failure rolls back; uncertain commit never returns authority. Even a later startup failure requires a fresh handover.

## Acceptance and pending work

H2 and MySQL 8.4 cover competing successors, stale evidence, queued rollback, orphan storage, lost publication replies and watch loss; local multi-process SIGKILL and real MySQL 8.4 drain checks have run. Real Linux writer freeze, independent external witness verification and bounded witness lifecycle remain D54 integration prerequisites; production stays disabled.
