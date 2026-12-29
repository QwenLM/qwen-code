/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { buildTrajectory } from './buildTrajectory';
import { projectTrajectoryWindow } from './projectTrajectoryWindow';
import { analyzeTrajectory } from './trajectory-analysis';

function update(data: Record<string, unknown>): DaemonEvent {
  return { v: 1, type: 'session_update', data };
}

function request(usage: Record<string, number>, ttftMs = 4999) {
  const chunk = {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
  };
  return [
    update({
      ...chunk,
      _meta: { timing: { kind: 'request', durationMs: 6000, ttftMs } },
    }),
    update({ ...chunk, _meta: { usage } }),
  ];
}

function analyze(events: DaemonEvent[]) {
  return analyzeTrajectory(
    buildTrajectory(projectTrajectoryWindow(events)).rows,
  );
}

describe('trajectory analysis', () => {
  it('preserves zero, excludes cache duplication and breaks comparisons at gaps', () => {
    const { tokens, context, insights } = analyze([
      ...request({ inputTokens: 0, outputTokens: 0 }),
      ...request({ inputTokens: 400, outputTokens: 10, cachedReadTokens: 100 }),
      ...request({ inputTokens: 1000 }),
      ...request({ outputTokens: 15 }),
      ...request({ inputTokens: 4000, outputTokens: 3 }),
    ]);
    expect(tokens.map((p) => p.value)).toEqual([
      0,
      410,
      undefined,
      undefined,
      4003,
    ]);
    expect(context.map((p) => p.value)).toEqual([
      0,
      400,
      1000,
      undefined,
      4000,
    ]);
    expect(insights).toEqual([]);
  });

  it('uses inclusive thresholds and the actual target key', () => {
    const { tokens, insights } = analyze([
      ...request({ inputTokens: 1000 }),
      ...request({ inputTokens: 2000 }, 5000),
      ...request({ inputTokens: 3500 }),
    ]);
    expect(insights).toEqual([
      { kind: 'first', key: tokens[1]!.key, evidence: '#2 · 5000 ms' },
      { kind: 'growth', key: tokens[1]!.key, evidence: '#2 · 1000 → 2000' },
    ]);
  });

  it('counts exact paths and failed commands only, excluding delegated calls', () => {
    const tool = (
      id: string,
      read: boolean,
      status: string,
      parentToolCallId?: string,
    ) =>
      update({
        sessionUpdate: 'tool_call',
        toolCallId: id,
        title: 'Tool',
        status,
        rawInput: read ? { file_path: '/a' } : { command: 'private' },
        _meta: {
          toolName: read ? 'read_file' : 'run_shell_command',
          parentToolCallId,
        },
      });
    expect(
      analyze([
        tool('a', true, 'completed'),
        tool('b', true, 'completed', 'a'),
        tool('c', true, 'completed'),
        tool('d', false, 'completed'),
        tool('e', false, 'failed'),
        tool('f', false, 'failed'),
      ]).insights,
    ).toEqual([
      { key: 'tool:c', kind: 'read', evidence: '×2' },
      { key: 'tool:f', kind: 'failure', evidence: '×2' },
    ]);
  });

  it('ignores malformed and pending compression rather than inferring a drop', () => {
    const { context } = analyze([
      ...request({ inputTokens: 3000 }),
      ...['progress', 'done'].map((phase) =>
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: phase },
          _meta: { contextCompression: { phase } },
        }),
      ),
      ...request({ inputTokens: 100 }),
    ]);
    expect(context.map((p) => p.value)).toEqual([3000, 100]);
  });
});
