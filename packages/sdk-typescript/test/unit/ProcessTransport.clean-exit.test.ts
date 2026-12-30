/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessTransport } from '../../src/transport/ProcessTransport.js';
import type { TransportOptions } from '../../src/types/types.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn, fork: vi.fn() }));
const transports: ProcessTransport[] = [];

function setup(
  options: Pick<TransportOptions, 'logLevel' | 'abortController'> = {
    logLevel: 'debug',
  },
) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill: vi.fn(() => true),
  });
  spawn.mockReturnValue(child as unknown as ChildProcess);
  const stderr = vi.fn();
  const transport = new ProcessTransport({
    spawnInfo: {
      command: 'qwen-test',
      args: [],
      type: 'native',
      originalInput: 'qwen-test',
    },
    stderr,
    ...options,
  });
  transports.push(transport);
  return { child, transport, stderr };
}

afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.close()));
  vi.clearAllMocks();
});

describe('ProcessTransport clean child exit', () => {
  it.each(['waitForExit', 'close'])(
    'preserves abort after a pipe error before close delivery via %s',
    async (consumer) => {
      const abortController = new AbortController();
      const { child, transport } = setup({ abortController });
      child.stdin.emit('error', new Error('write EPIPE'));
      abortController.abort();
      child.signalCode = 'SIGTERM';
      if (consumer === 'close') await transport.close();
      await expect(transport.waitForExit()).rejects.toMatchObject({
        name: 'AbortError',
      });
      child.emit('close', null, 'SIGTERM');
      expect(transport.exitError?.name).toBe('AbortError');
    },
  );

  it.each(['waitForExit', 'readMessages', 'close'])(
    'accepts an already-exited clean child before close through %s',
    async (consumer) => {
      const { child, transport, stderr } = setup();
      const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      child.stdin.emit('error', error);
      expect(transport.exitError?.cause).toBe(error);
      child.exitCode = 0;

      if (consumer === 'readMessages') {
        const next = transport.readMessages().next();
        child.stdout.end();
        await expect(next).resolves.toEqual({ done: true, value: undefined });
      } else if (consumer === 'close') {
        await expect(transport.close()).resolves.toBeUndefined();
      } else {
        await expect(transport.waitForExit()).resolves.toBeUndefined();
      }
      expect(transport.exitError).toBeNull();

      child.emit('close', 0, null);
      await expect(transport.waitForExit()).resolves.toBeUndefined();
      expect(transport.exitError).toBeNull();
      expect(
        stderr.mock.calls
          .flat()
          .filter((line: string) =>
            line.includes('Discarding stdin error after successful child exit'),
          ),
      ).toHaveLength(1);
    },
  );

  it.each([
    { code: null, signal: 'SIGTERM' as const },
    { code: 143, signal: null },
    { code: 130, signal: null },
  ])(
    'clears a provisional pipe error on requested shutdown ($code, $signal)',
    async ({ code, signal }) => {
      const { child, transport } = setup();
      const waiting = transport.waitForExit();
      child.stdin.emit('error', new Error('write EPIPE'));
      await transport.close();
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      child.exitCode = code;
      child.signalCode = signal;
      child.emit('close', code, signal);
      await expect(waiting).resolves.toBeUndefined();
      await expect(transport.waitForExit()).resolves.toBeUndefined();
      expect(transport.exitError).toBeNull();
    },
  );

  it('retains a failed pipe when its timeout initiated termination', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { child, transport } = setup();
      const failure = new Error('write EPIPE');
      child.stdin.emit('error', failure);
      vi.advanceTimersByTime(1000);
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      await transport.close();
      child.signalCode = 'SIGTERM';
      child.emit('close', null, 'SIGTERM');
      await expect(transport.waitForExit()).rejects.toMatchObject({
        cause: failure,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not log a benign stdin failure as an error at the default log level', async () => {
    const { child, transport, stderr } = setup({});
    child.stdin.emit(
      'error',
      Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
    );
    child.exitCode = 0;
    child.emit('close', 0, null);
    await expect(transport.waitForExit()).resolves.toBeUndefined();
    expect(stderr.mock.calls.flat().join('\n')).not.toContain('[ERROR]');
  });

  it.each(['before-close', 'after-close'])(
    'does not turn a clean exit into failure for an EPIPE %s',
    async (order) => {
      const { child, transport, stderr } = setup();
      const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      if (order === 'before-close') {
        child.stdin.emit('error', error);
        expect(transport.exitError?.cause).toBe(error);
      }
      child.exitCode = 0;
      child.emit('close', 0, null);
      if (order === 'after-close') child.stdin.emit('error', error);
      await expect(transport.waitForExit()).resolves.toBeUndefined();
      expect(transport.exitError).toBeNull();
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(
          'Discarding stdin error after successful child exit: CLI stdin error: write EPIPE',
        ),
      );
    },
  );

  it('preserves the first failure while separately reporting a later process error', () => {
    const { child, transport, stderr } = setup();
    const original = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    child.stdin.emit('error', original);
    child.emit('error', new Error('kill ESRCH'));
    expect(transport.exitError?.cause).toBe(original);
    expect(stderr.mock.calls.flat().join('\n')).toContain(
      'CLI process error: kill ESRCH',
    );
  });

  it('still rejects a nonzero exit after stdin failure', async () => {
    const { child, transport } = setup();
    const original = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    child.stdin.emit('error', original);
    child.exitCode = 1;
    await expect(transport.waitForExit()).rejects.toMatchObject({
      cause: original,
      message: expect.stringContaining('CLI process exited with code 1'),
    });
    child.emit('close', 1, null);
    await expect(transport.waitForExit()).rejects.toMatchObject({
      cause: original,
      message: expect.stringContaining('CLI process exited with code 1'),
    });
  });
});
