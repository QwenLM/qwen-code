/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const parentPid = vi.hoisted(() => vi.fn(() => process.ppid));
vi.mock('node:process', () => ({
  default: new Proxy(process, {
    get: (target, name) =>
      name === 'ppid' ? parentPid() : Reflect.get(target, name),
  }),
}));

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

describe('flushStdout with queued output', () => {
  const write = vi.fn<(chunk: string, callback: () => void) => boolean>();

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    parentPid.mockReset().mockImplementation(() => process.ppid);
    write.mockReset().mockReturnValue(false);
    vi.spyOn(process, 'stdout', 'get').mockReturnValue({
      destroyed: false,
      writableLength: 1,
      on: vi.fn(),
      write,
    } as unknown as typeof process.stdout);
    vi.spyOn(process, 'once').mockReturnValue(process);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('keeps waiting for a connected reader on natural exit', async () => {
    const { flushStdout } = await import('./flush-stdout.js');
    const finished = vi.fn();
    const flushing = flushStdout().then(finished);

    await vi.advanceTimersByTimeAsync(5_001);
    expect(finished).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledOnce();

    write.mock.calls[0]![1]();
    await flushing;
    expect(finished).toHaveBeenCalledOnce();
  });

  it('bounds the stdout wait for a stopped run to five seconds', async () => {
    const { flushStdout, STOPPED_FLUSH_LIMIT_MS } = await import(
      './flush-stdout.js'
    );
    const finished = vi.fn();
    void flushStdout(STOPPED_FLUSH_LIMIT_MS).then(finished);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toHaveBeenCalledOnce();
  });

  it.each(['before', 'during'] as const)(
    'ends the stdout wait when the supervisor disconnects %s the wait',
    async (timing) => {
      const { flushStdout, notifySupervisorDisconnected } = await import(
        './flush-stdout.js'
      );
      const finished = vi.fn();
      if (timing === 'before') notifySupervisorDisconnected();

      void flushStdout().then(finished);
      if (timing === 'during') {
        await vi.advanceTimersByTimeAsync(0);
        expect(finished).not.toHaveBeenCalled();
        notifySupervisorDisconnected();
      }

      await vi.advanceTimersByTimeAsync(0);
      expect(finished).toHaveBeenCalledOnce();
      expect(write).toHaveBeenCalledTimes(timing === 'before' ? 0 : 1);
    },
  );

  it.each(['before', 'during'] as const)(
    'starts the five-second limit for a stop %s the wait',
    async (timing) => {
      const { flushStdout, notifyRunStopped } = await import(
        './flush-stdout.js'
      );
      const finished = vi.fn();
      if (timing === 'before') notifyRunStopped();
      void flushStdout().then(finished);
      if (timing === 'during') {
        await vi.advanceTimersByTimeAsync(6_000);
        expect(finished).not.toHaveBeenCalled();
        notifyRunStopped();
      }

      await vi.advanceTimersByTimeAsync(4_999);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(finished).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['before', 'during'] as const)(
    'ends the stdout wait when the Seatbelt launcher is gone %s the wait',
    async (timing) => {
      const launcherPid = 1234;
      vi.stubEnv('SANDBOX', 'sandbox-exec');
      vi.stubEnv('QWEN_CODE_SEATBELT_PARENT_PID', String(launcherPid));
      parentPid.mockReturnValue(timing === 'before' ? 1 : launcherPid);
      const { flushStdout } = await import('./flush-stdout.js');
      const finished = vi.fn();
      void flushStdout().then(finished);
      if (timing === 'during') {
        await vi.advanceTimersByTimeAsync(6_000);
        expect(finished).not.toHaveBeenCalled();
        parentPid.mockReturnValue(1);
      }

      await vi.advanceTimersByTimeAsync(100);
      expect(finished).toHaveBeenCalledOnce();
      expect(write).toHaveBeenCalledTimes(timing === 'before' ? 0 : 1);
      expect(vi.getTimerCount()).toBe(0);
      expect(process.env['QWEN_CODE_SEATBELT_PARENT_PID']).toBeUndefined();
    },
  );

  it('finishes a natural Seatbelt exit when the queue drains', async () => {
    vi.stubEnv('SANDBOX', 'sandbox-exec');
    vi.stubEnv('QWEN_CODE_SEATBELT_PARENT_PID', '1234');
    parentPid.mockReturnValue(1234);
    const { flushStdout } = await import('./flush-stdout.js');
    const finished = vi.fn();
    const flushing = flushStdout().then(finished);

    await vi.advanceTimersByTimeAsync(6_000);
    expect(finished).not.toHaveBeenCalled();
    write.mock.calls[0]![1]();
    await flushing;
    expect(finished).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
