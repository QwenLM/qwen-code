/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import {
  attachToolOutputProvenance,
  getShellReadKey,
  recordShellFailure,
} from '../tools/tool-output-size.js';
import type { ShellResultDisplay } from '../utils/shell-result.js';
import { StalledToolGuard } from './stalled-tool-guard.js';

function shellSequence(narrate = true, guard = new StalledToolGuard()) {
  let serial = 0;
  return async (
    command: string,
    overrides: Partial<ShellResultDisplay> = {},
    executed: { command: string; is_background?: boolean } = { command },
  ) => {
    const id = String(++serial);
    const name = 'run_shell_command';
    const args = { command, description: `Attempt ${id}` };
    const display: ShellResultDisplay = {
      type: 'shell_result',
      version: 1,
      text: `Failure ${id}`,
      output: `Request ${id}`,
      directory: '/work',
      exitCode: 5,
      signal: null,
      pid: serial,
      error: null,
      outcome: 'failed',
      notices: [],
      truncated: false,
      outputFiles: [],
      ...overrides,
    };
    const response =
      display.outcome === 'completed'
        ? { output: `${display.output}\nProcess Group PGID: ${serial}` }
        : { error: display.text };
    const parts = attachToolOutputProvenance(
      [{ functionResponse: { name, id, response } }],
      {
        callId: id,
        toolName: name,
        promptId: 'test',
        toolType: 'native',
        truncated: false,
        shellReadKey: await getShellReadKey(executed, {
          returnDisplay: display,
        }),
      },
    );
    recordShellFailure(parts, args, display);
    return guard.observe(
      {
        role: 'model',
        parts: [
          ...(narrate ? [{ text: args.description }] : []),
          { functionCall: { name, id, args } },
        ],
      },
      { role: 'user', parts },
    )?.action;
  };
}

const success = {
  outcome: 'completed',
  exitCode: 0,
  output: 'ready',
} as const;

it.each([true, false])(
  'bounds identical reads with changing process IDs (narration: %s)',
  async (narrate) => {
    const guard = new StalledToolGuard();
    const run = shellSequence(narrate, guard);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const actions = [];
    try {
      for (let round = 1; round <= 20; round++) {
        const action = await run('cat fixture.txt', success);
        if (action) actions.push([round, action]);
        if (action === 'compact') {
          clock.mockReturnValue(60_000);
          guard.resumeAfterCompaction();
        }
        if (action === 'stop') break;
      }
      expect(actions).toEqual([
        [7, 'warn'],
        [9, 'compact'],
        [11, 'stop'],
      ]);
    } finally {
      clock.mockRestore();
    }
  },
);

it('breaks a read streak on new evidence, partial results or paced polling', async () => {
  const guard = new StalledToolGuard();
  const run = shellSequence(true, guard);
  const command = 'cat fixture.txt | head -1';
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    for (const change of [
      { output: 'updated' },
      { directory: '/other' },
      { truncated: true },
    ]) {
      for (let i = 0; i < 6; i++) {
        expect(await run(command, success)).toBeUndefined();
      }
      expect(await run(command, { ...success, ...change })).toBeUndefined();
    }
    for (let i = 0; i < 8; i++) await run(command, success);
    expect(await run(command, success)).toBe('compact');
    clock.mockReturnValue(60_000);
    guard.resumeAfterCompaction();
    clock.mockReturnValue(70_000);
    for (let i = 0; i < 6; i++) {
      expect(await run(command, success)).toBeUndefined();
    }
    expect(await run(command, success)).toBe('warn');
  } finally {
    clock.mockRestore();
  }
});

it('uses the executed command and excludes writes, unknowns and background jobs', async () => {
  const run = shellSequence();
  for (const executed of [
    { command: 'cat fixture.txt >> log' },
    { command: 'node next.js' },
    { command: 'cat fixture.txt', is_background: true },
  ]) {
    for (let i = 0; i < 8; i++) {
      expect(await run('cat fixture.txt', success, executed)).toBeUndefined();
    }
  }
});

it('bounds alternating shell failures with changing diagnostics and narration', async () => {
  const run = shellSequence();
  const actions = [];
  for (let i = 0; i < 6; i++) {
    actions.push(await run('check a'), await run('check b', { exitCode: 2 }));
  }
  expect(actions.indexOf('warn')).toBe(7);
  expect(actions.indexOf('compact')).toBe(9);
  expect(actions.indexOf('stop')).toBe(11);
});

it.each([
  [['a', 'b', 'c'], 8, 10, 12],
  [['a', 'a', 'b'], 8, 10, 12],
  [['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], 13, 15, 17],
] as const)(
  'bounds longer failing shell cycles: %j',
  async (commands, warn, compact, stop) => {
    const run = shellSequence();
    const actions = [];
    for (let i = 0; i < 18; i++) {
      actions.push(
        await run(`check ${commands[i % commands.length]}`, {
          exitCode: (i % commands.length) + 1,
        }),
      );
    }
    expect(actions.indexOf('warn')).toBe(warn);
    expect(actions.indexOf('compact')).toBe(compact);
    expect(actions.indexOf('stop')).toBe(stop);
  },
);

it('restarts a longer failure cycle when its sequence changes', async () => {
  const run = shellSequence();
  for (let i = 0; i < 6; i++) {
    expect(await run(`check ${['a', 'b', 'c'][i % 3]}`)).toBeUndefined();
  }
  expect(await run('check d')).toBeUndefined();
  for (let i = 0; i < 8; i++) {
    expect(await run(`check ${['x', 'y', 'z'][i % 3]}`)).toBeUndefined();
  }
  expect(await run('check z')).toBe('warn');
});

it('lets a successful command interrupt a longer failure cycle', async () => {
  const run = shellSequence(false);
  for (let i = 0; i < 6; i++) {
    expect(await run(`check ${['a', 'b', 'c'][i % 3]}`)).toBeUndefined();
  }
  expect(
    await run('check a', { exitCode: 0, outcome: 'completed' }),
  ).toBeUndefined();
  for (let i = 0; i < 8; i++) {
    expect(await run(`check ${['a', 'b', 'c'][i % 3]}`)).toBeUndefined();
  }
  expect(await run('check c')).toBe('warn');
});

it('restarts a single-command streak when execution or its outcome changes', async () => {
  const run = shellSequence();
  const repeat = async () => {
    for (let i = 0; i < 5; i++) expect(await run('check a')).toBeUndefined();
  };
  for (const change of [
    { exitCode: 0, outcome: 'completed' },
    { exitCode: 2 },
    { directory: '/other' },
    { outcome: 'timed_out' },
    { signal: 9 },
  ] as const) {
    await repeat();
    expect(await run('check a', change)).toBeUndefined();
  }
  await repeat();
  expect(await run('check a')).toBeUndefined();
  expect(await run('check a')).toBe('warn');
});
