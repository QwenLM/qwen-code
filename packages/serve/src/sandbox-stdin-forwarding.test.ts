/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
const execSyncMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    default: {
      ...actual,
      execSync: execSyncMock,
      spawn: spawnMock,
    },
    execSync: execSyncMock,
    spawn: spawnMock,
  };
});

import { start_sandbox } from './sandbox.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  spawnMock.mockReset();
  execSyncMock.mockReset();
});

function withFakeStdin(
  buffered: string | undefined,
  fn: (fakeStdin: PassThrough & { isTTY?: boolean }) => Promise<void>,
): Promise<void> {
  const fakeStdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  fakeStdin.isTTY = false;
  if (buffered !== undefined) {
    fakeStdin.write(buffered);
  }
  const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  Object.defineProperty(process, 'stdin', {
    value: fakeStdin,
    configurable: true,
  });
  return fn(fakeStdin).finally(() => {
    if (originalStdin) {
      Object.defineProperty(process, 'stdin', originalStdin);
    }
  });
}

describe('start_sandbox stdin forwarding', () => {
  it('forwards buffered stdin over a pipe instead of inheriting fd 0 when forwardStdin is set (sandbox-exec)', async () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    vi.spyOn(fs, 'realpathSync').mockImplementation(
      (filePath) => String(filePath) || '/tmp',
    );
    execSyncMock.mockReturnValue(Buffer.from('/tmp/cache\n'));

    const initFrame = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n';
    await withFakeStdin(initFrame, async () => {
      const childStdin = new PassThrough();
      const received: string[] = [];
      childStdin.on('data', (chunk: Buffer) =>
        received.push(chunk.toString('utf8')),
      );
      const child = Object.assign(new EventEmitter(), { stdin: childStdin });
      spawnMock.mockReturnValue(child);

      const result = start_sandbox(
        { command: 'sandbox-exec', image: '' },
        [],
        undefined,
        [process.execPath, '/path/to/cli.js', '--acp'],
        undefined,
        { forwardStdin: true },
      );

      expect(spawnMock).toHaveBeenCalledOnce();
      const [command, args] = spawnMock.mock.calls[0]!;
      expect(command).toBe('sandbox-exec');
      expect(args.slice(-3, -1)).toEqual(['sh', '-c']);
      expect(args.at(-1)).toContain(
        `QWEN_CODE_SEATBELT_PARENT_PID=${process.pid} exec `,
      );
      expect(spawnMock.mock.calls[0]?.[2]?.stdio).toEqual([
        'pipe',
        'inherit',
        'inherit',
      ]);

      await vi.waitFor(() => expect(received.join('')).toBe(initFrame));

      // EPIPE on child.stdin before or after close must not crash the wrapper.
      expect(() =>
        childStdin.emit(
          'error',
          Object.assign(new Error('EPIPE'), { code: 'EPIPE' }),
        ),
      ).not.toThrow();

      child.emit('close', 0);
      await expect(result).resolves.toBe(0);

      expect(() =>
        childStdin.emit(
          'error',
          Object.assign(new Error('EPIPE'), { code: 'EPIPE' }),
        ),
      ).not.toThrow();
    });
  });

  it('forwards buffered stdin over a pipe in container sandboxes when forwardStdin is set', async () => {
    vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'realpathSync').mockImplementation((filePath) =>
      String(filePath),
    );
    execSyncMock.mockReturnValue(Buffer.from(''));

    const initFrame = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n';
    await withFakeStdin(initFrame, async () => {
      const imageCheck = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
      });
      const childStdin = new PassThrough();
      const received: string[] = [];
      childStdin.on('data', (chunk: Buffer) =>
        received.push(chunk.toString('utf8')),
      );
      const child = Object.assign(new EventEmitter(), { stdin: childStdin });
      spawnMock
        .mockImplementationOnce(() => {
          queueMicrotask(() => {
            imageCheck.stdout.emit('data', Buffer.from('sha256:abc\n'));
            imageCheck.emit('close', 0);
          });
          return imageCheck;
        })
        .mockReturnValueOnce(child);

      const result = start_sandbox(
        { command: 'docker', image: 'ghcr.io/qwenlm/qwen-code:1.0.0' },
        [],
        undefined,
        [process.execPath, '/path/to/cli.js', '--acp'],
        undefined,
        { forwardStdin: true },
      );

      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      expect(spawnMock.mock.calls[1]?.[2]?.stdio).toEqual([
        'pipe',
        'inherit',
        'inherit',
      ]);
      await vi.waitFor(() => expect(received.join('')).toBe(initFrame));

      child.emit('close', 0, null);
      await expect(result).resolves.toBe(0);
    });
  });

  it('auto-forwards non-TTY stdin when unread bytes are already buffered in process.stdin', async () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    vi.spyOn(fs, 'realpathSync').mockImplementation(
      (filePath) => String(filePath) || '/tmp',
    );
    execSyncMock.mockReturnValue(Buffer.from('/tmp/cache\n'));

    await withFakeStdin('buffered-before-sandbox\n', async () => {
      const childStdin = new PassThrough();
      const received: string[] = [];
      childStdin.on('data', (chunk: Buffer) =>
        received.push(chunk.toString('utf8')),
      );
      const child = Object.assign(new EventEmitter(), { stdin: childStdin });
      spawnMock.mockReturnValue(child);

      const result = start_sandbox(
        { command: 'sandbox-exec', image: '' },
        [],
        undefined,
        [process.execPath, '/path/to/cli.js', '--acp'],
      );

      expect(spawnMock.mock.calls[0]?.[2]?.stdio).toEqual([
        'pipe',
        'inherit',
        'inherit',
      ]);
      await vi.waitFor(() =>
        expect(received.join('')).toBe('buffered-before-sandbox\n'),
      );

      child.emit('close', 0);
      await expect(result).resolves.toBe(0);
    });
  });
});
