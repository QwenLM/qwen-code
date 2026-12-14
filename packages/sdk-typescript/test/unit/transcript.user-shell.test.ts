/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  daemonUiEventToTerminalText,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '../../src/daemon/ui/index.js';
import type { DaemonUiEvent } from '../../src/daemon/ui/index.js';

function normalize(
  id: number,
  type: string,
  data: Record<string, unknown>,
): DaemonUiEvent[] {
  return normalizeDaemonEvent({ id, v: 1, type, data });
}

function commandEvents(
  id: number,
  command: string,
  options: {
    cwd?: string;
    timestamp?: number;
    originatorClientId?: string;
    executionId?: string;
  } = {},
): DaemonUiEvent[] {
  return normalizeDaemonEvent({
    id,
    v: 1,
    type: 'user_shell_command',
    ...(options.originatorClientId
      ? { originatorClientId: options.originatorClientId }
      : {}),
    data: {
      sessionId: 's1',
      command,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.executionId ? { executionId: options.executionId } : {}),
      ...(options.timestamp !== undefined
        ? { _meta: { serverTimestamp: options.timestamp } }
        : {}),
    },
  });
}

function outputEvents(
  id: number,
  output: string,
  executionId?: string,
): DaemonUiEvent[] {
  return normalize(id, 'session_update', {
    sessionId: 's1',
    update: {
      sessionUpdate: 'shell_output',
      output,
      _meta: {
        source: 'user-shell',
        serverTimestamp: 1100,
        ...(executionId ? { executionId } : {}),
      },
    },
  });
}

function resultEvents(
  id: number,
  data: Record<string, unknown>,
): DaemonUiEvent[] {
  return normalize(id, 'user_shell_result', {
    sessionId: 's1',
    exitCode: 0,
    signal: null,
    aborted: false,
    ...data,
  });
}

