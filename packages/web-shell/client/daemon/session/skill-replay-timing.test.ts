/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  normalizeDaemonEvent,
  createDaemonTranscriptStore,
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

  it.each(['turn_complete', 'turn_error', 'history_truncated'])(
    'expires leftovers before %s',
    (type) => {
      const boundary = { v: 1, type, data: {} };
      const { carry } = page([timing(), boundary]);
      expect(page([result], carry).durations).toEqual([undefined]);
      expect(page([timing(), result, boundary]).durations).toEqual([37]);
      expect(page([turn, timing(), boundary]).carry).toBeUndefined();
    },
  );

  it('pairs measured cancellation with the ACP failed result only', () => {
    const cancelled = timing({ toolStatus: 'cancelled' });
    const failed = frame({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call',
      status: 'failed',
      _meta: { toolName: 'skill' },
    });
    expect(page([cancelled, failed]).durations).toEqual([37]);
    expect(page([cancelled, result]).durations).toEqual([undefined]);
  });

  it('resolves a deferred Skill from its start, not a generic wrapper result', () => {
    const start = frame({
      sessionUpdate: 'tool_call',
      toolCallId: 'call',
      status: 'in_progress',
      rawInput: { name: 'skill', arguments: { skill: 'probe' } },
      _meta: { toolName: 'tool_call' },
    });
    const wrapped = frame({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call',
      status: 'completed',
      _meta: { toolName: 'tool_call' },
    });
    expect(page([start, timing(), wrapped]).durations).toEqual([undefined, 37]);
    expect(page([start, turn, timing(), wrapped]).durations).toEqual([
      undefined,
      undefined,
    ]);
    expect(page([timing(), wrapped]).durations).toEqual([undefined]);
  });

  it('keeps reused call IDs in distinct SDK blocks within a single replay page', () => {
    const tool = (record: string, start = false) =>
      frame({
        sessionUpdate: start ? 'tool_call' : 'tool_call_update',
        toolCallId: 'call',
        status: start ? 'in_progress' : 'completed',
        _meta: {
          toolName: 'skill',
          qwenTranscript: { sourceRecordIds: [record] },
        },
      });
    const replay = skillReplayTiming('s');
    const events = [
      turn,
      tool('a', true),
      timing(),
      tool('b'),
      turn,
      tool('c', true),
      tool('d'),
    ].flatMap((e) => {
      const items = normalizeDaemonEvent(e);
      replay.observe(e, items);
      return items;
    });
    replay.finish();
    const store = createDaemonTranscriptStore();
    store.dispatch(events);
    expect(
      store
        .getSnapshot()
        .blocks.flatMap((b) => (b.kind === 'tool' ? [b.durationMs] : [])),
    ).toEqual([37, undefined]);
  });

  it('keeps the newer orphan result identity for a measurement on an older page', () => {
    const persisted = frame({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call',
      status: 'completed',
      _meta: {
        toolName: 'skill',
        qwenTranscript: { sourceRecordIds: ['result'] },
      },
    });
    const { carry } = page([persisted]);
    expect(carry).toBeDefined();
    const older = skillReplayTiming('s');
    older.observe(timing(), []);
    const patches = new Map();
    expect(older.finish(carry, patches)).toBeUndefined();
    expect(patches.get('result')).toEqual({
      callId: 'call',
      durationMs: 37,
      status: 'completed',
    });
    for (const session of ['s', 'foreign']) {
      const segment = skillReplayTiming(session);
      segment.observe(timing(), []);
      if (session === 's') segment.observe(turn, []);
      const rejected = new Map();
      segment.finish(carry, rejected);
      expect(rejected.size).toBe(0);
    }
  });

  it('ignores boundaries from other sessions', () => {
    for (const foreign of [
      frame({ sessionId: 'other', sessionUpdate: 'user_message_chunk' }),
      frame({
        update: { sessionId: 'other', sessionUpdate: 'user_message_chunk' },
      }),
      { v: 1, type: 'turn_complete', data: { sessionId: 'other' } },
    ]) {
      expect(page([timing(), foreign, result]).durations).toEqual([37]);
    }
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

  it.each([
    { startedAt: 101 },
    { toolStatus: 'error' },
    { promptId: 's########1' },
  ])(
    'rejects a conflicting sample %j even if success arrives last',
    (fields) => {
      expect(page([timing(fields), timing(), result]).durations).toEqual([
        undefined,
      ]);
    },
  );

  it.each([
    { toolName: 'read_file' },
    { parentToolCallId: 'parent' },
    { subagentId: 'child' },
    { nameOnly: true },
    { status: 'in_progress' as const },
    { durationMs: 0 },
  ])('does not stamp an ineligible result %j', (fields) => {
    const skills = skillReplayTiming('s');
    const [item] = normalizeDaemonEvent(result);
    if (item.type !== 'tool.update') throw new Error('missing tool result');
    const projected = { ...item, ...fields };
    skills.observe(timing(), []);
    skills.observe(result, [projected]);
    skills.finish();
    expect(projected.durationMs).toBe('durationMs' in fields ? 0 : undefined);
  });

  it('caps evidence and rejects foreign inner or blank identities', () => {
    expect(
      page(Array.from({ length: 101 }, (_, i) => timing({ callId: String(i) })))
        .carry,
    ).toBeUndefined();
    expect(page([timing({ callId: ' ' })]).carry).toBeUndefined();
    expect(
      page([
        frame({
          sessionId: 's',
          update: { ...(timing().data as object), sessionId: 'other' },
        }),
        result,
      ]).durations,
    ).toEqual([undefined]);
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
