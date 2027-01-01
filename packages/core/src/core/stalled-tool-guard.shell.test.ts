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

it.each([
  [true, ['ready', 'ready']],
  [false, ['ready', 'first line']],
] as const)(
  'bounds alternating read-only shell commands with changing process IDs (narration: %s)',
  async (narrate, outputs) => {
    const guard = new StalledToolGuard();
    const run = shellSequence(narrate, guard);
    const commands = ['cat fixture.txt', 'head -n 1 fixture.txt'];
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const actions = [];
    try {
      for (let round = 1; round <= 20; round++) {
        const index = (round - 1) % 2;
        const action = await run(commands[index], {
          ...success,
          output: outputs[index],
        });
        if (action) actions.push([round, action]);
        if (action === 'compact') {
          now += 60_000;
          guard.resumeAfterCompaction();
          // Preserve pre-compaction spacing (4s) + 5s after compaction = 9s (< 10s).
          now += 5_000;
          continue;
        }
        if (action === 'stop') break;
        now += 4_000;
      }
      expect(actions).toEqual([
        [8, 'warn'],
        [10, 'compact'],
        [12, 'stop'],
      ]);
    } finally {
      clock.mockRestore();
    }
  },
);

it('breaks alternating read streaks on new output, changed commands, writes, unknowns or paced polling', async () => {
  const guard = new StalledToolGuard();
  const run = shellSequence(true, guard);
  const pair = ['cat fixture.txt', 'head -n 1 fixture.txt'];
  let now = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const primePair = async () => {
    for (let i = 0; i < 7; i++) {
      expect(await run(pair[i % 2], success)).toBeUndefined();
    }
  };
  try {
    // New output on one command, a third command, a write, an unknown command,
    // and switching back to one command each break the alternating streak.
    for (const breaker of [
      () => run(pair[1], { ...success, output: 'updated' }),
      () => run('wc -l fixture.txt', success),
      () => run(pair[1], success, { command: 'cat fixture.txt >> log' }),
      () => run(pair[1], success, { command: 'node next.js' }),
      () => run(pair[0], success),
    ]) {
      guard.reset();
      await primePair();
      expect(await breaker()).toBeUndefined();
    }

    // Switching from an unrelated read or an alternating pair to repeating one
    // command still warns on the 7th consecutive call of that command.
    guard.reset();
    expect(await run('ls', success)).toBeUndefined();
    for (let i = 0; i < 6; i++) {
      expect(await run(pair[0], success)).toBeUndefined();
    }
    expect(await run(pair[0], success)).toBe('warn');

    guard.reset();
    await primePair();
    for (let i = 0; i < 5; i++) {
      expect(await run(pair[0], success)).toBeUndefined();
    }
    expect(await run(pair[0], success)).toBe('warn');

    // One command whose output alternates between two values is changing
    // evidence, not two alternating commands.
    guard.reset();
    for (let i = 0; i < 12; i++) {
      expect(
        await run(pair[0], {
          ...success,
          output: i % 2 === 0 ? 'ready' : 'updated',
        }),
      ).toBeUndefined();
    }

    // Deliberately paced alternating checks (>= 10s between repeats of the
    // same command) continue normally.
    guard.reset();
    for (let i = 0; i < 12; i++) {
      now = i * 6_000;
      expect(await run(pair[i % 2], success)).toBeUndefined();
    }

    // Pre-compaction spacing (4s) plus 6s after compaction reaches 10s for the
    // earlier command and resets an alternating streak instead of stopping.
    guard.reset();
    now = 0;
    for (let i = 0; i < 9; i++) {
      await run(pair[i % 2], success);
      now += 4_000;
    }
    expect(await run(pair[1], success)).toBe('compact');
    now += 60_000;
    guard.resumeAfterCompaction();
    now += 6_000;
    for (let i = 0; i < 6; i++) {
      expect(await run(pair[i % 2], success)).toBeUndefined();
    }
    expect(await run(pair[0], success)).toBe('warn');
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
