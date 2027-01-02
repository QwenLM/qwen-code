# Streaming Codex inside a Qwen session

[English](codex-session-streaming.md) | [简体中文](codex-session-streaming.zh-CN.md)

## Problem and scope

The session adapter waits for completed messages and mixes reasoning content into summaries. The one-shot executor reports only a round result. Keep both transports, permissions, ephemeral policy and existing panels; no new session, settings or continuation.

## Design

Share a per-turn item reducer between `codex-app-server.ts` and `codex-subagent-executor.ts`. Match thread and turn before dispatch, including notifications racing the start reply. Key progress by item and summary index. Stream only `item/agentMessage/delta` and `item/reasoning/summaryTextDelta`; never forward raw reasoning or tool payloads wholesale. Completion supplies a missing suffix or the whole legacy message. An append-only stream cannot retract edits; the completed `final_answer` (otherwise an unphased answer) wins over previews and commentary.

Map command, file and MCP lifecycles to session steps or paired Agent tool events. Carry optional `success` on finalized responses: an explicit failure persists as an error instead of replaying as a success; absent values preserve existing behavior. `SubAgentTracker` forwards `STREAM_TEXT` and tools under the parent call. `SubAgentPanel` prefers the structured result over mixed live content. The default main transcript drops children. `SubagentDetail` subscribes to a virtual session backed by the JSONL writer and its stream sidecar. A live subscriber skips canonical records for streamed rounds, so reattach the Codex detail once on settlement to recover the authoritative answer even if the final sidecar flush was missed. Show Codex summaries in `session-agent-live-runs` without revealing other programs’ thoughts.

## Acceptance

Pause a fixture mid-turn: previews and running tools must be observable before completion. Check interleaved IDs, summary privacy, completed-only peers, failures and cancellation. Late frames must not change results or leave live tools open. Verify both Web Shell consumers and existing approval tests. No open protocol changes.
