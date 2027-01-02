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

describe('exitAfterStdout', () => {
  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
  });

  // Writes more than a pipe holds, then flushes and exits with 7.
  const start = async ({
    before = '',
    during = '',
    writeFromLauncher = false,
  } = {}) => {
    const module = new URL('./flush-stdout.ts', import.meta.url).href;
    const args = [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `const { exitAfterStdout, limitStdoutFlush } =
           await import(${JSON.stringify(module)});
         process.stdout.write('x'.repeat(${SIZE}));
         ${before}
         const exiting = exitAfterStdout(7);
         process.stderr.write('waiting');
         ${during}
         await exiting;`,
    ];
    const launcher = `const { spawn } = await import('node:child_process');
      const { once } = await import('node:events');
      const worker = spawn(process.execPath, ${JSON.stringify(args)},
        { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      const [code] = await once(worker, 'exit');
      if (code !== 7) process.exit(code ?? 1);
      process.stdout.on('error', () => process.exit(1));
      process.stdout.write('y', () => process.exit(7));`;
    const child = spawn(
      process.execPath,
      writeFromLauncher ? ['--input-type=module', '-e', launcher] : args,
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    );
    children.push(child);
    const exited = once(child, 'exit');
    if (process.platform !== 'win32') await once(child.stderr!, 'data');
    return { child, exited };
  };

  it.each(['node', 'bun'])(
    'waits for a slow reader using %s stdout',
    async (runtime) => {
      const { child, exited } = await start({
        // Exercise Bun's zero-length report when the test runner uses Node.
        before:
          runtime === 'bun'
            ? `Object.defineProperty(process.versions, 'bun', { value: '1.4.4' });
           Object.defineProperty(process.stdout, 'writableLength', { value: 0 });`
            : '',
      });
      await delay(1_000);
      let received = 0;
      child.stdout!.on('data', (chunk: Buffer) => (received += chunk.length));
      await once(child.stdout!, 'end');
      expect(await exited).toEqual([7, null]);
      expect(received).toBe(SIZE);
    },
    20_000,
  );

  describe.skipIf(process.platform === 'win32')('with a POSIX pipe', () => {
    it('leaves inherited stdout writable for the launcher', async () => {
      const { child, exited } = await start({ writeFromLauncher: true });
      const chunks: Buffer[] = [];
      child.stdout!.on('data', (chunk: Buffer) => chunks.push(chunk));
      await once(child.stdout!, 'end');
      expect(await exited).toEqual([7, null]);
      expect(Buffer.concat(chunks).toString()).toBe(`${'x'.repeat(SIZE)}y`);
    }, 20_000);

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

    it('exits when the reader closes while stdout is pending', async () => {
      const { child, exited } = await start();
      child.stdout!.destroy();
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