describe('user shell transcript projection', () => {
  it('projects command, streamed output, and result into one block', () => {
    let state = createDaemonTranscriptState({ now: 10 });
    const events = [
      ...commandEvents(1, 'ls -la', {
        cwd: '/workspace/project',
        timestamp: 1000,
        originatorClientId: 'client-a',
      }),
      ...outputEvents(2, 'a\n'),
      ...outputEvents(3, 'b\n'),
    ];
    expect(events.map((event) => event.type)).toEqual([
      'user.shell.command',
      'user.shell.output',
      'user.shell.output',
    ]);
    state = reduceDaemonTranscriptEvents(state, events, { now: 20 });
    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toMatchObject({
      kind: 'user_shell',
      command: 'ls -la',
      cwd: '/workspace/project',
      text: 'a\nb\n',
      status: 'running',
      startedAt: 1000,
      originatorClientId: 'client-a',
    });

    const result = resultEvents(4, {
      exitCode: 0,
      _meta: { serverTimestamp: 1600 },
    });
    expect(result).toMatchObject([
      { type: 'user.shell.result', exitCode: 0, aborted: false },
    ]);
    state = reduceDaemonTranscriptEvents(state, result, { now: 30 });
    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toMatchObject({
      kind: 'user_shell',
      text: 'a\nb\n',
      status: 'completed',
      exitCode: 0,
      startedAt: 1000,
      completedAt: 1600,
      durationMs: 600,
    });
    expect(daemonUiEventToTerminalText(result[0]!)).toContain(
      'exited with code 0',
    );
  });

  it('keeps zero-output commands as a complete shell card', () => {
    let state = createDaemonTranscriptState({ now: 10 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...commandEvents(1, 'git add .', { timestamp: 1000 }),
        ...resultEvents(2, {
          exitCode: 0,
          _meta: { serverTimestamp: 1050 },
        }),
      ],
      { now: 20 },
    );
    expect(state.blocks).toEqual([
      expect.objectContaining({
        kind: 'user_shell',
        command: 'git add .',
        text: '',
        status: 'completed',
        exitCode: 0,
        durationMs: 50,
      }),
    ]);
  });

  it.each([
    [
      'failed',
      { exitCode: 7, _meta: { serverTimestamp: 1200 } },
      'failed',
      7,
      false,
    ],
    [
      'aborted',
      { exitCode: null, aborted: true, _meta: { serverTimestamp: 1200 } },
      'aborted',
      null,
      false,
    ],
    [
      'timed out',
      {
        exitCode: null,
        aborted: true,
        timedOut: true,
        _meta: { serverTimestamp: 1200 },
      },
      'timed_out',
      null,
      true,
    ],
  ] as const)(
    'settles %s results with structured status',
    (_label, resultData, status, exitCode, timedOut) => {
      let state = createDaemonTranscriptState({ now: 10 });
      state = reduceDaemonTranscriptEvents(
        state,
        [
          ...commandEvents(1, 'sleep 100', { timestamp: 1000 }),
          ...resultEvents(2, resultData),
        ],
        { now: 20 },
      );
      expect(state.blocks[0]).toMatchObject({
        kind: 'user_shell',
        status,
        exitCode,
        ...(timedOut ? { timedOut: true } : {}),
      });
    },
  );

  it('normalizes result errors and timedOut flags without an exit code', () => {
    const events = resultEvents(9, {
      exitCode: null,
      error: 'spawn failed',
      timedOut: true,
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: 'user.shell.result',
        exitCode: null,
        signal: null,
        error: 'spawn failed',
        timedOut: true,
      }),
    ]);
    let state = createDaemonTranscriptState({ now: 10 });
    state = reduceDaemonTranscriptEvents(
      state,
      [...commandEvents(1, 'bad'), ...events],
      { now: 20 },
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'user_shell',
      status: 'timed_out',
      exitCode: null,
      timedOut: true,
      error: 'spawn failed',
    });
    expect(daemonUiEventToTerminalText(events[0]!)).toContain(
      'Shell command failed: spawn failed',
    );
  });

  it('attributes concurrent commands by execution id and settles out of order', () => {
    let state = createDaemonTranscriptState({ now: 10 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...commandEvents(1, 'cmd-A', {
          executionId: 'exec-A',
          timestamp: 1000,
        }),
        ...commandEvents(2, 'cmd-B', {
          executionId: 'exec-B',
          timestamp: 1010,
        }),
        ...outputEvents(3, 'A-out\n', 'exec-A'),
        ...outputEvents(4, 'B-out\n', 'exec-B'),
        ...resultEvents(5, {
          exitCode: 0,
          executionId: 'exec-B',
          _meta: { serverTimestamp: 1200 },
        }),
        ...resultEvents(6, {
          exitCode: 1,
          executionId: 'exec-A',
          _meta: { serverTimestamp: 1300 },
        }),
      ],
      { now: 20 },
    );
    expect(state.blocks).toHaveLength(2);
    const blockA = state.blocks.find(
      (block) => block.kind === 'user_shell' && block.command === 'cmd-A',
    );
    const blockB = state.blocks.find(
      (block) => block.kind === 'user_shell' && block.command === 'cmd-B',
    );
    expect(blockA).toMatchObject({
      kind: 'user_shell',
      text: 'A-out\n',
      status: 'failed',
      exitCode: 1,
      executionId: 'exec-A',
    });
    expect(blockB).toMatchObject({
      kind: 'user_shell',
      text: 'B-out\n',
      status: 'completed',
      exitCode: 0,
      executionId: 'exec-B',
    });
  });

  it('settles an earlier running command after a later result already settled', () => {
    let state = createDaemonTranscriptState({ now: 10 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...commandEvents(1, 'cmd-A', { timestamp: 1000 }),
        ...commandEvents(2, 'cmd-B', { timestamp: 1010 }),
        ...resultEvents(3, {
          exitCode: 0,
          _meta: { serverTimestamp: 1100 },
        }),
        ...resultEvents(4, {
          exitCode: 1,
          _meta: { serverTimestamp: 1200 },
        }),
      ],
      { now: 20 },
    );
    expect(state.blocks).toHaveLength(2);
    expect(state.blocks[0]).toMatchObject({
      kind: 'user_shell',
      command: 'cmd-A',
      status: 'failed',
      exitCode: 1,
    });
    expect(state.blocks[1]).toMatchObject({
      kind: 'user_shell',
      command: 'cmd-B',
      status: 'completed',
      exitCode: 0,
    });
  });

  it('keeps legacy output-only and status-less blocks working', () => {
    let state = createDaemonTranscriptState({ now: 10 });
    state = reduceDaemonTranscriptEvents(state, outputEvents(1, 'orphan\n'), {
      now: 20,
    });
    expect(state.blocks).toEqual([
      expect.objectContaining({
        kind: 'user_shell',
        command: '',
        text: 'orphan\n',
      }),
    ]);
    expect(state.blocks[0]).not.toHaveProperty('status');

    state = reduceDaemonTranscriptEvents(
      state,
      resultEvents(2, { exitCode: 3 }),
      { now: 30 },
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'user_shell',
      text: 'orphan\n',
      status: 'failed',
      exitCode: 3,
    });
  });
});
