/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  extractTranscriptTiming,
  getSessionUpdatePayload,
  type DaemonEvent,
  type DaemonTranscriptTimingMeta,
  type DaemonUiEvent,
  type DaemonUiToolUpdateEvent,
} from '@qwen-code/sdk/daemon';
import { WEB_SHELL_HISTORY_PAGE_SIZE } from '../../constants/sessions.js';
import { isRecord } from './httpErrors.js';

type Timings = Map<string, DaemonTranscriptTimingMeta | null>;
export interface SkillReplayTimings {
  sessionId: string;
  timings: Timings;
}

export function skillReplayTiming(sessionId: string) {
  const results = new Map<string, DaemonUiToolUpdateEvent | null>();
  let timings: Timings = new Map();
  let leading: Timings | undefined;

  function remember(timing: DaemonTranscriptTimingMeta | null, id: string) {
    const prior = timings.get(id);
    const conflict =
      prior !== undefined &&
      (prior?.durationMs !== timing?.durationMs ||
        prior?.startedAt !== timing?.startedAt ||
        prior?.toolStatus !== timing?.toolStatus ||
        prior?.promptId !== timing?.promptId);
    timings.set(id, conflict ? null : timing);
  }

  function flush() {
    for (const [id, result] of results) {
      const timing = timings.get(id);
      timings.delete(id);
      if (!result || !timing || result.durationMs !== undefined) continue;
      if (
        result.promptId?.includes('########') &&
        timing.promptId &&
        result.promptId !== timing.promptId
      )
        continue;
      if (
        timing.toolStatus ===
        (result.status === 'completed' ? 'success' : 'error')
      ) {
        result.durationMs = timing.durationMs;
      }
    }
    results.clear();
    // Backward pages arrive newest first. Only the leading partial turn
    // can still have its tool results on the next (older) page.
    leading ??= timings;
    timings = new Map();
  }

  return {
    observe(event: DaemonEvent, normalized: readonly DaemonUiEvent[]) {
      if (
        event.type === 'turn_complete' ||
        event.type === 'turn_error' ||
        event.type === 'history_truncated'
      ) {
        flush();
        return;
      }
      if (event.type !== 'session_update' || !isRecord(event.data)) return;
      const update = getSessionUpdatePayload(event.data);
      if (!update) return;
      const kind = update['sessionUpdate'];
      if (kind === 'user_message_chunk') {
        flush();
        return;
      }
      if (
        (event.data['sessionId'] !== undefined &&
          event.data['sessionId'] !== sessionId) ||
        (update['sessionId'] !== undefined && update['sessionId'] !== sessionId)
      )
        return;
      if (kind === 'agent_message_chunk') {
        const timing = extractTranscriptTiming(update);
        if (
          timing?.kind !== 'tool' ||
          !timing.callId?.trim() ||
          timing.toolName !== 'skill' ||
          timing.subagentId ||
          /^[^#]*#[^#]+#\d+$/.test(timing.promptId ?? '') ||
          (timing.promptId?.includes('########') &&
            !timing.promptId.startsWith(`${sessionId}########`)) ||
          (timing.durationMs === 0 &&
            timing.toolStatus !== 'success' &&
            timing.startedAt === undefined)
        )
          return;
        remember(timing, timing.callId);
        return;
      }
      if (kind !== 'tool_call_update' && kind !== 'tool_call') return;
      for (const item of normalized) {
        if (
          item.type !== 'tool.update' ||
          item.nameOnly ||
          item.parentToolCallId ||
          item.subagentId ||
          item.toolName !== 'skill'
        )
          continue;
        if (item.status !== 'completed' && item.status !== 'failed') continue;
        const id = item.toolCallId;
        const prior = results.get(id);
        if (prior === undefined) results.set(id, item);
        else if (
          !prior?.sourceRecordIds?.length ||
          prior.sourceRecordIds[0] !== item.sourceRecordIds?.[0] ||
          prior.status !== item.status
        )
          results.set(id, null);
      }
    },
    finish(newer?: SkillReplayTimings): SkillReplayTimings | undefined {
      if (newer?.sessionId === sessionId) newer.timings.forEach(remember);
      flush();
      if (leading?.size && leading.size <= WEB_SHELL_HISTORY_PAGE_SIZE)
        return { sessionId, timings: leading };
      return undefined;
    },
  };
}
