/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { ClientSideConnection } from '@agentclientprotocol/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessRegistry } from './process-registry.js';

const { mockExecFile, mockSpawn, mockSpawnSync } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
  mockSpawn: vi.fn(),
  mockSpawnSync: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: mockExecFile,
    spawn: mockSpawn,
    spawnSync: mockSpawnSync,
  };
});

import { createSpawnChannelFactory } from './spawnChannel.js';

const PIPE_LIMITS = {
  maxFrameBytes: 4096,
  maxQueuedMessages: 4,
  maxQueuedBytes: 16_384,
} as const;

function createFakeChildProcess(): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 12345,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  });
  return child as unknown as ChildProcess;
}

describe('spawnChannel teardown EOF classification', () => {
  beforeEach(() => {
    mockExecFile.mockReset();
    mockSpawn.mockReset();
    mockSpawnSync.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    {
      name: 'suppresses ndjson_unexpected_eof during planned channel.kill()',
      trigger: 'kill' as const,
      trailingStdout: '',
      expectedErrorCode: undefined,
    },
    {
      name: 'suppresses ndjson_unexpected_eof during ProcessRegistry.shutdown()',
      trigger: 'registry' as const,
      trailingStdout: '',
      expectedErrorCode: undefined,
    },
    {
      name: 'still reports incomplete frames during planned channel.kill()',
      trigger: 'kill' as const,
      trailingStdout: '{"jsonrpc":"2.0"',
      expectedErrorCode: 'ndjson_incomplete_frame',
    },
  ])('$name', async ({ trigger, trailingStdout, expectedErrorCode }) => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    let alive = true;
    const finishChild = () => {
      alive = false;
      (child.stdout as PassThrough).end(trailingStdout);
      child.emit('exit', 0, null);
    };
    mockExecFile.mockImplementation((...args: unknown[]) => {
      const cb = args[3] as (e: Error | null, o: string, err: string) => void;
      if (process.platform === 'win32') finishChild();
      cb(null, process.platform === 'win32' ? '' : '12345 1 12345 S\n', '');
      return new EventEmitter();
    });
    vi.spyOn(process, 'kill').mockImplementation(((
      _pid: number,
      signal?: string | number,
    ) => {
      if (signal === 'SIGTERM') finishChild();
      else if (signal === 0 && !alive) {
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      }
      return true;
    }) as typeof process.kill);

    const onTransportError = vi.fn();
    const processRegistry = new ProcessRegistry();
    const channel = await createSpawnChannelFactory({
      processRegistry,
      pipeHooks: { onTransportError },
      pipeLimits: PIPE_LIMITS,
    })('/tmp/project');
    const connection = new ClientSideConnection(
      () => ({}) as never,
      channel.stream,
    );
    const transportFailed = vi.fn();
    void channel.transportFailed?.then(transportFailed, transportFailed);

    await expect(
      trigger === 'kill' ? channel.kill() : processRegistry.shutdown(),
    ).resolves.toBeUndefined();
    await expect(connection.closed).resolves.toBeUndefined();
    if (expectedErrorCode) {
      await expect(channel.transportFailed).resolves.toMatchObject({
        code: expectedErrorCode,
      });
    } else {
      expect(transportFailed).not.toHaveBeenCalled();
      expect(onTransportError).not.toHaveBeenCalled();
    }
  });

  it('suppresses ndjson_unexpected_eof during ProcessRegistry.killAllSync()', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    mockSpawnSync.mockReturnValue({
      status: 0,
      stdout: '12345 1 12345 S\n',
      stderr: '',
    });
    vi.spyOn(process, 'kill').mockImplementation(((
      _pid: number,
      signal?: string | number,
    ) => {
      if (signal === 'SIGKILL') {
        (child.stdout as PassThrough).end();
        child.emit('exit', null, 'SIGKILL');
        return true;
      }
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    }) as typeof process.kill);

    const onTransportError = vi.fn();
    const processRegistry = new ProcessRegistry();
    const channel = await createSpawnChannelFactory({
      processRegistry,
      pipeHooks: { onTransportError },
      pipeLimits: PIPE_LIMITS,
    })('/tmp/project');
    const connection = new ClientSideConnection(
      () => ({}) as never,
      channel.stream,
    );
    const transportFailed = vi.fn();
    void channel.transportFailed?.then(transportFailed, transportFailed);

    processRegistry.killAllSync();
    if (process.platform === 'win32') {
      (child.stdout as PassThrough).end();
      child.emit('exit', null, 'SIGKILL');
    }

    await expect(channel.exited).resolves.toEqual({
      exitCode: null,
      signalCode: 'SIGKILL',
    });
    await expect(connection.closed).resolves.toBeUndefined();
    expect(transportFailed).not.toHaveBeenCalled();
    expect(onTransportError).not.toHaveBeenCalled();
  });

  it('still reports ndjson_unexpected_eof when an unplanned crash emits exit before stdout EOF', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    });

    const onTransportError = vi.fn();
    const processRegistry = new ProcessRegistry();
    const channel = await createSpawnChannelFactory({
      processRegistry,
      pipeHooks: { onTransportError },
      pipeLimits: PIPE_LIMITS,
    })('/tmp/project');
    const connection = new ClientSideConnection(
      () => ({}) as never,
      channel.stream,
    );

    // Crash delivers `exit` before stdout EOF is pumped (common on POSIX).
    child.emit('exit', 1, null);
    (child.stdout as PassThrough).end();

    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_unexpected_eof',
    });
    await expect(connection.closed).resolves.toBeUndefined();
    expect(onTransportError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'ndjson_unexpected_eof' }),
    );
  });
});
