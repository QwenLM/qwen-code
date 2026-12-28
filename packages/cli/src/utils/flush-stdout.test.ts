/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';

const SIZE = 1_000_000;

describe('flushStdout', () => {
  let child: ChildProcessByStdio<null, Readable, Readable>;

  afterEach(() => {
    child.kill('SIGKILL');
  });

  // Writes more than a pipe holds, then flushes and exits with 7.
  const start = (limitMs = '') => {
    const module = new URL('./flush-stdout.ts', import.meta.url).href;
    child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `const { flushStdout } = await import(${JSON.stringify(module)});
         process.stdout.write('x'.repeat(${SIZE}));
         process.stderr.write('written');
         await flushStdout(${limitMs});
         process.exit(7);`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return once(child, 'exit');
  };

  it('waits for a slow reader', async () => {
    const exited = start();
    await delay(1_000);
    let received = 0;
    child.stdout.on('data', (chunk: Buffer) => (received += chunk.length));
    await once(child.stdout, 'end');
    expect(await exited).toEqual([7, null]);
    expect(received).toBe(SIZE);
  }, 20_000);

  // Windows writes to a pipe synchronously, so nothing is left to wait for.
  describe.skipIf(process.platform === 'win32')('without a reader', () => {
    it.each([
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ] as const)(
      'stops waiting on %s',
      async (signal, code) => {
        const exited = start();
        await once(child.stderr, 'data');
        await delay(200);
        expect(child.exitCode).toBeNull();
        child.kill(signal);
        expect(await exited).toEqual([code, null]);
      },
      20_000,
    );

    it('stops waiting at its limit', async () => {
      expect(await start('300')).toEqual([7, null]);
    }, 20_000);
  });
});
