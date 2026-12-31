/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  LOAD_REPLAY_MAX_BYTES,
  LOAD_REPLAY_MAX_UPDATES,
  LOAD_REPLAY_VERSION,
} from '@qwen-code/acp-protocol/child/load-replay.js';
import type { ProjectedChatRecord } from '@qwen-code/acp-protocol/transcript/index.js';
import {
  buildBulkLoadReplayEnvelope,
  LOAD_REPLAY_MAX_BYTES as SESSION_DATA_LOAD_REPLAY_MAX_BYTES,
  LOAD_REPLAY_MAX_UPDATES as SESSION_DATA_LOAD_REPLAY_MAX_UPDATES,
  LOAD_REPLAY_VERSION as SESSION_DATA_LOAD_REPLAY_VERSION,
  selectVisibleHistoryRecords,
} from './session-data.js';

describe('buildBulkLoadReplayEnvelope truncation and overflow', () => {
  it('shares load-replay envelope constants with @qwen-code/acp-protocol', () => {
    expect(SESSION_DATA_LOAD_REPLAY_VERSION).toBe(LOAD_REPLAY_VERSION);
    expect(SESSION_DATA_LOAD_REPLAY_MAX_BYTES).toBe(LOAD_REPLAY_MAX_BYTES);
    expect(SESSION_DATA_LOAD_REPLAY_MAX_UPDATES).toBe(LOAD_REPLAY_MAX_UPDATES);
  });

  it('drops mid-window orphan tool_call_update when truncating a multi-tool batch', () => {
    const loaded = {
      records: [],
      complete: true,
      updates: [
        {
          sessionUpdate: 'tool_call' as const,
          toolCallId: 'c1',
          title: 'Read 1',
          status: 'in_progress' as const,
        },
        {
          sessionUpdate: 'tool_call' as const,
          toolCallId: 'c2',
          title: 'Read 2',
          status: 'in_progress' as const,
        },
        {
          sessionUpdate: 'tool_call_update' as const,
          toolCallId: 'c1',
          status: 'completed' as const,
        },
        {
          sessionUpdate: 'tool_call_update' as const,
          toolCallId: 'c2',
          status: 'completed' as const,
        },
        {
          sessionUpdate: 'agent_message_chunk' as const,
          content: { type: 'text' as const, text: 'done' },
        },
      ],
    };

    const result = buildBulkLoadReplayEnvelope(loaded, [], { maxUpdates: 4 });
    expect(result.envelope.hasMore).toBe(true);
    expect(
      result.envelope.updates
        .filter((u) => u.sessionUpdate === 'tool_call_update')
        .map((u) => u.toolCallId),
    ).toEqual(['c2']);
  });

  it('binary-searches the minimal byte-budget drop and short-circuits overflowing notices', () => {
    const updates = Array.from({ length: 100 }, (_, i) => ({
      sessionUpdate: 'agent_message_chunk' as const,
      content: {
        type: 'text' as const,
        text: `msg-${String(i).padStart(3, '0')}`,
      },
    }));
    const fullBytes = Buffer.byteLength(
      JSON.stringify({ v: LOAD_REPLAY_VERSION, updates }),
      'utf8',
    );
    // Budget just 10 bytes below the full 100-item envelope: only 1 item should drop.
    const trimmed = buildBulkLoadReplayEnvelope(
      { records: [], complete: true, updates },
      [],
      { maxBytes: fullBytes - 10 },
    );
    expect(trimmed.envelope.hasMore).toBe(true);
    expect(trimmed.envelope.updates.length).toBe(99);

    const largeNotice = {
      taskId: 'b-large',
      update: {
        sessionUpdate: 'agent_message_chunk' as const,
        content: { type: 'text' as const, text: 'x'.repeat(200) },
      },
    };
    const tinyNotice = {
      taskId: 'b-tiny',
      update: {
        sessionUpdate: 'agent_message_chunk' as const,
        content: { type: 'text' as const, text: 'ok' },
      },
    };
    const overflow = buildBulkLoadReplayEnvelope(
      { records: [], complete: true, updates },
      [largeNotice, tinyNotice],
      { maxBytes: fullBytes + 80 },
    );
    expect(overflow.includedNotices).toEqual([]);
    expect(overflow.overflowNotices).toEqual([largeNotice, tinyNotice]);
  });

  it('trims leading orphan tool_call_update when truncating by maxUpdates and routes overflow notices', () => {
    const loaded = {
      records: [],
      complete: true,
      updates: [
        {
          sessionUpdate: 'tool_call' as const,
          toolCallId: 'c1',
          title: 'Read',
          status: 'in_progress' as const,
        },
        {
          sessionUpdate: 'tool_call_update' as const,
          toolCallId: 'c1',
          status: 'completed' as const,
        },
        {
          sessionUpdate: 'agent_message_chunk' as const,
          content: { type: 'text' as const, text: 'final answer' },
        },
      ],
    };
    const notice = {
      taskId: 'b-1',
      update: {
        sessionUpdate: 'agent_message_chunk' as const,
        content: {
          type: 'text' as const,
          text: 'Background shell b-1 was interrupted by daemon shutdown.',
        },
      },
    };

    const byUpdates = buildBulkLoadReplayEnvelope(loaded, [notice], {
      maxUpdates: 2,
    });
    expect(byUpdates.envelope.hasMore).toBe(true);
    expect(byUpdates.envelope.updates[0]?.sessionUpdate).toBe(
      'agent_message_chunk',
    );
    expect(byUpdates.includedNotices).toHaveLength(1);
    expect(byUpdates.overflowNotices).toHaveLength(0);

    const byBytes = buildBulkLoadReplayEnvelope(loaded, [notice], {
      maxBytes: 120,
    });
    expect(byBytes.envelope.hasMore).toBe(true);
    expect(byBytes.includedNotices).toHaveLength(0);
    expect(byBytes.overflowNotices).toEqual([notice]);
  });

  it('defaults maxBytes to the unpaged 64 MiB ceiling so 32-64 MiB histories arrive whole', () => {
    // 34 updates of ~1 MiB each (~34 MiB total): above 32 MiB, below 64 MiB - 4 KiB.
    const payload = 'a'.repeat(1024 * 1024);
    const updates = Array.from({ length: 34 }, () => ({
      sessionUpdate: 'agent_message_chunk' as const,
      content: { type: 'text' as const, text: payload },
    }));
    const result = buildBulkLoadReplayEnvelope(
      { records: [], complete: true, updates },
      [],
    );
    expect(result.envelope.hasMore).toBeUndefined();
    expect(result.envelope.updates).toHaveLength(34);
  });

  it('marks partial and replayError when loaded transcript is incomplete', () => {
    const result = buildBulkLoadReplayEnvelope(
      { records: [], complete: false, updates: [] },
      [],
    );
    expect(result.envelope.partial).toBe(true);
    expect(result.envelope.replayError).toBe(
      'Transcript file ended unexpectedly',
    );
  });
});

