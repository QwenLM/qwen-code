# Inbox Agent phase one S5: local authority and bounded decisions

[English](inbox-agent-phase1-s5.md) | [简体中文](inbox-agent-phase1-s5.zh-CN.md)

## Gap and scope

Manual Copilot proposes batches, not revision-bound Case decisions. [S0](inbox-agent-phase1.md) adds a separate planner and process-global preview. No server wiring, settings writes, execution or change to manual confirmation here.

## Design

- `policy.ts` takes validated operator settings. Intersect enabled matches and all Case events, with the lowest mode and an assist ceiling for unmatched events. Use version-bound PR facts, never summary text. Different nonempty instructions are conservatively treated as conflicting; this may over-escalate and cannot detect contradictions within one instruction.
- `knowledge.ts` selects only the trusted project. Limit to 8 excerpts of 4096 bytes each. Reject unsafe or unavailable sources rather than silently changing context.
- `case-plan.ts` uses the `plan.ts` registry and one stateless text completion. `conversation-model.ts` requires explicit normal termination (`stop`, `end_turn`, `STOP`) only for Case decisions. S4 supplies only currently eligible options for the entire Case and a unique checked target. Filter by configuration and evidence before prompting. No cleanup playbook. Only the server binds revisions, identity and target. Explanations are display data, never execution input.
- `routes/inbox-agent-preview.ts` uses both gates, S1 validation and a fresh local snapshot. Match draft settings within currently visible scope without reading knowledge or calling a model.

## Acceptance and handoff

Test conflicts, stale and cross-project facts, traversal and links, invalid replies, missing evidence, HTTP denial and successful local preview; rerun manual planning. V1 must supply fresh trust, model registration, budgets and cancellation; S4/S6 must prove eligibility, completion and archive conditions and recheck under lock. No automatic execution is enabled by this slice.
