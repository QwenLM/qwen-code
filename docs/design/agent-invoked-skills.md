# Skills called by an Agent

[English](agent-invoked-skills.md) | [简体中文](agent-invoked-skills.zh-CN.md)

## Problem and scope

`SubAgentTracker` attaches the Agent call ID as `parentToolCallId` to live child calls. The workspace uses summary mode: the bridge drops child frames and `toolCalls`, and recording strips nested arguments. A tool name alone cannot distinguish discovery from invocation. Session Workflow `skills` has no call IDs. None of these signals establish that a skill launched a task.

## Design

In core `agent.ts`, capture `{ callId, skill }` on the owning `AgentResultDisplay.skillCalls` from actual `TOOL_CALL` events only. Exclude queries, invalid or credential-like names and missing IDs. Keep up to 32 pairs, with names up to 128 characters and IDs up to 256; skip oversized values rather than truncate identity. Store no arguments or results in this list. `chatRecordingService.ts` clears `toolCalls` but keeps the list on the parent `task_execution` result. ACP, the `DaemonSessionProvider.tsx` projection and the SDK `transcript.ts` summary allowlist retain the list without retaining child frames.

Web `agentSkillCalls(parent)` reads one Agent (`agent` or legacy `task`) at a time. Combine its recorded list with direct `subTools` having an exact parent ID and automatic Skill invocation metadata. SDK reduction and Web merging distinguish sibling Agents even when providers reuse child call IDs. Deduplicate within this parent by child ID, omitting conflicting names in the available evidence. Never join by name, prompt, time or agent path. The caller keeps each parent within its session. An empty list means unknown, not zero executions.

## Limits and acceptance

Verify interleaved parents, repeated names, repeated frames, independent sessions reusing IDs, discovery, malformed and legacy data, full live updates and summary replay. Summary evidence arrives with the parent result, not as a new live stream. Detached activity after that snapshot is not reconstructed. A request is not proof of successful activation. No model, schema, timing, rendering, export or Harness changes. No open protocol decisions.