describe('selectVisibleHistoryRecords', () => {
  const makeRecord = (
    overrides: Omit<Partial<ProjectedChatRecord>, 'subtype'> & {
      uuid: string;
      subtype?: string;
    },
  ): ProjectedChatRecord =>
    ({
      parentUuid: null,
      sessionId: '11111111-1111-4111-8111-111111111111',
      version: '1.0.0',
      timestamp: '2026-12-30T00:00:00.000Z',
      type: 'user',
      cwd: '/work',
      ...overrides,
    }) as ProjectedChatRecord;

  it('hides forkedFrom records when hideInheritedHistory is true and keeps them otherwise', () => {
    const records = [
      makeRecord({
        uuid: 'parent-1',
        forkedFrom: { sessionId: 'parent-sid', messageUuid: 'p1' },
      }),
      makeRecord({ uuid: 'branch-1' }),
    ];
    expect(
      selectVisibleHistoryRecords(records, true).map((r) => r.uuid),
    ).toEqual(['branch-1']);
    expect(
      selectVisibleHistoryRecords(records, false).map((r) => r.uuid),
    ).toEqual(['parent-1', 'branch-1']);
  });

  it('enforces persisted side_task session_source boundary unconditionally', () => {
    const records = [
      makeRecord({ uuid: 'before-boundary' }),
      makeRecord({
        uuid: 'boundary',
        type: 'system',
        subtype: 'session_source',
        systemPayload: { sourceType: 'side_task' },
      }),
      makeRecord({
        uuid: 'forked-after',
        forkedFrom: { sessionId: 'parent-sid', messageUuid: 'p2' },
      }),
      makeRecord({ uuid: 'own-after' }),
    ];
    expect(
      selectVisibleHistoryRecords(records, false).map((r) => r.uuid),
    ).toEqual(['boundary', 'own-after']);
  });
});
