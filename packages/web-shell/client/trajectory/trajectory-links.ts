/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonMessage,
  DaemonMessageToolCall,
} from '../adapters/messageTypes';
import type { TrajectoryRow, TrajectoryToolRow } from './types';
import type { TrajectoryPageLoader } from './useTrajectoryWindow';

export type ChatTarget =
  | { callId: string; records?: readonly string[]; requireRecords?: boolean }
  | { records: readonly string[]; segmentId?: string };

export interface TrajectoryNavigation {
  sessionId: string;
  loader: TrajectoryPageLoader;
  target?: ChatTarget;
  consume: () => void;
  locate: (row: TrajectoryRow) => boolean | Promise<boolean>;
}

function intersects(
  ids: readonly string[] | undefined,
  records: readonly string[],
) {
  return ids?.some((id) => id.trim() && records.includes(id));
}

function segmentMatches(left: string | undefined, right: string | undefined) {
  if (!left || !right) return true;
  return left === right;
}

/**
 * A call id is only unique within the window that produced it: two loaded
 * windows can each carry one `call_1`. When both sides know their persisted
 * records, differing records mean different occurrences, not a match. A side
 * with no records (older transcripts) falls back to the id alone.
 */
function sameOccurrence(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
) {
  if (!left?.length || !right?.length) return true;
  return intersects(left, right);
}

export function trajectoryTarget(
  rows: readonly TrajectoryRow[],
  target: ChatTarget,
) {
  const targetCallId = 'callId' in target ? target.callId.trim() : '';
  const matches = rows.filter((row) =>
    'callId' in target
      ? row.kind === 'tool' &&
        targetCallId.length > 0 &&
        row.block.toolCallId.trim() === targetCallId &&
        (target.requireRecords
          ? intersects(row.block.sourceRecordIds, target.records ?? [])
          : sameOccurrence(row.block.sourceRecordIds, target.records))
      : row.kind === 'message' &&
        !row.thought &&
        intersects(row.block.sourceRecordIds, target.records) &&
        segmentMatches(row.block.segmentId, target.segmentId),
  );
  return matches.length === 1 ? matches[0]?.key : undefined;
}

export function chatTarget(
  messages: readonly DaemonMessage[],
  row: TrajectoryRow,
) {
  if (row.kind === 'tool') {
    const callId = row.block.toolCallId.trim();
    if (!callId) return;
    const rowRecords = row.block.sourceRecordIds;
    const matches: Array<{ id: string; callId: string }> = [];
    function visit(
      tool: DaemonMessageToolCall,
      id: string,
      messageRecords: readonly string[] | undefined,
    ) {
      const idMatches =
        tool.callId.trim() === callId ||
        (tool.toolCallId !== undefined && tool.toolCallId.trim() === callId);
      if (
        idMatches &&
        sameOccurrence(tool.sourceRecordIds ?? messageRecords, rowRecords)
      ) {
        matches.push({ id, callId: tool.callId });
      }
      tool.subTools?.forEach((child) => visit(child, id, messageRecords));
    }
    for (const message of messages) {
      if (
        message.role === 'tool_group' &&
        sameOccurrence(message.sourceRecordIds, rowRecords)
      )
        message.tools.forEach((tool) =>
          visit(tool, message.id, message.sourceRecordIds),
        );
    }
    // A folded compact group can carry the same call id twice (a retry or
    // parallel reuse inside one run); the group is a single scroll
    // destination, so count distinct messages rather than tool hits.
    const destinations = [...new Set(matches.map((match) => match.id))];
    if (destinations.length !== 1) return undefined;
    const matchedCallIds = [...new Set(matches.map((match) => match.callId))];
    return {
      id: destinations[0]!,
      callId: matchedCallIds.length === 1 ? matchedCallIds[0] : undefined,
      records: rowRecords,
    };
  }
  if (row.kind !== 'user' && row.kind !== 'message') return;
  const role =
    row.kind === 'user' ? 'user' : row.thought ? 'thinking' : 'assistant';
  const segmentId = row.kind === 'message' ? row.block.segmentId : undefined;
  const matches = messages.filter(
    (message) =>
      message.role === role &&
      intersects(message.sourceRecordIds, row.block.sourceRecordIds ?? []) &&
      segmentMatches(message.segmentId, segmentId),
  );
  if (matches.length === 1)
    return {
      id: matches[0]!.id,
      callId: undefined,
      records: row.block.sourceRecordIds,
    };
  // Compact mode folds a thought into the adjacent tool group, so the
  // standalone `thinking` row no longer exists. Resolve to the group that
  // carries the thought's persisted records; its synthetic id is a real
  // display item, so the transcript can scroll to it.
  if (row.kind === 'message' && row.thought && matches.length === 0) {
    const folded = messages.filter(
      (message) =>
        message.role === 'tool_group' &&
        message.thoughts?.some(
          (thought) =>
            intersects(
              thought.sourceRecordIds,
              row.block.sourceRecordIds ?? [],
            ) && segmentMatches(thought.segmentId, segmentId),
        ),
    );
    if (folded.length === 1)
      return {
        id: folded[0]!.id,
        callId: undefined,
        records: row.block.sourceRecordIds,
      };
  }
  return undefined;
}

export function parallelGroup(
  rows: readonly TrajectoryRow[],
  selected: TrajectoryToolRow,
) {
  const spans = rows
    .flatMap((row) => {
      if (
        row.kind !== 'tool' ||
        row.turnIndex !== selected.turnIndex ||
        row.block.parentToolCallId !== selected.block.parentToolCallId ||
        row.depth !== selected.depth
      )
        return [];
      const start = row.timing?.startedAt;
      if (start === undefined || !Number.isFinite(start) || !row.timing)
        return [];
      const end = start + row.timing.durationMs;
      return Number.isFinite(end) && end > start ? [{ row, start, end }] : [];
    })
    .sort((a, b) => a.start - b.start);
  let members: TrajectoryToolRow[] = [];
  let start = 0;
  let end = -Infinity;
  for (const span of spans) {
    if (span.start >= end) {
      if (members.includes(selected)) break;
      members = [];
      start = span.start;
    }
    members.push(span.row);
    end = Math.max(end, span.end);
  }
  return members.length > 1 && members.includes(selected)
    ? { members, durationMs: end - start }
    : undefined;
}
