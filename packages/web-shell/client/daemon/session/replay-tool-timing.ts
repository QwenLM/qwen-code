/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  extractTranscriptTiming,
  getSessionUpdatePayload,
} from '@qwen-code/sdk-protocol';
import type {
  DaemonEvent,
  DaemonTranscriptTimingMeta,
  DaemonUiEvent,
} from '@qwen-code/sdk/daemon';
import {
  resolveToolCallName,
  subagentIdFromPromptId,
} from '../../adapters/toolClassification.js';

// Replay writes an empty timing chunk between the call and its result.
// Keep the join local to this replay batch, never the live SSE stream.
export function createReplayToolTiming() {
  const pending = new Map<
    string,
    { name?: string; resolved?: string; timing?: DaemonTranscriptTimingMeta }
  >();
  return (event: DaemonEvent, normalized: DaemonUiEvent[]) => {
    if (event.type !== 'session_update') return;
    const update = getSessionUpdatePayload(event.data);
    if (update?.['sessionUpdate'] === 'agent_message_chunk') {
      const timing = extractTranscriptTiming(update);
      if (
        timing?.kind !== 'tool' ||
        !timing.callId ||
        timing.subagentId !== undefined ||
        subagentIdFromPromptId(timing.promptId) !== undefined
      ) {
        return;
      }
      const call = pending.get(timing.callId);
      if (
        call &&
        !call.timing &&
        (timing.toolName === undefined ||
          timing.toolName === call.name ||
          timing.toolName === call.resolved)
      ) {
        call.timing = timing;
      }
      return;
    }
    for (const tool of normalized) {
      if (
        tool.type !== 'tool.update' ||
        tool.nameOnly ||
        tool.parentToolCallId ||
        tool.subagentId
      ) {
        continue;
      }
      if (
        update?.['sessionUpdate'] === 'tool_call' &&
        (tool.status === 'in_progress' || tool.status === 'pending')
      ) {
        pending.set(tool.toolCallId, {
          name: tool.toolName,
          resolved: resolveToolCallName(tool.toolName, tool.rawInput),
        });
      } else if (
        tool.status === 'completed' ||
        tool.status === 'failed' ||
        tool.status === 'cancelled' ||
        tool.status === 'canceled'
      ) {
        const timing = pending.get(tool.toolCallId)?.timing;
        pending.delete(tool.toolCallId);
        if (!timing || tool.durationMs !== undefined) continue;
        tool.durationMs = timing.durationMs;
        if (timing.startedAt !== undefined) tool.startedAt ??= timing.startedAt;
      }
    }
  };
}
