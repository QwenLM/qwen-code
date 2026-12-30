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
import { resolveToolCallName } from '../../adapters/toolClassification.js';
import { WEB_SHELL_HISTORY_PAGE_SIZE } from '../../constants/sessions.js';
import { isRecord } from './httpErrors.js';

type Timings = Map<string, DaemonTranscriptTimingMeta | null>;
type Result = Pick<
  DaemonUiToolUpdateEvent,
  'status' | 'promptId' | 'durationMs' | 'sourceRecordIds'
>;
export type SkillTimingPatches = Map<
  string,
  { callId: string; durationMs: number; status: Result['status'] }
>;
export interface SkillReplayTimings {
  sessionId: string;
  timings: Timings;
  results: Map<string, Result>;
}

export function skillReplayTiming(sessionId: string) {
  const starts = new Map<string, string | undefined>();
  const results = new Map<string, Result | null>();
  let timings: Timings = new Map();
  let atEdge = true;
  let leading: SkillReplayTimings | undefined;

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

  function flush(
    hardBoundary: boolean,
    newer?: SkillReplayTimings,
    patches?: SkillTimingPatches,
  ) {
    const carry = new Map<string, Result>();
    for (const [id, result] of results) {
      const timing = timings.get(id);
      timings.delete(id);
      if (!result || result.durationMs !== undefined) continue;
      const record = result.sourceRecordIds?.[0];
      if (
        timing === undefined &&
        atEdge &&
        !hardBoundary &&
        !starts.has(id) &&
        record
      ) {
        carry.set(id, {
          status: result.status,
          promptId: result.promptId,
          sourceRecordIds: [record],
        });
      }
      if (
        !timing ||
        (result.promptId?.includes('########') &&
          timing.promptId &&
          result.promptId !== timing.promptId)
      )
        continue;
      const matches =
        result.status === 'completed'
          ? timing.toolStatus === 'success'
          : timing.toolStatus === 'error' || timing.toolStatus === 'cancelled';
      if (!matches) continue;
      if (newer?.results.has(id)) {
        if (record)
          patches?.set(record, {
            callId: id,
            durationMs: timing.durationMs,
            status: result.status,
          });
      } else result.durationMs = timing.durationMs;
    }
    // Only a partial prefix can overlap the next older page. A start in
    // this segment owns its sample even if the result was filtered out.
    for (const id of starts.keys()) timings.delete(id);
    const size = timings.size + carry.size;
    if (
      atEdge &&
      !hardBoundary &&
      size &&
      size <= WEB_SHELL_HISTORY_PAGE_SIZE
    ) {
      leading = { sessionId, timings, results: carry };
    }
    atEdge = false;
    starts.clear();
    results.clear();
    timings = new Map();
  }

  return {
    observe(event: DaemonEvent, normalized: readonly DaemonUiEvent[]) {
      const update = getSessionUpdatePayload(event.data);
      if (
        (isRecord(event.data) &&
          event.data['sessionId'] !== undefined &&
          event.data['sessionId'] !== sessionId) ||
        (update?.['sessionId'] !== undefined &&
          update['sessionId'] !== sessionId)
      )
        return;
      if (
        event.type === 'turn_complete' ||
        event.type === 'turn_error' ||
        event.type === 'history_truncated'
      ) {
        flush(true);
        return;
      }
      if (event.type !== 'session_update' || !update) return;
      const kind = update['sessionUpdate'];
      if (kind === 'user_message_chunk') {
        flush(false);
        return;
      }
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
        if (item.type !== 'tool.update' || item.nameOnly) continue;
        const id = item.toolCallId;
        const name = resolveToolCallName(item.toolName, item.rawInput);
        const topLevel = !item.parentToolCallId && !item.subagentId;
        const record = item.sourceRecordIds?.[0];
        if (kind === 'tool_call') {
          const previous = starts.get(id);
          const duplicate = record && record === previous;
          if (
            !topLevel ||
            name !== 'skill' ||
            (starts.has(id) && !duplicate) ||
            (results.has(id) && !duplicate)
          ) {
            results.set(id, null);
          }
          starts.set(id, record);
        }
        // The SDK coalesces bare call IDs across turns. Use the same
        // persisted occurrence for start and result, not two record IDs.
        const skill =
          topLevel &&
          (name === 'skill' || (name === 'tool_call' && starts.has(id)));
        if (skill && results.get(id) !== null) {
          const occurrence = starts.get(id) ?? record;
          if (occurrence) item.segmentId ??= occurrence;
        }
        if (item.status !== 'completed' && item.status !== 'failed') continue;
        // Stateless replay finalizes a dangling start as a failed update
        // sourced from the assistant record, not a persisted tool result.
        if (kind === 'tool_call_update' && record && record === starts.get(id))
          continue;
        if (!skill) {
          results.set(id, null);
          continue;
        }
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
    finish(
      newer?: SkillReplayTimings,
      patches?: SkillTimingPatches,
    ): SkillReplayTimings | undefined {
      if (newer?.sessionId === sessionId) {
        newer.timings.forEach(remember);
        for (const [id, result] of newer.results) {
          results.set(id, results.has(id) ? null : result);
        }
        flush(false, newer, patches);
      } else flush(false);
      return leading;
    },
  };
}
