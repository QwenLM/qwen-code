# A4: LOCAL turn delivery

[English](2027-01-01-a4-local-delivery.md) | [简体中文](2027-01-01-a4-local-delivery.zh-CN.md)

## Boundary

[A2](2027-01-01-a2-local-delegation.md) pins a start, not a delivery. Only an explicitly admitted LOCAL worktree delegation qualifies. No new permissions, public surface, continuation, waiting or stacking. The exclusion boundary is managed turn admission, not arbitrary host writers.

## Evidence

Extend the private `ma_operation.result_json` at admission with source prompt, participants, policy and plan binding. Old rows cannot qualify. In `AgentTurnExecution`, under the session and turn locks, verify the active delegation, grants, generation, registered storage and READY checkout. Use the restricted Git runner on the linked checkout, not model text. Freeze a full commit and checkout identity with the event epoch and cursor in the terminal transaction before releasing dispatch. A lost lease rolls back both writes. Missing proof means no delivery, never a later HEAD sample.

Settlement, follow-up admission and intake lock the two sessions in ascending ID order. Settlement first reads the candidate parent to establish that order and rechecks the delegation under lock. A changed parent invalidates the proof. Exercise both ID orders with a competing transaction holding the first session lock.

## Consumption and acceptance

`JdbcLocalDelivery.current` checks the exact settled `sent` child and current authority in the caller transaction. Both the journal and its SQL projection must show `accepted` or `consumed`: consuming a notification does not revoke the commit. A foreground `first-turn` is not a confirmed delivery. Current means the last admitted target turn by database identity, not relay order; a newer unconfirmed turn masks history. Recheck physical identity without resolving HEAD. A5 must independently authorize intake, compare repository identity and verify object availability. No object retention guarantee. Test real Git with H2 and MySQL 8.4, delayed relay, reader reconstruction, lost proof and later turns. Full Hosted restart remains a separate gate.
