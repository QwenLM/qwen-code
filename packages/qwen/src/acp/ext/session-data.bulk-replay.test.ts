/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  LOAD_REPLAY_BULK_MODE,
  LOAD_REPLAY_MAX_BYTES,
  LOAD_REPLAY_MAX_UPDATES,
  LOAD_REPLAY_VERSION,
} from '@qwen-code/acp-protocol/child/load-replay.js';
import { parseHarnessTranscriptJsonl } from '@qwen-code/acp-protocol/transcript/index.js';
import {
  appendRecoveredShellNoticesToReplayPayload,
  LOAD_REPLAY_BULK_MODE as SESSION_DATA_LOAD_REPLAY_BULK_MODE,
  LOAD_REPLAY_MAX_BYTES as SESSION_DATA_LOAD_REPLAY_MAX_BYTES,
  LOAD_REPLAY_MAX_UPDATES as SESSION_DATA_LOAD_REPLAY_MAX_UPDATES,
  LOAD_REPLAY_VERSION as SESSION_DATA_LOAD_REPLAY_VERSION,
  selectVisibleHistoryRecords,
  type LoadReplayPayload,
} from './session-data.js';

describe('appendRecoveredShellNoticesToReplayPayload', () => {
  it('shares load-replay envelope constants with @qwen-code/acp-protocol', () => {
    expect(SESSION_DATA_LOAD_REPLAY_BULK_MODE).toBe(LOAD_REPLAY_BULK_MODE);
    expect(SESSION_DATA_LOAD_REPLAY_VERSION).toBe(LOAD_REPLAY_VERSION);
    expect(SESSION_DATA_LOAD_REPLAY_MAX_BYTES).toBe(LOAD_REPLAY_MAX_BYTES);
    expect(SESSION_DATA_LOAD_REPLAY_MAX_UPDATES).toBe(LOAD_REPLAY_MAX_UPDATES);
  });

  it('appends notices within budget while preserving LoadReplayPayload metadata', () => {
    const base: LoadReplayPayload = {
      v: LOAD_REPLAY_VERSION,
      anchorRecordId: 'rec-1',
      hasMore: true,
      updates: [
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'final answer' },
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

    const result = appendRecoveredShellNoticesToReplayPayload(base, [notice], {
      maxUpdates: 2,
    });
    expect(result.payload.anchorRecordId).toBe('rec-1');
    expect(result.payload.hasMore).toBe(true);
    expect(result.payload.updates).toHaveLength(2);
    expect(result.includedNotices).toEqual([notice]);
    expect(result.overflowNotices).toEqual([]);
  });

  it('routes notices past maxUpdates or maxBytes to overflow and short-circuits on byte exhaustion', () => {
    const base: LoadReplayPayload = {
      v: LOAD_REPLAY_VERSION,
      updates: [
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'existing' },
        },
      ],
    };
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

    const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8');
    const byBytes = appendRecoveredShellNoticesToReplayPayload(
      base,
      [largeNotice, tinyNotice],
      { maxBytes: baseBytes + 80 },
    );
    expect(byBytes.payload).toBe(base);
    expect(byBytes.includedNotices).toEqual([]);
    expect(byBytes.overflowNotices).toEqual([largeNotice, tinyNotice]);

    const byUpdates = appendRecoveredShellNoticesToReplayPayload(
      base,
      [tinyNotice, largeNotice],
      { maxUpdates: 2 },
    );
    expect(byUpdates.includedNotices).toEqual([tinyNotice]);
    expect(byUpdates.overflowNotices).toEqual([largeNotice]);
    expect(byUpdates.payload.updates).toHaveLength(2);
  });
});

describe('selectVisibleHistoryRecords', () => {
  it('hides forkedFrom records projected from Harness JSONL when hideInheritedHistory is true', () => {
    const sid = '11111111-1111-4111-8111-111111111111';
    const jsonl = [
      JSON.stringify({
        sessionId: sid,
        cwd: '/work',
        version: '1.0.0',
        userType: 'external',
        type: 'user',
        uuid: 'parent-1',
        parentUuid: null,
        timestamp: '2026-12-30T00:00:00.000Z',
        forkedFrom: { sessionId: 'parent-sid', messageUuid: 'p1' },
        message: { role: 'user', content: 'inherited prompt' },
      }),
      JSON.stringify({
        sessionId: sid,
        cwd: '/work',
        version: '1.0.0',
        userType: 'external',
        type: 'user',
        uuid: 'branch-1',
        parentUuid: 'parent-1',
        timestamp: '2026-12-30T00:00:01.000Z',
        message: { role: 'user', content: 'branch prompt' },
      }),
    ].join('\n');
    const projected = parseHarnessTranscriptJsonl(jsonl, {
      fallbackSessionId: sid,
      fallbackCwd: '/work',
      fallbackTimestampIso: '2026-12-30T00:00:01.000Z',
    });

    expect(
      selectVisibleHistoryRecords(projected.records, true).map((r) => r.uuid),
    ).toEqual(['branch-1']);
    expect(
      selectVisibleHistoryRecords(projected.records, false).map((r) => r.uuid),
    ).toEqual(['parent-1', 'branch-1']);
  });
});
