# Inbox Agent phase one: execution and verification (S6)

[English](inbox-agent-phase1-s6.md) | [简体中文](inbox-agent-phase1-s6.zh-CN.md)

## Gap and scope

[S0](inbox-agent-phase1.md) separates proposals from authorization. Neither a model reply nor an in-memory prompt acknowledgement proves durable admission. S6 supplies local runner hooks, not server registration or a new manual execution path.

## Admission

`case-execution.ts` projects Case work for S2. Bind S5 decisions to a trusted snapshot and head. Register `maintain_pr` only for Agent policies and decisions, not manual prompts. Under the shared executor lock check current configured projects, trust, revision, policy intersection, evidence, S4 ownership, watches and S2 budget. Persist the exact target before admission. Only a fresh key may enter a restricted, durable adapter. No free text, model rationale or event body goes to the worker. Approval cannot override missing capabilities. Creation binds once and replans. Archive uses S4 cooldown and suppression and the executor audit and undo path, and requires recorded merged or closed PR bindings for the target. Check full admission before closing the session, then keep runtime, permission and storage-ownership checks after close without re-probing the target's online state. If the closed target invalidates the snapshot provider, reuse the just-validated pre-close context while rechecking identity, permissions and stored evidence, and re-verify other sessions' PR bindings and watches with only the closed target allowed offline; pause when ownership cannot be verified. Record archive success separately from follow-up maintenance errors and keep the receipt and undo capability. Every archive path records sanitized maintenance detail on succeeded audits while preserving undo.

## Recovery and acceptance

`case-store.ts` retains private intent data. Reconcile by key without replay. Correlate own turns rather than starting new work. A terminal turn requires fresh, complete evidence for the same PR including current-head checks, conflicts, review state and targeted threads. Missing evidence cannot pass. Replan bounded failures; escalate at the limit. Persist outcomes and confirmed undo. Persist decisive archive outcomes in the case journal before audit history can rotate, and register the receipt from the durable strict archive result even if the audit proof rotates before acceptance; missing proof for unknown delivery keeps it quarantined. Single daemon writer only.

## Verification and handoff

Use temporary journals and isolated runtimes. Assert one admission under contention, zero after stale evidence, pause or revocation, no replay after uncertain delivery or restart, and no completion from receipts alone. V1 must supply authoritative snapshots, restricted admission and durable lookup, drive reconciliation and refresh, and verify real daemon integration. Leave unsupported operations disabled. Supply complete version-bound `prSignals` for local preview. A single event can carry several signals; intersect all matching policies. `behind` blocks maintenance and completion. `snapshot` and post-turn `result` must independently cover `coveredRefs`; eviction alone proves nothing. `targetCurrent` must synchronously detect changes to S4 eligibility and `admit` must call `assertCurrent` immediately before committing. Count each reservation against the attempt limit. A known unsent operation or failed archive releases its slot; unknown delivery remains quarantined. Reconcile archive outcomes even after audit-history rotation, and reconcile `verifying` during cooldown and after undo, not only S2 running rows.
