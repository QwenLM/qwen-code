/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import {
  attachToolOutputProvenance,
  getExecShellReadKey,
  getShellStallKeys,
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
    shellReadDurationMs?: number,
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
    const shellKeys = await getShellStallKeys(executed, {
      returnDisplay: display,
    });
    const parts = attachToolOutputProvenance(
      [{ functionResponse: { name, id, response } }],
      {
        callId: id,
        toolName: name,
        promptId: 'test',
        toolType: 'native',
        truncated: false,
        ...shellKeys,
        ...(shellReadDurationMs !== undefined ? { shellReadDurationMs } : {}),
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

it('starts a fresh cycle when an established command changes exit code', async () => {
  const run = shellSequence();
  const actions: Array<[number, string]> = [];
  for (let round = 1; round <= 21; round++) {
    const position = (round - 1) % 3;
    const action = await run(`check ${['a', 'b', 'c'][position]}`, {
      exitCode: round > 6 && position === 0 ? 2 : 5,
    });
    if (action) actions.push([round, action]);
    if (action === 'stop') break;
  }
  expect(actions).toEqual([
    [15, 'warn'],
    [17, 'compact'],
    [19, 'stop'],
  ]);
});

it.each([
  [
    'a repeated eight-command cycle with a shorter same-command run',
    'AAAAABAA'.repeat(3),
    [
      [14, 'warn'],
      [16, 'compact'],
      [18, 'stop'],
    ],
  ],
  [
    'a rotated five-command cycle',
    `ABCDEABCDE${'BACDE'.repeat(4)}`,
    [
      [21, 'warn'],
      [23, 'compact'],
      [25, 'stop'],
    ],
  ],
  [
    'a different suffix after an eight-command cycle',
    `${'CABCABCA'.repeat(2)}BCABC`,
    [
      [14, 'warn'],
      [16, 'compact'],
    ],
  ],
  [
    'an alternating cycle that becomes one repeated command',
    `ABABAB${'A'.repeat(12)}`,
    [
      [14, 'warn'],
      [16, 'compact'],
      [18, 'stop'],
    ],
  ],
] as const)(
  'preserves recovery order when failures switch to %s',
  async (_name, commands, expectedActions) => {
    const guard = new StalledToolGuard();
    const run = shellSequence(true, guard);
    const actions: Array<[number, string]> = [];
    for (let position = 0; position < commands.length; position++) {
      const action = await run(`check ${commands[position]}`);
      if (action) actions.push([position + 1, action]);
      if (action === 'compact') guard.resumeAfterCompaction();
      if (action === 'stop') break;
    }
    expect(actions).toEqual(expectedActions);
  },
);

it('keeps the newest failures before detecting an eight-command cycle', async () => {
  const run = shellSequence();
  const warmup = 24;
  const actions: Array<[number, string]> = [];
  for (let round = 1; round <= warmup + 18; round++) {
    const isWarmup = round <= warmup;
    const offset = round - warmup - 1;
    const action = await run(
      isWarmup
        ? `warmup ${(round - 1) % 9}`
        : `check ${'abcdefgh'[offset % 8]}`,
      isWarmup ? {} : { exitCode: (offset % 8) + 1 },
    );
    if (action) actions.push([round, action]);
    if (action === 'stop') break;
  }
  expect(actions).toEqual([
    [38, 'warn'],
    [40, 'compact'],
    [42, 'stop'],
  ]);
});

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

function execReadSequence(narrate = true, guard = new StalledToolGuard()) {
  let serial = 0;
  return (
    output: string,
    opts: { shellReadKey?: string; truncated?: boolean } = {},
  ) => {
    const id = `exec-${++serial}`;
    const name = 'exec';
    const args = {
      source: `/* attempt ${id} */ text(${JSON.stringify(output)})`,
    };
    const parts = attachToolOutputProvenance(
      [{ functionResponse: { name, id, response: { output } } }],
      {
        callId: id,
        toolName: name,
        promptId: 'test',
        toolType: 'native',
        truncated: opts.truncated ?? false,
        ...(opts.shellReadKey !== undefined
          ? { shellReadKey: opts.shellReadKey }
          : {}),
      },
    );
    return guard.observe(
      {
        role: 'model',
        parts: [
          ...(narrate ? [{ text: `Checking again (${id})` }] : []),
          { functionCall: { name, id, args } },
        ],
      },
      { role: 'user', parts },
    )?.action;
  };
}

it.each([true, false])(
  'bounds repeated code-mode exec read-only shell reads (narration: %s)',
  (narrate) => {
    const guard = new StalledToolGuard();
    const run = execReadSequence(narrate, guard);
    const key = getExecShellReadKey(
      [{ callId: 'exec-1:code:1', key: 'read-key' }],
      'ready',
    );
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const actions = [];
    try {
      for (let round = 1; round <= 20; round++) {
        const action = run('ready', { shellReadKey: key });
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

function execReadActions(keys: string[], outputs: string[], settle = false) {
  const guard = new StalledToolGuard();
  const run = execReadSequence(true, guard);
  const actions = [];
  for (let i = 0; i < (settle ? 31 : 20); i++) {
    const key = i >= 20 ? 'a:ready' : keys[i % keys.length];
    const output = i >= 20 ? 'ready' : outputs[i % outputs.length];
    const shellReadKey = getExecShellReadKey(
      [{ callId: 'nested-' + i, key }],
      output,
    );
    const action = run(output, { shellReadKey });
    if (action) actions.push([i + 1, action]);
    if (action === 'compact') guard.resumeAfterCompaction();
    if (action === 'stop') break;
  }
  return actions;
}

it.each([
  [
    ['a:alpha', 'a:beta'],
    ['alpha', 'beta'],
  ],
  [['a:alpha', 'a:beta'], ['fixed']],
  [['a:fixed'], ['alpha', 'beta']],
])(
  'treats changing exec reads %j with output %j as progress',
  (keys, outputs) => {
    expect(execReadActions(keys, outputs)).toEqual([]);
  },
);

it('starts a fresh streak when changing exec output settles', () => {
  expect(
    execReadActions(['a:alpha', 'a:beta'], ['alpha', 'beta'], true),
  ).toEqual([
    [27, 'warn'],
    [29, 'compact'],
    [31, 'stop'],
  ]);
});

it.each(['alpha', 'beta'])(
  'still bounds alternating exec commands when the second returns %s',
  (second) => {
    expect(
      execReadActions(['a:alpha', 'b:' + second], ['alpha', second]),
    ).toEqual([
      [8, 'warn'],
      [10, 'compact'],
      [12, 'stop'],
    ]);
  },
);

it('bounds repeated empty-output code-mode exec shell reads and preserves exemptions', () => {
  const guard = new StalledToolGuard();
  const run = execReadSequence(true, guard);
  const emptyKey = getExecShellReadKey(
    [{ callId: 'exec-1:code:1', key: 'read-key' }],
    '',
  );
  const keyA = getExecShellReadKey(
    [{ callId: 'exec-1:code:1', key: 'read-key' }],
    'chunk-1',
  );
  const keyB = getExecShellReadKey(
    [{ callId: 'exec-1:code:1', key: 'read-key' }],
    'chunk-2',
  );
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    // Empty exec output with verified read-only shell key still escalates.
    for (let i = 0; i < 6; i++) {
      expect(run('', { shellReadKey: emptyKey })).toBeUndefined();
    }
    expect(run('', { shellReadKey: emptyKey })).toBe('warn');

    // Missing key, truncation, changed key, and 10s pacing break the streak.
    for (const resetStep of [
      () => run('chunk-1', { shellReadKey: undefined }),
      () => run('chunk-1', { shellReadKey: keyA, truncated: true }),
      () => run('chunk-2', { shellReadKey: keyB }),
      () => {
        clock.mockReturnValue(10_000);
        return run('chunk-1', { shellReadKey: keyA });
      },
    ]) {
      guard.reset();
      clock.mockReturnValue(0);
      for (let i = 0; i < 6; i++) {
        expect(run('chunk-1', { shellReadKey: keyA })).toBeUndefined();
      }
      expect(resetStep()).toBeUndefined();
      // Next identical call must not warn immediately because the streak broke.
      expect(run('chunk-1', { shellReadKey: keyA })).toBeUndefined();
    }
  } finally {
    clock.mockRestore();
  }
});

it('discounts LLM and command execution latency for slow single and alternating reads while preserving real pauses', async () => {
  const guard = new StalledToolGuard();
  const run = shellSequence(true, guard);
  let now = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    // Single command: 7s LLM + 4s command = 11s wall-clock per round (>= 10s),
    // with only 50ms of non-active overhead between rounds.
    const singleActions: Array<[number, string]> = [];
    for (let round = 1; round <= 12; round++) {
      if (round > 1) {
        now += 7_000;
        guard.discountShellReadActiveTime(7_000);
        now += 50 + 4_000;
      }
      const action = await run(
        'cat fixture.txt',
        success,
        { command: 'cat fixture.txt' },
        4_000,
      );
      if (action) singleActions.push([round, action]);
      if (action === 'compact') {
        now += 20_000;
        guard.resumeAfterCompaction();
      }
      if (action === 'stop') break;
    }
    expect(singleActions).toEqual([
      [7, 'warn'],
      [9, 'compact'],
      [11, 'stop'],
    ]);

    // Alternating pair: 6s LLM + 3s command = 9s per round (18s across a pair).
    guard.reset();
    now = 0;
    const altActions: Array<[number, string]> = [];
    for (let round = 1; round <= 14; round++) {
      if (round > 1) {
        now += 6_000;
        guard.discountShellReadActiveTime(6_000);
        now += 100 + 3_000;
      }
      const command = round % 2 === 1 ? 'cat a.txt' : 'cat b.txt';
      const action = await run(command, success, { command }, 3_000);
      if (action) altActions.push([round, action]);
      if (action === 'compact') {
        now += 20_000;
        guard.resumeAfterCompaction();
      }
      if (action === 'stop') break;
    }
    expect(altActions).toEqual([
      [8, 'warn'],
      [10, 'compact'],
      [12, 'stop'],
    ]);

    // Genuine >= 10s non-active pause (e.g. approval wait or deliberate pause)
    // still resets the streak even when LLM + command durations are discounted.
    guard.reset();
    now = 0;
    for (let i = 0; i < 6; i++) {
      if (i > 0) {
        now += 7_000;
        guard.discountShellReadActiveTime(7_000);
        now += 4_000;
      }
      expect(
        await run(
          'cat fixture.txt',
          success,
          { command: 'cat fixture.txt' },
          4_000,
        ),
      ).toBeUndefined();
    }
    now += 7_000;
    guard.discountShellReadActiveTime(7_000);
    now += 10_000 + 4_000; // 10s non-active pause + 4s command runtime
    expect(
      await run(
        'cat fixture.txt',
        success,
        { command: 'cat fixture.txt' },
        4_000,
      ),
    ).toBeUndefined();

    // Alternating pair with 5s non-active pause on each half (10s across the pair)
    // resets instead of warning.
    guard.reset();
    now = 0;
    for (let round = 1; round <= 10; round++) {
      if (round > 1) {
        now += 6_000;
        guard.discountShellReadActiveTime(6_000);
        now += 5_000 + 3_000; // 5s pause + 3s command
      }
      const command = round % 2 === 1 ? 'cat a.txt' : 'cat b.txt';
      expect(await run(command, success, { command }, 3_000)).toBeUndefined();
    }
  } finally {
    clock.mockRestore();
  }
});

it('discounts nested shell duration for code-mode exec while keeping JS waits exempt', () => {
  const guard = new StalledToolGuard();
  const key = getExecShellReadKey(
    [{ callId: 'exec-1:code:1', key: 'read-key' }],
    'ready',
  );
  let now = 0;
  let serial = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const observeExec = (shellReadDurationMs?: number) => {
    const id = `exec-${++serial}`;
    const parts = attachToolOutputProvenance(
      [
        {
          functionResponse: { name: 'exec', id, response: { output: 'ready' } },
        },
      ],
      {
        callId: id,
        toolName: 'exec',
        promptId: 'test',
        toolType: 'native',
        truncated: false,
        shellReadKey: key,
        ...(shellReadDurationMs !== undefined ? { shellReadDurationMs } : {}),
      },
    );
    return guard.observe(
      {
        role: 'model',
        parts: [
          { text: 'checking' },
          { functionCall: { name: 'exec', id, args: { source: 'read()' } } },
        ],
      },
      { role: 'user', parts },
    )?.action;
  };
  try {
    // 7s LLM + 4s nested shell execution => still escalates.
    const actions: Array<[number, string]> = [];
    for (let round = 1; round <= 12; round++) {
      if (round > 1) {
        now += 7_000;
        guard.discountShellReadActiveTime(7_000);
        now += 4_000;
      }
      const action = observeExec(4_000);
      if (action) actions.push([round, action]);
      if (action === 'compact') {
        now += 20_000;
        guard.resumeAfterCompaction();
      }
      if (action === 'stop') break;
    }
    expect(actions).toEqual([
      [7, 'warn'],
      [9, 'compact'],
      [11, 'stop'],
    ]);

    // 7s LLM + 10s JS wait + 4s nested shell (only 4s discounted) => exempt.
    guard.reset();
    now = 0;
    for (let round = 1; round <= 10; round++) {
      if (round > 1) {
        now += 7_000;
        guard.discountShellReadActiveTime(7_000);
        now += 10_000 + 4_000;
      }
      expect(observeExec(4_000)).toBeUndefined();
    }
  } finally {
    clock.mockRestore();
  }
});

it('treats safe jq pipelines as read-only and bounds repeated identical unknown-effect shell commands cautiously (#23737)', async () => {
  const guard = new StalledToolGuard();
  const run = shellSequence(true, guard);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    // Safe jq pipeline joins the read-only ladder (7 / 9 / 11).
    const jqActions: Array<[number, string]> = [];
    const jqCmd = "cat data.json | jq -r '.status'";
    for (let round = 1; round <= 12; round++) {
      const action = await run(jqCmd, success);
      if (action) jqActions.push([round, action]);
      if (action === 'compact') {
        clock.mockReturnValue(60_000);
        guard.resumeAfterCompaction();
      }
      if (action === 'stop') break;
    }
    expect(jqActions).toEqual([
      [7, 'warn'],
      [9, 'compact'],
      [11, 'stop'],
    ]);

    // Repeated identical exit-0 unknown command (custom CLI + python3 -c)
    // escalates at the higher conservative threshold (10 / 12 / 14) without
    // treating it as read-only or ever covering writes.
    guard.reset();
    clock.mockReturnValue(0);
    const customCmd =
      'my-cli api get-resource --id 123 2>/dev/null | python3 -c "import sys; print(sys.stdin.read())"';
    const unknownActions: Array<[number, string]> = [];
    for (let round = 1; round <= 20; round++) {
      const action = await run(customCmd, success);
      if (action) unknownActions.push([round, action]);
      if (action === 'compact') {
        clock.mockReturnValue(60_000);
        guard.resumeAfterCompaction();
      }
      if (action === 'stop') break;
    }
    expect(unknownActions).toEqual([
      [10, 'warn'],
      [12, 'compact'],
      [14, 'stop'],
    ]);

    // Writes remain completely exempt even past 14 identical exit-0 calls.
    guard.reset();
    clock.mockReturnValue(0);
    for (let round = 1; round <= 16; round++) {
      expect(await run('cat fixture.txt >> log', success)).toBeUndefined();
    }

    // Changed output or >= 10s pacing breaks the unknown shell streak.
    guard.reset();
    clock.mockReturnValue(0);
    for (let i = 0; i < 9; i++) {
      expect(await run(customCmd, success)).toBeUndefined();
    }
    expect(
      await run(customCmd, { ...success, output: 'changed' }),
    ).toBeUndefined();
    expect(
      await run(customCmd, { ...success, output: 'changed' }),
    ).toBeUndefined();

    guard.reset();
    clock.mockReturnValue(0);
    for (let i = 0; i < 9; i++) {
      expect(await run(customCmd, success)).toBeUndefined();
    }
    clock.mockReturnValue(10_000);
    expect(await run(customCmd, success)).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it('does not let a repeated unknown shell command wipe an interleaved unchanged read_file streak (#23737)', async () => {
  const guard = new StalledToolGuard();
  const runShell = shellSequence(true, guard);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const customCmd =
    'my-cli api get-resource --id 123 2>/dev/null | python3 -c "import sys; print(sys.stdin.read())"';
  let readSerial = 0;
  const runUnchangedRead = (output?: string) => {
    const id = `read-${++readSerial}`;
    const body =
      output ??
      'Wasted call — file /work/guide.md unchanged since it was last read in this conversation.';
    const parts = attachToolOutputProvenance(
      [
        {
          functionResponse: {
            name: 'read_file',
            id,
            response: { output: body },
          },
        },
      ],
      {
        callId: id,
        toolName: 'read_file',
        promptId: 'test',
        toolType: 'native',
        truncated: false,
      },
    );
    return guard.observe(
      {
        role: 'model',
        parts: [
          { text: 'Let me check the guide again.' },
          {
            functionCall: {
              id,
              name: 'read_file',
              args: { file_path: '/work/guide.md' },
            },
          },
        ],
      },
      { role: 'user', parts },
    )?.action;
  };
  try {
    // Prime the unknown shell command once, then alternate unchanged read_file
    // with the exact same unknown shell call.
    expect(await runShell(customCmd, success)).toBeUndefined();
    const actions: Array<[number, string]> = [];
    for (let step = 1; step <= 16; step++) {
      const action =
        step % 2 === 1
          ? runUnchangedRead()
          : await runShell(customCmd, success);
      if (action) actions.push([step, action]);
      if (action === 'compact') {
        clock.mockReturnValue(60_000);
        guard.resumeAfterCompaction();
      }
      if (action === 'stop') break;
    }
    expect(actions).toEqual([
      [9, 'warn'],
      [11, 'compact'],
      [13, 'stop'],
    ]);

    // New file evidence from read_file clears both streaks.
    guard.reset();
    clock.mockReturnValue(0);
    expect(await runShell(customCmd, success)).toBeUndefined();
    for (let i = 0; i < 4; i++) {
      expect(runUnchangedRead()).toBeUndefined();
      expect(await runShell(customCmd, success)).toBeUndefined();
    }
    expect(
      runUnchangedRead('new updated line 1\nnew updated line 2'),
    ).toBeUndefined();
    expect(await runShell(customCmd, success)).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});
