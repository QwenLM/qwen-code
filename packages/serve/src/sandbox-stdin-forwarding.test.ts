/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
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

describe.skipIf(process.platform === 'win32')(
  'start_sandbox Docker output forwarding',
  () => {
    function mockContainerLaunch() {
      vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'realpathSync').mockImplementation((filePath) =>
        String(filePath),
      );
      vi.spyOn(fs, 'writeFileSync').mockReturnValue(undefined);
      execSyncMock.mockReturnValue(Buffer.from(''));
      const imageCheck = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
      });
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn<(signal: NodeJS.Signals) => boolean>(),
      });
      const finish = (
        code: number | null,
        signal: NodeJS.Signals | null = null,
      ) => {
        child.exitCode = code;
        child.signalCode = signal;
        child.stdout.end();
        child.stderr.end();
        child.emit('close', code, signal);
      };
      child.kill.mockReturnValue(true);
      spawnMock
        .mockImplementationOnce(() => {
          queueMicrotask(() => {
            imageCheck.stdout.emit('data', Buffer.from('image-id'));
            imageCheck.emit('close', 0);
          });
          return imageCheck;
        })
        .mockReturnValueOnce(child);
      return Object.assign(child, { finish });
    }

    function holdHostWrite(
      stream: 'stdout' | 'stderr',
      payload: Buffer,
      trailingPayload?: Buffer,
    ) {
      let pending: ((error?: Error) => void) | undefined;
      const received: Buffer[] = [];
      const output = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          if (!payload.equals(chunk)) {
            if (trailingPayload?.equals(chunk)) received.push(chunk);
            callback();
            return;
          }
          received.push(chunk);
          pending = callback;
        },
      });
      vi.spyOn(process, stream, 'get').mockReturnValue(
        output as unknown as (typeof process)[typeof stream],
      );
      return {
        received,
        pending: () => pending !== undefined,
        finish(error?: Error) {
          const callback = pending;
          pending = undefined;
          callback?.(error);
        },
      };
    }

    it.each([
      ['stdout', 'drains'],
      ['stderr', 'drains'],
      ['stdout', 'closes early'],
      ['stdout', 'closes with the other reader'],
      ['stderr', 'closes with the other reader'],
      ['stdout', 'closes after Docker exits'],
      ['stderr', 'closes after Docker exits'],
    ] as const)(
      'handles %s when the host reader %s',
      async (stream, reader) => {
        const payload = Buffer.from('result\n');
        const output = holdHostWrite(stream, payload);
        const otherStream = stream === 'stdout' ? 'stderr' : 'stdout';
        const otherPayload = Buffer.from('other result\n');
        const otherOutput = holdHostWrite(otherStream, otherPayload);
        const brokenPipe = Object.assign(new Error('reader closed'), {
          code: 'EPIPE',
        });
        const child = mockContainerLaunch();

        await withFakeStdin(undefined, async () => {
          const finished = vi.fn();
          const run = start_sandbox(
            { command: 'docker', image: 'example.com/qwen-code:latest' },
            [],
            undefined,
            [
              process.execPath,
              '/path/to/cli.js',
              '--input-format',
              'stream-json',
            ],
            undefined,
            { forwardOutput: true },
          );
          void run.then(finished, () => {});
          await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
          expect(spawnMock.mock.calls[1]?.[2]?.stdio).toEqual([
            'inherit',
            'pipe',
            'pipe',
          ]);
          try {
            child[stream].write(payload);
            child[otherStream].write(otherPayload);
            await vi.waitFor(() => {
              expect(output.pending()).toBe(true);
              expect(otherOutput.pending()).toBe(true);
            });

            if (
              reader === 'closes early' ||
              reader === 'closes with the other reader'
            ) {
              output.finish(brokenPipe);
              await vi.waitFor(() =>
                expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL'),
              );
              if (reader === 'closes with the other reader') {
                otherOutput.finish(brokenPipe);
              }
              await vi.waitFor(() =>
                expect(child[otherStream].destroyed).toBe(true),
              );
              expect(child.kill).toHaveBeenCalledTimes(1);
              expect(finished).not.toHaveBeenCalled();
              child.finish(null, 'SIGKILL');
              await expect(run).resolves.toBe(1);
              // The opposite host write can fail after its relay was canceled.
              otherOutput.finish(brokenPipe);
              await new Promise<void>((resolve) => setImmediate(resolve));
              expect(child.kill).toHaveBeenCalledTimes(1);
            } else {
              child.finish(7);
              await new Promise<void>((resolve) => setImmediate(resolve));
              expect(finished).not.toHaveBeenCalled();
              output.finish(reader === 'drains' ? undefined : brokenPipe);
              await new Promise<void>((resolve) => setImmediate(resolve));
              expect(finished).not.toHaveBeenCalled();
              otherOutput.finish();
              await expect(run).resolves.toBe(7);
              expect(child.kill).not.toHaveBeenCalled();
            }
            expect(Buffer.concat(output.received)).toEqual(payload);
            expect(Buffer.concat(otherOutput.received)).toEqual(otherPayload);
          } finally {
            output.finish();
            otherOutput.finish();
            if (child.exitCode === null && child.signalCode === null) {
              child.finish(1);
            }
            await run;
          }
        });
      },
    );

    it.each([
      ['one-shot', ['-p', 'test']],
      ['stream-JSON', ['--input-format', 'stream-json']],
    ] as const)(
      'drains queued %s stdout after stderr closes',
      async (_, args) => {
        const first = Buffer.alloc(128 * 1024, 'a');
        const tail = Buffer.from('queued stdout\n');
        const diagnostic = Buffer.from('diagnostic\n');
        const stdout = holdHostWrite('stdout', first, tail);
        const stderr = holdHostWrite('stderr', diagnostic);
        const child = mockContainerLaunch();

        await withFakeStdin(undefined, async () => {
          const finished = vi.fn();
          const run = start_sandbox(
            { command: 'docker', image: 'example.com/qwen-code:latest' },
            [],
            undefined,
            [process.execPath, '/path/to/cli.js', ...args],
            undefined,
            { forwardOutput: true },
          );
          void run.then(finished, () => {});

          try {
            await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
            child.stdout.write(first);
            await vi.waitFor(() => expect(stdout.pending()).toBe(true));
            child.stdout.write(tail);
            expect(child.stdout.readableLength).toBe(tail.length);

            child.stderr.write(diagnostic);
            await vi.waitFor(() => expect(stderr.pending()).toBe(true));
            stderr.finish(
              Object.assign(new Error('reader closed'), { code: 'EPIPE' }),
            );
            await vi.waitFor(() =>
              expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL'),
            );
            child.finish(null, 'SIGKILL');
            await new Promise<void>((resolve) => setImmediate(resolve));
            const returnedBeforeStdoutDrained = finished.mock.calls.length > 0;

            stdout.finish();
            await expect(run).resolves.toBe(1);
            expect(stdout.received.map((chunk) => chunk.length)).toEqual([
              first.length,
              tail.length,
            ]);
            expect(stdout.received[1]).toEqual(tail);
            expect(returnedBeforeStdoutDrained).toBe(false);
          } finally {
            stdout.finish();
            stderr.finish();
            if (child.exitCode === null && child.signalCode === null) {
              child.finish(1);
            }
            await run;
          }
        });
      },
    );

    it.each([
      ['docker', true, false],
      ['docker', false, true],
      ['podman', false, false],
    ] as const)(
      'inherits stdout for %s (stdin TTY: %s, stdout TTY: %s)',
      async (command, stdinTTY, stdoutTTY) => {
        const child = mockContainerLaunch();
        const hostStdout = Object.assign(new PassThrough(), {
          isTTY: stdoutTTY,
        });
        vi.spyOn(process, 'stdout', 'get').mockReturnValue(
          hostStdout as unknown as typeof process.stdout,
        );
        await withFakeStdin(undefined, async (stdin) => {
          stdin.isTTY = stdinTTY;
          const run = start_sandbox(
            { command, image: 'example.com/qwen-code:latest' },
            [],
            undefined,
            [process.execPath, '/path/to/cli.js', '-p', 'test'],
            undefined,
            { forwardOutput: true },
          );
          await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
          expect(spawnMock.mock.calls[1]?.[2]?.stdio).toBe('inherit');
          child.finish(0);
          await expect(run).resolves.toBe(0);
        });
      },
    );
  },
);
