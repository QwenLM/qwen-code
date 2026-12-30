# S9b: Direct task ownership by a Skill invocation

[English](skill-execution-ownership.md) | [简体中文](skill-execution-ownership.zh-CN.md)

**Proposal only · baseline `d8d621f0d474c`.** No production fields, protocol changes, model instructions, extra requests or changes to task control. The identities below describe evidence, not a wire schema.

## Problem and observed boundaries

[Invocation metadata](skill-invocation-metadata.md) identifies a call. [Call state](web-shell-skill-call-states.md) describes its result. Neither answers “which tasks did this invocation launch?”

- [Core Skill](../../packages/core/src/tools/skill.ts) returns instructions or reuse information (`loaded`, `reused`); `query` is discovery and `command` reports delegation to a command executor, not a task receipt. The [CLI loader](../../packages/cli/src/services/SkillCommandLoader.ts) returns `submit_prompt`. A subsequent model decision to launch work is independent, even if the instructions requested it.
- [Agent](../../packages/core/src/tools/agent/agent.ts) registers `agentId` and can record `parentAgentId` for agent lineage. Its display can collect `skills` from child tool calls: Agent uses Skill, not Skill launches Agent. A name list cannot identify individual invocations.
- [Workflow](../../packages/core/src/tools/workflow/workflow.ts) calls `WorkflowRunner.start` and gets `handle.runId`. [Shell](../../packages/core/src/tools/shell.ts) registers `shellId` on background launch or handoff. As with Agent, `toolUseId` when supplied identifies the launching tool call, not an enclosing Skill. Background is a mode for Agent and Workflow, not another task to count.
- [Harness fork](../../packages/harness/core/src/tools/activate-skill.ts) is a candidate only. Both `executeForkedSkillDirect` and the tool path reach `runForkedSkillCore`, which creates `agentId` for an isolated loop. The direct path bypasses the tool lifecycle. Neither a name-based `hookAgentId` nor `forked` proves a durable invocation-to-run mapping. This is not evidence of registration in Core. Do not edit `packages/harness/**`; any integration requires an upstream contract and sync.

## Decision: record at direct dispatch only

The trusted Skill dispatcher knows why a task starts; the task runtime knows which execution it accepted and how it ends. Require both. A future dispatcher must pass a private, invocation-local reference only to the explicit launch operation. On acceptance, bind it to the runtime receipt in the owning session's durable history before publishing a link. A launch rejected before acceptance has no child. Never inherit the reference through ambient session state or propagate it to descendants.

- Scope both ends by the owning workspace/runtime namespace, session and originating execution stream (root or specific subagent). Resolve against that owner, not the currently selected workspace. A restart must recover the same logical namespace; a reused process ID is not identity.
- Anchor the invocation to the recorded Skill tool call (`callId` within its recorded turn) or resolved manual activation (`promptId` for a single Skill). A stack needs a stable recorded member identity; ambiguous or missing anchors are ineligible. Separate repeated calls, including retries that create new invocations.
- Identify a direct child by kind and native execution ID (`agentId`, `runId` or `shellId`) in that scope. Require a durable attempt discriminator if a handle can be reused for a new execution. Resume of the same execution and foreground-to-background handoff preserve membership. Count a Workflow once, not its internal agents. No automatic adoption of other background task kinds.

## Membership and completion

The dispatcher alone closes enrollment, after all launch decisions settle, including rejection and cancellation. Persist a final manifest of distinct accepted children and whether dispatch finished cleanly. Early links can show individual progress but cannot prove completeness. An interrupted write or uncertain acceptance leaves enrollment unconfirmed; never close it on timeout, turn end or first completion.

For example, if Agent A finishes before Workflow B is accepted, A's success cannot finish the group. After closure, paused B is still pending. Only a nonempty closed set with authoritative terminal outcomes for every member has ended. Report success only for clean dispatch and all successes; preserve failures and cancellations separately, including partial launch failure. Cancellation requests are not terminal acknowledgments. An empty set has no task outcome. Task outcomes never certify the user's goal or rewrite activation state.

## Replay, privacy and fallback

Deduplicate by the scoped invocation and child pair. Replaying an identical close is a no-op. Reconcile out-of-order evidence against the final manifest and authoritative task records; late running updates cannot reopen a terminal attempt. Conflicting owners, inconsistent manifests or irreconcilable outcomes invalidate the affected attribution or aggregate rather than choosing the latest arrival.

On cold restore, read validated session evidence and same-owner durable task outcomes, not a process-local cache. Never relaunch work. A missing outcome stays unknown, not running or successful. If ownership cannot be proven, retain only the existing call state, without a task link or inferred progress. Legacy history needs no migration or backfill. Never match by name, text, time, same turn, adjacency or the last loaded Skill.

Keep only opaque scoped references, membership closure and minimal outcome categories needed for replay. Reuse existing records; do not copy arguments, prompts, Skill bodies, paths, output or raw errors. Apply session retention, deletion and access checks; links grant no permissions. Do not expose internal IDs in public shares or model context.

## Feasibility and acceptance

At this baseline the checked ordinary paths support activation evidence only. Defer positive links until a direct producer can supply stable anchors, accepted receipts, closure and recoverable outcomes. The first candidate to evaluate upstream is a single fork; verify identity on both entry paths and durable terminal reporting before enabling it. Workflow and background adapters need their own direct producers, not inference from registry entries.

Future verification must compare live and cold replay:

1. Load twice, query, delegate a command, run an unrelated same-turn Agent and invoke a Skill inside it. Expect no forward links, no extra model traffic and unchanged legacy cards.
2. Dispatch two children directly; reorder and duplicate receipts, closure and outcomes. Expect exactly two members, no premature completion and identical final results. Exercise mixed failure, cancellation, empty enrollment, handoff and resume.
3. Restart before closure and after closure with one outcome missing. Neither case reports success or restarts a task. Restore complete evidence and recover the same result once.
4. Reuse IDs across workspaces, sessions, streams and attempts; inject conflicting ownership and ambiguous stack entries. Expect no cross-link, no sensitive payloads and no fallback to another runtime.
