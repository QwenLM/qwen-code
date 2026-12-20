/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { attachToolOutputProvenance } from '../tools/tool-output-size.js';
import { StalledToolGuard } from './stalled-tool-guard.js';

function sequence() {
  const guard = new StalledToolGuard();
  let serial = 0;
  return (
    name: string,
    args: Record<string, unknown>,
    output: string,
    truncated = false,
  ) => {
    const id = String(++serial);
    const parts = attachToolOutputProvenance(
      [{ functionResponse: { name, id, response: { output } } }],
      {
        callId: id,
        toolName: name,
        promptId: 'test',
        toolType: 'native',
        truncated,
      },
    );
    return guard.observe(
      { role: 'model', parts: [{ functionCall: { name, args, id } }] },
      { role: 'user', parts },
    )?.action;
  };
}

function waitSequence() {
  const send = sequence();
  let now = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const launch = () =>
    send(
      'run_shell_command',
      { command: 'sleep 295', is_background: true },
      'Background shell started.\nid: ' + now,
    );
  const poll = (delay: number, status: string) => {
    launch();
    now += delay;
    return send('get_status', { job: 'demo' }, status);
  };
  return { send, launch, poll, elapse: (ms: number) => (now += ms), clock };
}

it('only counts growing limits for the same complete search', () => {
  const send = sequence();
  const match = 'Found 1 match for pattern "log" in /src:\n---\na.ts:4: log()';
  const grep = (limit: number, output = match, truncated = false) =>
    send(
      'grep_search',
      { pattern: 'log', path: '/src', limit },
      output,
      truncated,
    );
  for (let i = 1; i < 12; i++)
    expect(grep(i, match + '\n---\n[1 line truncated] ...')).toBeUndefined();
  for (let i = 1; i < 12; i++) expect(grep(i, match, true)).toBeUndefined();
  for (let i = 1; i < 12; i++) expect(grep(i, match + i)).toBeUndefined();
  const actions = Array.from({ length: 11 }, (_, i) => grep(20 + i));
  expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
  expect(grep(31, match + ' changed')).toBeUndefined();
});

it('allows pagination and changes at already covered positions', () => {
  const send = sequence();
  for (let i = 0; i < 14; i++) {
    for (const offset of [i, 0]) {
      expect(
        send(
          'read_file',
          { file_path: '/a', offset, limit: 1 },
          'Showing lines ' +
            (offset + 1) +
            '-' +
            (offset + 1) +
            ' of 30 total lines.\n\n---\n\n' +
            i,
        ),
      ).toBeUndefined();
    }
  }
});

it('keeps earlier windows when a streaming read reports a different lower bound', () => {
  const send = sequence();
  const read = (offset: number, limit: number) => {
    const end = offset + limit;
    const body = Array.from({ length: limit }, (_, i) =>
      String(offset + i + 1),
    );
    return send(
      'read_file',
      { file_path: '/large.log', offset, limit },
      `Showing lines ${offset + 1}-${end} of at least ${end + 1} total lines.\n\n---\n\n${body.join('\n')}`,
    );
  };
  expect(read(0, 60)).toBeUndefined();
  expect(read(60, 40)).toBeUndefined();
  const actions = Array.from({ length: 10 }, (_, i) => read(10 + i, 2));
  expect(actions.filter(Boolean)).toEqual(['warn', 'compact', 'stop']);
});

it('treats a resized file as new read evidence', () => {
  const send = sequence();
  const body = Array.from({ length: 10 }, (_, i) => 'line ' + i).join('\n');
  const window = (total: number) =>
    send(
      'read_file',
      { file_path: '/app.log', offset: 0, limit: 10 },
      `Showing lines 1-10 of ${total} total lines.\n\n---\n\n${body}`,
    );
  for (let total = 200; total < 215; total++)
    expect(window(total)).toBeUndefined();
  const whole = (count: number) =>
    send(
      'read_file',
      { file_path: '/shrinking.txt' },
      Array.from({ length: count }, (_, i) => 'line ' + i).join('\n'),
    );
  for (let count = 20; count > 8; count--) expect(whole(count)).toBeUndefined();
  // An unchanged file at a stable size still escalates.
  expect(Array.from({ length: 7 }, () => whole(8)).filter(Boolean)).toEqual([
    'warn',
  ]);
});

