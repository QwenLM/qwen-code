/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  normalizeDaemonEvent,
  type DaemonEvent,
  type DaemonUiEvent,
} from '@qwen-code/sdk/daemon';
import {
  skillReplayTiming,
  type SkillReplayTimings,
} from './skill-replay-timing.js';

function frame(data: Record<string, unknown>): DaemonEvent {
  return { v: 1, type: 'session_update', data };
}

function timing(fields: Record<string, unknown> = {}) {
  return frame({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: {
      timing: {
        kind: 'tool',
        callId: 'call',
        toolName: 'skill',
        toolStatus: 'success',
        startedAt: 100,
        durationMs: 37,
        ...fields,
      },
    },
  });
}

const result = frame({
  sessionUpdate: 'tool_call_update',
  toolCallId: 'call',
  status: 'completed',
  _meta: { toolName: 'skill' },
});
const turn = frame({
  sessionUpdate: 'user_message_chunk',
  content: { type: 'text', text: 'next' },
});

function page(
  events: DaemonEvent[],
  newer?: SkillReplayTimings,
  sessionId = 's',
) {
  const skills = skillReplayTiming(sessionId);
  const projected: DaemonUiEvent[] = [];
  for (const event of events) {
    const updates = normalizeDaemonEvent(event);
    skills.observe(event, updates);
    projected.push(...updates);
  }
  const carry = skills.finish(newer);
  return {
    carry,
    durations: projected.flatMap((item) =>
      item.type === 'tool.update' ? [item.durationMs] : [],
    ),
  };
}

describe('skill replay timing', () => {
  it('pairs only measured tool time regardless of arrival order and ignores duplicate samples', () => {
    const api = timing({ kind: 'request', durationMs: 900 });
    expect(page([api, timing(), timing(), result, api]).durations).toEqual([
      37,
    ]);
    expect(page([result, timing({ durationMs: 0 })]).durations).toEqual([0]);
    expect(
      page([result, timing(), timing({ durationMs: 42 })]).durations,
    ).toEqual([undefined]);
  });

  it('uses a late sample across backward pages only in the same session and partial turn', () => {
    const { carry } = page([timing(), turn]);
    expect(page([turn, result], carry).durations).toEqual([37]);
    expect(page([result], carry, 'other').durations).toEqual([undefined]);
    expect(page([result, turn], carry).durations).toEqual([undefined]);
    expect(page([result], page([turn, timing()]).carry).durations).toEqual([
      undefined,
    ]);
    expect(page([result]).durations).toEqual([undefined]);
  });

  it('distinguishes repeated records from ambiguous terminal calls', () => {
    const persisted = frame({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call',
      status: 'completed',
      _meta: {
        toolName: 'skill',
        qwenTranscript: { sourceRecordIds: ['record'] },
      },
    });
    expect(page([persisted, timing(), persisted]).durations).toEqual([
      37,
      undefined,
    ]);
    expect(page([result, timing(), result]).durations).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('expires a late sample at a turn or history boundary', () => {
    for (const type of ['turn_complete', 'turn_error', 'history_truncated']) {
      const { carry } = page([{ v: 1, type, data: {} }, timing()]);
      expect(page([result], carry).durations).toEqual([undefined]);
    }
    expect(
      page([
        { ...result, promptId: 's########2' },
        timing({ promptId: 's########1' }),
      ]).durations,
    ).toEqual([undefined]);
  });

  it('does not reuse consumed evidence or keep it after a restart', () => {
    const { carry } = page([timing(), result]);
    expect(carry).toBeUndefined();
    expect(page([result], carry).durations).toEqual([undefined]);
    expect(page([timing(), result]).durations).toEqual([37]);
  });

  it.each([
    { kind: 'request' },
    { toolName: 'read_file' },
    { callId: 'other' },
    { toolStatus: 'error' },
    { durationMs: -1 },
    { durationMs: NaN },
    { durationMs: Infinity },
    { durationMs: '37' },
    { promptId: 'other########1' },
    { promptId: 's#child#1' },
    { subagentId: 'child' },
  ])('rejects unrelated or invalid evidence %j', (fields) => {
    expect(page([timing(fields), result]).durations).toEqual([undefined]);
  });

  it('rejects foreign envelopes, including nested updates', () => {
    expect(
      page([frame({ sessionId: 'other', update: timing().data }), result])
        .durations,
    ).toEqual([undefined]);
  });

  it('distinguishes a timed failure from the legacy zero placeholder', () => {
    const failed = frame({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call',
      status: 'failed',
      _meta: { toolName: 'skill' },
    });
    const fields = { toolStatus: 'error', durationMs: 0 };
    expect(page([timing(fields), failed]).durations).toEqual([0]);
    expect(
      page([timing({ ...fields, startedAt: undefined }), failed]).durations,
    ).toEqual([undefined]);
  });
});
