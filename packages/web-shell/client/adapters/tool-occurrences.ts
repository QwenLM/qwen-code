/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonTranscriptBlock,
  DaemonUiEvent,
} from '@qwen-code/sdk/daemon';

// The reducer needs a segment on both sides of a collision. A replay window
// may start with a result; later updates must still join the current call.
export function stampReplayTool(
  event: DaemonUiEvent,
  seen: Set<string>,
  create: boolean,
) {
  if (event.type !== 'tool.update' || event.nameOnly) return;
  if (!create && seen.has(event.toolCallId)) return;
  seen.add(event.toolCallId);
  const record = event.sourceRecordIds?.find((id) => id.trim());
  if (record && !event.segmentId)
    event.segmentId = create
      ? `replay-tool:${record}`
      : `replay-continuation:${record}`;
}

interface Occurrence {
  key: string;
  turn: number;
  segment?: string;
  terminal: boolean;
  recorded: boolean;
}

// Local keys isolate permission, timing and result frames before projection.
// The original blocks remain the source of producer IDs for trajectory links.
export function distinguishToolCalls(
  blocks: readonly DaemonTranscriptBlock[],
  permissionEnded: (resolution: string) => boolean,
) {
  const latest = new Map<string, Occurrence>();
  const segments = new Map<string, Occurrence>();
  const records = new Map<string, Occurrence>();
  let turn = 0;
  let result: DaemonTranscriptBlock[] | undefined;
  let reserved: Set<string> | undefined;
  for (const [index, block] of blocks.entries()) {
    if (block.kind === 'user' && !block.backgroundTurn && !block.meta?.source)
      turn++;
    const parent = 'parentToolCallId' in block && block.parentToolCallId;
    const parentKey = parent && latest.get(parent)?.key;
    if (parentKey && parentKey !== parent && 'parentToolCallId' in block) {
      result ??= blocks.slice();
      result[index] = { ...block, parentToolCallId: parentKey };
    }
    if (block.kind !== 'tool' && block.kind !== 'permission') continue;
    const id = block.toolCallId;
    if (!id) continue;
    // An older page may supply the missing start of this same call.
    const segment =
      block.kind === 'tool' &&
      !block.segmentId?.startsWith('replay-continuation:')
        ? block.segmentId?.trim()
        : undefined;
    const segmentKey = segment && JSON.stringify([id, segment]);
    const keys =
      block.sourceRecordIds
        ?.filter((record) => record.trim())
        .map((record) => JSON.stringify([id, record])) ?? [];
    const previous = latest.get(id);
    let call = segmentKey ? segments.get(segmentKey) : undefined;
    if (!call && !segment)
      call = keys.map((key) => records.get(key)).find(Boolean);
    if (!call) {
      // Daemon start and result can have disjoint records. Without stable
      // segments, split only after a terminal call and a new user turn.
      const separate =
        previous &&
        (previous.segment && segment
          ? previous.segment !== segment
          : previous.turn !== turn &&
            previous.terminal &&
            (block.kind === 'permission' ||
              segment ||
              (previous.recorded && keys.length > 0)) &&
            !keys.some((key) => records.get(key) === previous));
      if (!previous || separate) {
        let key = id;
        if (previous) {
          reserved ??= new Set(
            blocks.flatMap((b) =>
              (b.kind === 'tool' || b.kind === 'permission') && b.toolCallId
                ? [b.toolCallId]
                : [],
            ),
          );
          key = JSON.stringify([id, block.id]);
          while (reserved.has(key)) key += ':';
          reserved.add(key);
        }
        call = { key, turn, terminal: false, recorded: false };
        latest.set(id, call);
      } else call = previous;
      if (segmentKey) {
        call.segment = segment;
        segments.set(segmentKey, call);
      }
    }
    for (const key of keys) records.set(key, call);
    if (keys.length) call.recorded = true;
    if (block.kind === 'tool')
      call.terminal = ['completed', 'failed', 'cancelled', 'canceled'].includes(
        block.status,
      );
    if (
      block.kind === 'permission' &&
      block.resolved &&
      permissionEnded(block.resolved)
    )
      call.terminal = true;
    if (call.key === id) continue;
    result ??= blocks.slice();
    const current = result[index];
    if (current.kind === 'tool')
      result[index] = { ...current, toolCallId: call.key };
    if (current.kind === 'permission')
      result[index] = {
        ...current,
        toolCallId: call.key,
        ...(typeof current.toolCall === 'object' &&
          current.toolCall !== null && {
            toolCall: { ...current.toolCall, toolCallId: call.key },
          }),
      };
  }
  return result ?? blocks;
}
