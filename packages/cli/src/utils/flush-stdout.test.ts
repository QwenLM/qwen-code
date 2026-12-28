/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';

const SIZE = 1_000_000;

describe('flushStdout', () => {
  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
  });

  // Writes more than a pipe holds, then flushes and exits with 7.
  const start = async ({ before = '', during = '' } = {}) => {
    const module = new URL('./flush-stdout.ts', import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `const { flushStdout, limitStdoutFlush } =
           await import(${JSON.stringify(module)});
         process.stdout.write('x'.repeat(${SIZE}));
         ${before}
         const flushed = flushStdout();
         process.stderr.write('waiting');
         ${during}
         await flushed;
         process.exit(7);`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    );
    children.push(child);
    const exited = once(child, 'exit');
    await once(child.stderr!, 'data');
    return { child, exited };
  };

  it('waits for a slow reader', async () => {
    const { child, exited } = await start();
    await delay(1_000);
    let received = 0;
    child.stdout!.on('data', (chunk: Buffer) => (received += chunk.length));
    await once(child.stdout!, 'end');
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
        const { child, exited } = await start();
        await delay(200);
        expect(child.exitCode).toBeNull();
        child.kill(signal);
        expect(await exited).toEqual([code, null]);
      },
      20_000,
    );

    it('stops waiting when the supervising process is gone', async () => {
      const { child, exited } = await start();
      await delay(200);
      expect(child.exitCode).toBeNull();
      child.disconnect();
      expect(await exited).toEqual([7, null]);
    }, 20_000);

    it('waits five seconds for a run that was told to stop', async () => {
      const runs = [
        { before: 'limitStdoutFlush();' },
        { during: 'limitStdoutFlush();' },
      ].map(async (when) => {
        const { child, exited } = await start(when);
        await delay(4_000);
        expect(child.exitCode).toBeNull();
        expect(await exited).toEqual([7, null]);
      });
      await Promise.all(runs);
    }, 20_000);
  });
});