it('recognizes immediate background waits with fresh IDs and allows paced checks', () => {
  const { poll, clock } = waitSequence();
  try {
    for (let i = 0; i < 12; i++)
      expect(poll(30_000, 'running')).toBeUndefined();
    for (let i = 0; i < 12; i++) expect(poll(100, 'step ' + i)).toBeUndefined();
    expect(
      Array.from({ length: 7 }, () => poll(100, 'running')).filter(Boolean),
    ).toEqual(['warn']);
    expect(poll(100, 'done')).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it('counts only rapid reads of the running sleep announced by each launch', () => {
  const { send, clock, elapse } = waitSequence();
  let serial = 0;
  const poll = (delay: number, changes: object = {}, otherFile = false) => {
    const id = `bg_${++serial}`;
    const path = `/tmp/shell-${id}.status`;
    const command = 'sleep 295';
    send(
      'run_shell_command',
      { command, is_background: true },
      `Background shell started.\nid: ${id}\noutput file: /tmp/shell-${id}.output\nstatus file: ${path}\n`,
    );
    elapse(delay);
    return send(
      'read_file',
      { file_path: otherFile ? '/tmp/other.status' : path },
      JSON.stringify({
        id,
        command,
        status: 'running',
        pid: serial,
        toolUseId: `call-${serial}`,
        startTime: Date.now() - delay,
        updatedAt: Date.now(),
        ...changes,
      }),
    );
  };
  try {
    for (let i = 0; i < 12; i++) expect(poll(10_000)).toBeUndefined();
    for (let i = 0; i < 12; i++) {
      elapse(5_000);
      expect(poll(5_000)).toBeUndefined();
    }
    for (let i = 0; i < 12; i++) expect(poll(100, {}, true)).toBeUndefined();
    for (let i = 0; i < 12; i++)
      expect(poll(100, { progress: i })).toBeUndefined();
    for (let i = 0; i < 6; i++) expect(poll(100)).toBeUndefined();
    expect(poll(100, { status: 'completed' })).toBeUndefined();
    expect(Array.from({ length: 11 }, () => poll(100)).filter(Boolean)).toEqual(
      ['warn', 'compact', 'stop'],
    );
  } finally {
    clock.mockRestore();
  }
});

it('leaves a productive shell command after a rapid wait alone', () => {
  const { send, launch, elapse, clock } = waitSequence();
  try {
    const actions = Array.from({ length: 12 }, () => {
      launch();
      elapse(100);
      return send('run_shell_command', { command: 'node next.js' }, 'success');
    });
    expect(actions.filter(Boolean)).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it('does not carry a read streak across a background launch', () => {
  const { send, launch, elapse, clock } = waitSequence();
  try {
    const read = () =>
      send(
        'read_file',
        { file_path: '/a', offset: 0, limit: 1 },
        'Showing lines 1-1 of 30 total lines.\n\n---\n\nsame',
      );
    expect(read()).toBeUndefined();
    const actions = Array.from({ length: 12 }, () => {
      launch();
      elapse(100);
      return read();
    });
    expect(actions.filter(Boolean)).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it('stops an unchanged wait loop even when the forced summary is slow', () => {
  const { poll, elapse, clock } = waitSequence();
  try {
    expect(
      Array.from({ length: 9 }, () => poll(100, 'running')).filter(Boolean),
    ).toEqual(['warn', 'compact']);
    elapse(30_000);
    expect(poll(100, 'running')).toBeUndefined();
    expect(poll(100, 'running')).toBe('stop');
  } finally {
    clock.mockRestore();
  }
});
