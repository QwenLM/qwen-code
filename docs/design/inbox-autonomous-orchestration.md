# Event Inbox autonomous orchestration (#22553)

[English](inbox-autonomous-orchestration.md) | [简体中文](inbox-autonomous-orchestration.zh-CN.md)

## Problem and current state

Event Inbox already records decisions, verified outcomes and workspace experiences. The first slice learns a repeated preference to route PR work to an existing developer session and previews a local `SKILL.md` draft. The next slices need a shared contract for knowledge, skills, model routing and autonomy without allowing learning to grant authority.

## Goals

- Learn from explicit user input, corrections and verified outcomes.
- Route a task using an approved model + reasoning-effort pair, with bounded fallback.
- Turn mature, scoped experience into reviewable skill material without leaking evidence or credentials.
- Reduce interruptions only when the task is authorized, verified and reversible.
- Keep every learned decision inspectable, replayable and rollbackable.

## Design decisions

### Independent objects

`Event` describes what happened, `Case` describes work to solve, `Session` is where it runs, and `ModelProfile` is the model + effort used for a task. Knowledge and experience are evidence; policy and authorization remain the only authority for actions, workspaces, model pools and budgets.

### Conservative learning

A candidate must retain its workspace and event scope, source evidence, support and confidence. Ambiguous or conflicting input remains a draft needing review. A dispatch is not a success: promotion uses a verified outcome, not a sent prompt. Recent failures, rollbacks, duplicate dispatches and human takeover lower autonomy.

### Read-only knowledge preview

`POST /daemon/inbox/agent/manage/knowledge/preview` uses the process-global management gates (strict origin check, primary credential, no-store). It accepts only `workspaceId`, `eventKind`, optional `prSignal` for `pr_attention`, `source` (`user_preference` or `user_correction`) and `text` (1–4096 characters, nonblank). The manager checks live learning opt-in and trusted local workspace authorization before returning `{ drafts }`. A separate path avoids the management model, conversation state and proposal/apply flow.

Episodes record decisions about actions or sessions, not explicit model preferences. Evidence therefore stays empty; neither summaries nor caller-supplied evidence count. Only a future server-side explicit choice matching workspace, event, signal and routine could contribute. Tests must verify denied access, zero support, review-only conflicts and ambiguity, no raw text, no model calls and no writes.

### Model routing

A model pool contains ordered, enabled `modelServiceId` + canonical effort pairs. Resolver fallback is deterministic and stays inside the approved pool and cost boundary. Quota and service failures may choose the next approved pair; they never silently cross into a more expensive pool. The actual pair and fallback reason must be recorded.

### Skill lifecycle

Active experience can produce a local `SKILL.md` draft containing only scope, guidance, checks and stop conditions. Evidence IDs and raw event text are not exported. Preview/download is separate from install/enable. Automatic activation is a later, separately authorized step with validation and rollback.

### Autonomy ceiling

Autonomy is evaluated per routine with a hard ceiling supplied by authorization. The optimizer can keep, lower or raise a level only within that ceiling and only with sufficient verified samples. It cannot add actions, workspaces, model services, budgets or data-sharing destinations.

## Scope for this implementation wave

- Add a service-owned skill-draft contract and safe preview path.
- Add model-pool schema and deterministic candidate resolver.
- Add pure knowledge-capture candidates for explicit user input and corrections.
- Add a pure autonomy optimizer for replayable level recommendations.

Execution wiring, real provider quota inspection, automatic skill installation, automatic policy mutation and cross-pool upgrades are out of scope for this wave.

## Validation

Each slice has collocated unit tests. Integration checks must verify workspace authorization, bounded content, stable fingerprints, no implicit authority, no duplicate dispatch, verified-outcome gating and hard-ceiling enforcement. Re-run focused package tests, package typechecks, lint/format, build and bundle before integration.

## Acceptance criteria

1. Old Inbox settings and existing learning data continue to parse.
2. No learned item can authorize a new action, session, workspace, model pool, budget or data destination.
3. Model selection returns a complete model + effort pair or an explicit pause.
4. Skill drafts contain no evidence IDs, raw event summaries, credentials, tokens or auth headers.
5. Autonomy recommendations are deterministic, explainable and reversible.
6. Human interruptions decrease only after verified success and never by hiding unresolved failures.

## Open questions

- Which provider APIs expose reliable remaining quota and reset time?
- What verified-sample threshold is appropriate per routine and task complexity?
- Should skill installation be limited to workspace-local scope or also support user scope?
- How should cost estimates behave when a provider does not publish prices?
