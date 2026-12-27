/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for `defaultSpawnChannelFactory`'s security-critical env
 * scrubbing (wenshao #4319 Critical fold-in). The wider 174-test
 * `httpAcpBridge.test.ts` suite uses mock channels and never spawns a
 * real child, so none of those tests exercise `defaultSpawnChannelFactory`
 * or `scrubChildEnv` directly. These tests close that gap.
 *
 * Why this matters: now that `defaultSpawnChannelFactory` is a public
 * export of `@qwen-code/acp-bridge`, channels (`packages/channels/base/
 * AcpBridge.ts`) and the VSCode IDE companion will consume it directly
 * and cannot rely on cli-package integration tests for env-scrubbing
 * guarantees. The scrubbing logic protects against:
 *
 *   - `QWEN_SERVER_TOKEN` (the daemon's own bearer token) leaking into
 *     the spawned agent's environment, where prompt-injection could
 *     turn the agent into an authenticated client of its own daemon.
 *   - `QWEN_CODE_SIMPLE` leaking from the daemon/IDE process into
 *     per-session ACP children, where it would silently suppress skills.
 *   - An `overrides` map smuggling a scrubbed key BACK into the child
 *     env (defense-in-depth — operators / embedders can pass overrides,
 *     but the denylist still wins).
 *   - An `overrides` map with `undefined` value silently failing to
 *     delete a stale inherited var (PR 14 fix #4247 wenshao R5 —
 *     the `run-qwen-serve.ts:216` use case).
 *
 * Each branch listed below is now regression-guarded by an assertion.
 */

import { makeBridge } from '../internal/testUtils.js';
import type { ChannelFactoryStartupContext } from './channel.js';
import { AcpChildCapacityExceededError } from '../bridgeErrors.js';
import { EventEmitter, getEventListeners } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { ClientSideConnection } from '@agentclientprotocol/sdk';
import { ProcessRegistry } from './process-registry.js';
import { createChildHeapPolicy } from './child-heap-policy.js';
import { resolveDaemonMemoryBudget } from './daemon-memory-budget.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import {
  DAEMON_ACP_NDJSON_LIMITS,
  createSpawnChannelFactory,
  createStderrForwarder,
  getAcpMemoryArgs,
  scrubChildEnv,
} from './spawnChannel.js';
import { DAEMON_ACP_NDJSON_LIMITS as LEAF_DAEMON_ACP_NDJSON_LIMITS } from './ndJsonStream.js';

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
  child.kill.mockImplementation((signal?: NodeJS.Signals | number) => {
    const signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
    child.emit('exit', null, signalCode);
    return true;
  });
  return child as unknown as ChildProcess;
}

beforeEach(() => {
  mockExecFile.mockImplementation((...args: unknown[]) => {
    const callback = args[3] as (
      error: Error | null,
      stdout: string,
      stderr: string,
    ) => void;
    callback(
      Object.assign(new Error('mock process lookup failure'), {
        code: 'ENOENT',
      }),
      '',
      '',
    );
    return new EventEmitter();
  });
  mockSpawnSync.mockReturnValue({
    error: Object.assign(new Error('mock process lookup failure'), {
      code: 'ENOENT',
    }),
    status: null,
    stderr: '',
    stdout: '',
  });
  vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
    if (pid < 0) {
      throw Object.assign(new Error('missing fake process group'), {
        code: 'ESRCH',
      });
    }
    return true;
  }) as typeof process.kill);
});

afterEach(() => {
  vi.restoreAllMocks();
  mockExecFile.mockReset();
  mockSpawnSync.mockReset();
});

function expectedTreeFallbackSignal(): NodeJS.Signals {
  return process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM';
}

describe('createSpawnChannelFactory env policy', () => {
  const originalArgv1 = process.argv[1];
  let originalSimple: string | undefined;
  let originalServerToken: string | undefined;
  let originalGuardToken: string | undefined;
  let originalBrokerToken: string | undefined;
  let originalCliEntry: string | undefined;
  let originalRuntimeOnlyForTest: string | undefined;

  beforeEach(() => {
    mockSpawn.mockReset();
    originalSimple = process.env['QWEN_CODE_SIMPLE'];
    originalServerToken = process.env['QWEN_SERVER_TOKEN'];
    originalGuardToken = process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
    originalBrokerToken = process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'];
    originalCliEntry = process.env['QWEN_CLI_ENTRY'];
    originalRuntimeOnlyForTest = process.env['RUNTIME_ONLY_FOR_TEST'];
    process.argv[1] = '/tmp/qwen.js';
    process.env['QWEN_CODE_SIMPLE'] = '1';
    process.env['QWEN_SERVER_TOKEN'] = 'secret';
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'] = 'broker-secret';
  });

  afterEach(() => {
    process.argv[1] = originalArgv1;
    if (originalSimple === undefined) {
      delete process.env['QWEN_CODE_SIMPLE'];
    } else {
      process.env['QWEN_CODE_SIMPLE'] = originalSimple;
    }
    if (originalServerToken === undefined) {
      delete process.env['QWEN_SERVER_TOKEN'];
    } else {
      process.env['QWEN_SERVER_TOKEN'] = originalServerToken;
    }
    if (originalGuardToken === undefined) {
      delete process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
    } else {
      process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = originalGuardToken;
    }
    if (originalBrokerToken === undefined) {
      delete process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'];
    } else {
      process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'] = originalBrokerToken;
    }
    if (originalCliEntry === undefined) {
      delete process.env['QWEN_CLI_ENTRY'];
    } else {
      process.env['QWEN_CLI_ENTRY'] = originalCliEntry;
    }
    if (originalRuntimeOnlyForTest === undefined) {
      delete process.env['RUNTIME_ONLY_FOR_TEST'];
    } else {
      process.env['RUNTIME_ONLY_FOR_TEST'] = originalRuntimeOnlyForTest;
    }
  });

  it('scrubs daemon-only env vars from the spawned ACP child', async () => {
    mockSpawn.mockReturnValue(createFakeChildProcess());

    const factory = createSpawnChannelFactory();
    await factory('/tmp/project', {
      QWEN_CODE_SIMPLE: '1',
      QWEN_SERVER_TOKEN: 'override-secret',
      QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN: 'override-guard-secret',
      QWEN_MANAGED_RUNTIME_BROKER_TOKEN: 'override-broker-secret',
    });

    const spawnOptions = mockSpawn.mock.calls[0]?.[2] as
      | {
          detached?: boolean;
          env?: NodeJS.ProcessEnv;
          windowsHide?: boolean;
        }
      | undefined;
    expect(spawnOptions?.windowsHide).toBe(true);
    expect(spawnOptions?.detached).toBe(process.platform !== 'win32');
    expect(spawnOptions?.env).not.toHaveProperty('QWEN_CODE_SIMPLE');
    expect(spawnOptions?.env).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(spawnOptions?.env).not.toHaveProperty(
      'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
    );
    expect(spawnOptions?.env).not.toHaveProperty(
      'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
    );
    expect(spawnOptions?.env?.['QWEN_CODE_NO_RELAUNCH']).toBe('true');
  });

  it('merges non-scrubbed overrides into the spawned child env', async () => {
    // Pins the behavior the forwarding attestation claims: the factory's
    // second argument actually reaches the child. Dropping the overrides
    // argument from the `scrubChildEnv` call must turn this red. The key must
    // sit outside SCRUBBED_CHILD_ENV_KEYS — a scrubbed key would assert
    // absence rather than forwarding.
    mockSpawn.mockReturnValue(createFakeChildProcess());

    const factory = createSpawnChannelFactory();
    await factory('/tmp/project', {
      QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME: '1',
    });

    const spawnOptions = mockSpawn.mock.calls[0]?.[2] as
      | { env?: NodeJS.ProcessEnv }
      | undefined;
    expect(spawnOptions?.env?.['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME']).toBe(
      '1',
    );
  });

  it('marks the spawned ACP child as daemon-spawned for telemetry', async () => {
    mockSpawn.mockReturnValue(createFakeChildProcess());

    const factory = createSpawnChannelFactory();
    await factory('/tmp/project');

    const spawnOptions = mockSpawn.mock.calls[0]?.[2] as
      | { env?: NodeJS.ProcessEnv }
      | undefined;
    expect(spawnOptions?.env?.['QWEN_CODE_SERVE']).toBe('1');
  });

  it('attaches the spawned ACP child as an owned process tree', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const registry = new ProcessRegistry();
    const reserve = registry.reserve.bind(registry);
    let attachmentOptions:
      | Parameters<ReturnType<ProcessRegistry['reserve']>['attach']>[1]
      | undefined;
    vi.spyOn(registry, 'reserve').mockImplementation(() => {
      const reservation = reserve();
      const attach = reservation.attach.bind(reservation);
      vi.spyOn(reservation, 'attach').mockImplementation(
        (attachedChild, options) => {
          attachmentOptions = options;
          return attach(attachedChild, options);
        },
      );
      return reservation;
    });

    await createSpawnChannelFactory({ processRegistry: registry })(
      '/tmp/project',
    );

    expect(attachmentOptions).toEqual({ ownsProcessTree: true });
  });

  it('passes optional child args after --acp', async () => {
    mockSpawn.mockReturnValue(createFakeChildProcess());

    const factory = createSpawnChannelFactory({
      extraArgs: ['--experimental-lsp'],
    });
    await factory('/tmp/project');

    const args = mockSpawn.mock.calls[0]?.[1] as string[] | undefined;
    expect(args?.slice(-2)).toEqual(['--acp', '--experimental-lsp']);
  });

  it('builds child env and cli entry from sourceEnv when provided', async () => {
    mockSpawn.mockReturnValue(createFakeChildProcess());
    process.env['QWEN_CLI_ENTRY'] = '/process/qwen.js';
    process.env['RUNTIME_ONLY_FOR_TEST'] = 'from-process';

    const factory = createSpawnChannelFactory({
      sourceEnv: {
        QWEN_CLI_ENTRY: '/runtime/qwen.js',
        RUNTIME_ONLY_FOR_TEST: 'from-runtime',
        QWEN_SERVER_TOKEN: 'runtime-secret',
        QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN: 'runtime-guard-secret',
      },
    });
    await factory('/tmp/project');

    const args = mockSpawn.mock.calls[0]?.[1] as string[] | undefined;
    const spawnOptions = mockSpawn.mock.calls[0]?.[2] as
      | { env?: NodeJS.ProcessEnv }
      | undefined;
    expect(args).toContain('/runtime/qwen.js');
    expect(args).not.toContain('/process/qwen.js');
    expect(spawnOptions?.env?.['RUNTIME_ONLY_FOR_TEST']).toBe('from-runtime');
    expect(spawnOptions?.env).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(spawnOptions?.env).not.toHaveProperty(
      'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
    );
  });

  it('threads NDJSON pipe hooks through daemon-side spawned channels', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const onMessageSent = vi.fn();
    const onMessageReceived = vi.fn();
    const factory = createSpawnChannelFactory({
      pipeHooks: { onMessageSent, onMessageReceived },
    });
    const channel = await factory('/tmp/project');
    // The published pid is the link that switches the liveness busy grace
    // on; losing it silently reverts the feature to pre-grace accounting.
    expect(channel.pid).toBe(12345);
    const writer = channel.stream.writable.getWriter();
    const reader = channel.stream.readable.getReader();

    await writer.write({ jsonrpc: '2.0', method: 'daemon-to-child' });
    (child.stdout as PassThrough).write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'child-to-daemon' })}\n`,
    );
    await expect(reader.read()).resolves.toMatchObject({
      value: { jsonrpc: '2.0', method: 'child-to-daemon' },
      done: false,
    });

    expect(onMessageSent).toHaveBeenCalledWith(
      Buffer.byteLength(
        JSON.stringify({ jsonrpc: '2.0', method: 'daemon-to-child' }),
      ),
    );
    expect(onMessageReceived).toHaveBeenCalledWith(
      Buffer.byteLength(
        JSON.stringify({ jsonrpc: '2.0', method: 'child-to-daemon' }),
      ),
    );

    reader.releaseLock();
    writer.releaseLock();
  });

  it('terminates the tracked child when a bounded pipe fails', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const factory = createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 16,
        maxQueuedMessages: 2,
        maxQueuedBytes: 32,
      },
    });
    const channel = await factory('/tmp/project');
    const reader = channel.stream.readable.getReader();

    (child.stdout as PassThrough).write('x'.repeat(17));

    await expect(reader.closed).resolves.toBeUndefined();
    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_frame_too_large',
    });
    await vi.waitFor(() =>
      expect(child.kill).toHaveBeenCalledWith(expectedTreeFallbackSignal()),
    );
    reader.releaseLock();
  });

  it('rejects invalid known-method params before ACP SDK validation', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const channel = await createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 4096,
        maxQueuedMessages: 4,
        maxQueuedBytes: 16_384,
      },
    })('/tmp/project');
    const connection = new ClientSideConnection(
      () => ({}) as never,
      channel.stream,
    );

    (child.stdout as PassThrough).write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'terminal/create',
        params: { command: 'true', sessionId: 'session', args: [1] },
      })}\n`,
    );

    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_invalid_message',
    });
    await expect(connection.closed).resolves.toBeUndefined();
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr.mock.calls[0]?.[0]).toBe('Failed to parse JSON message:');
    expect(JSON.stringify(stderr.mock.calls)).not.toContain(
      'Error handling request',
    );
    stderr.mockRestore();
  });

  it('terminates a bounded child that closes stdout without exiting', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 4096,
        maxQueuedMessages: 4,
        maxQueuedBytes: 16_384,
      },
    })('/tmp/project');
    const connection = new ClientSideConnection(
      () => ({}) as never,
      channel.stream,
    );

    (child.stdout as PassThrough).end();

    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_unexpected_eof',
    });
    await expect(connection.closed).resolves.toBeUndefined();
    await vi.waitFor(() =>
      expect(child.kill).toHaveBeenCalledWith(expectedTreeFallbackSignal()),
    );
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
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((
      _pid: number,
      signal?: string | number,
    ) => {
      if (signal === 'SIGTERM') finishChild();
      else if (signal === 0 && !alive)
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      return true;
    }) as typeof process.kill);
    const onTransportError = vi.fn();
    const processRegistry = new ProcessRegistry();
    try {
      const channel = await createSpawnChannelFactory({
        processRegistry,
        pipeHooks: { onTransportError },
        pipeLimits: {
          maxFrameBytes: 4096,
          maxQueuedMessages: 4,
          maxQueuedBytes: 16_384,
        },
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
    } finally {
      killSpy.mockRestore();
    }
  });

  it('terminates the tracked child when outbound serialization fails', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const factory = createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 1024,
        maxQueuedMessages: 2,
        maxQueuedBytes: 2048,
      },
    });
    const channel = await factory('/tmp/project');
    const writer = channel.stream.writable.getWriter();
    const cyclic: Record<string, unknown> = {
      jsonrpc: '2.0',
      method: 'cycle',
    };
    cyclic['self'] = cyclic;

    await expect(writer.write(cyclic as never)).rejects.toBeInstanceOf(
      TypeError,
    );
    await vi.waitFor(() =>
      expect(child.kill).toHaveBeenCalledWith(expectedTreeFallbackSignal()),
    );
    writer.releaseLock();
  });

  it('holds prepared response bytes until the response is written', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const factory = createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 4096,
        maxQueuedMessages: 2,
        maxQueuedBytes: 5000,
      },
    });
    const channel = await factory('/tmp/project');
    const writer = channel.stream.writable.getWriter();
    const first = { text: 'x'.repeat(1000) };
    const second = { text: 'y'.repeat(1000) };
    const third = { text: 'z'.repeat(1000) };

    const releaseOutbound = channel.transportGuard?.reserveOutboundOperation([
      'method',
      { optional: undefined },
    ]);
    releaseOutbound?.();
    expect(() =>
      channel.transportGuard?.reservePreparedResponse(first),
    ).not.toThrow();
    await writer.write({ jsonrpc: '2.0', id: 1, result: first });
    expect(() =>
      channel.transportGuard?.reservePreparedResponse(second),
    ).not.toThrow();
    expect(() =>
      channel.transportGuard?.reservePreparedResponse(third),
    ).toThrow('NDJSON prepared_response queue limit exceeded');

    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_queue_limit_exceeded',
      budget: 'prepared_response',
    });
    await vi.waitFor(() =>
      expect(child.kill).toHaveBeenCalledWith(expectedTreeFallbackSignal()),
    );
    writer.releaseLock();
  });

  it('attributes outbound operation budget failures', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 4096,
        maxQueuedMessages: 1,
        maxQueuedBytes: 4096,
      },
    })('/tmp/project');

    const release = channel.transportGuard?.reserveOutboundOperation([
      'first',
      {},
    ]);
    expect(() =>
      channel.transportGuard?.reserveOutboundOperation(['second', {}]),
    ).toThrow('NDJSON outbound_operation queue limit exceeded');
    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_queue_limit_exceeded',
      budget: 'outbound_operation',
      maxQueuedMessages: 1,
    });
    release?.();
  });

  it('stops estimating a large response once its byte budget is exceeded', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 64_000,
        maxQueuedMessages: 2,
        maxQueuedBytes: 5_000,
      },
    })('/tmp/project');
    let elementReads = 0;
    const response = new Proxy(
      Array.from({ length: 10_000 }, () => 0),
      {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/u.test(property)) {
            elementReads++;
          }
          return Reflect.get(target, property, receiver);
        },
        getOwnPropertyDescriptor(target, property) {
          if (typeof property === 'string' && /^\d+$/u.test(property)) {
            elementReads++;
          }
          return Reflect.getOwnPropertyDescriptor(target, property);
        },
      },
    );

    expect(() =>
      channel.transportGuard?.reservePreparedResponse(response),
    ).toThrow('NDJSON prepared_response queue limit exceeded');
    expect(elementReads).toBeLessThan(1_000);
    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_queue_limit_exceeded',
    });
  });

  it('charges JSON string escaping before admitting prepared responses', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 64_000,
        maxQueuedMessages: 2,
        maxQueuedBytes: 6_000,
      },
    })('/tmp/project');
    const response = {
      content: '\u0001'.repeat(700),
    };

    expect(() =>
      channel.transportGuard?.reservePreparedResponse(response),
    ).toThrow('NDJSON prepared_response queue limit exceeded');
    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_queue_limit_exceeded',
    });
  });

  it('re-exports the daemon limits that Managed Runtime workers read from the leaf module', () => {
    // Workers import the limits from ndJsonStream so they do not load this
    // module; both names must stay one object.
    expect(DAEMON_ACP_NDJSON_LIMITS).toBe(LEAF_DAEMON_ACP_NDJSON_LIMITS);
    expect(Object.isFrozen(LEAF_DAEMON_ACP_NDJSON_LIMITS)).toBe(true);
  });

  it('keeps the default factory unbounded and validates opt-in limits early', () => {
    expect(DAEMON_ACP_NDJSON_LIMITS).toEqual({
      maxFrameBytes: 64 * 1024 * 1024,
      maxQueuedMessages: 256,
      maxQueuedBytes: 64 * 1024 * 1024,
    });
    expect(() => createSpawnChannelFactory()).not.toThrow();
    expect(() =>
      createSpawnChannelFactory({
        pipeLimits: {
          maxFrameBytes: 0,
          maxQueuedMessages: 1,
          maxQueuedBytes: 1,
        },
      }),
    ).toThrow('maxFrameBytes must be a positive safe integer');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('settles exited on an async spawn error only when no process exists', async () => {
    const child = createFakeChildProcess();
    Object.defineProperty(child, 'pid', { value: undefined });
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory()('/tmp/project');

    child.emit('error', new Error('ENOENT'));

    await expect(channel.exited).resolves.toBeUndefined();
  });

  it('does not treat a post-spawn error as process exit', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory()('/tmp/project');
    let settled = false;
    void channel.exited.then(() => {
      settled = true;
    });

    child.emit('spawn');
    child.emit('error', new Error('transport error'));
    await Promise.resolve();
    expect(settled).toBe(false);

    child.emit('exit', 1, null);
    await expect(channel.exited).resolves.toEqual({
      exitCode: 1,
      signalCode: null,
    });
  });

  it('force-kills the child when the startup signal aborts after spawn', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const controller = new AbortController();

    const channel = await createSpawnChannelFactory()(
      '/tmp/project',
      undefined,
      controller.signal,
    );

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    controller.abort();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    await expect(channel.exited).resolves.toEqual({
      exitCode: null,
      signalCode: 'SIGKILL',
    });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('rejects without spawning when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('startup cancelled'));

    await expect(
      createSpawnChannelFactory()('/tmp/project', undefined, controller.signal),
    ).rejects.toThrow('startup cancelled');
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

describe('createSpawnChannelFactory child-heap observation', () => {
  const originalArgv1 = process.argv[1];
  const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 8_192 });

  beforeEach(() => {
    mockSpawn.mockReset();
    mockSpawn.mockReturnValue(createFakeChildProcess());
    process.argv[1] = '/tmp/qwen.js';
    process.env['QWEN_CLI_ENTRY'] = '/tmp/qwen.js';
  });
  afterEach(() => {
    process.argv[1] = originalArgv1;
    delete process.env['QWEN_CLI_ENTRY'];
  });

  it('applies the fixed partition below inherited heap limits without changing the source environment', async () => {
    const originalExecArgv = process.execArgv;
    const sourceEnv = {
      QWEN_CLI_ENTRY: '/tmp/qwen.js',
      NODE_OPTIONS: '--max-old-space-size=4096 --trace-warnings',
    };
    try {
      process.execArgv = ['--max_old_space_size', '8192', '--inspect=9229'];
      const registry = new ProcessRegistry();
      const policy = createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 7265 }),
        mode: 'enforce',
      });
      const factory = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: policy,
        sourceEnv,
      });
      await factory('/tmp/a');
      await factory('/tmp/b', {
        NODE_OPTIONS: '--max_old_space_size=2048 --trace-warnings',
      });
      for (const call of mockSpawn.mock.calls) {
        expect(call[1]).toEqual([
          '--max-old-space-size=544',
          '--expose-gc',
          '/tmp/qwen.js',
          '--acp',
        ]);
        expect(call[2].env.NODE_OPTIONS).toBe('"--trace-warnings"');
      }
      expect(sourceEnv.NODE_OPTIONS).toBe(
        '--max-old-space-size=4096 --trace-warnings',
      );
      expect(registry.committedProcessCount).toBe(2);
    } finally {
      process.execArgv = originalExecArgv;
    }
  });

  it('rejects percentage conflicts at construction and after child environment overrides without leaking capacity', async () => {
    const registry = new ProcessRegistry();
    const policy = createChildHeapPolicy({
      budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
      mode: 'enforce',
    });
    const sourceEnv = {
      QWEN_CLI_ENTRY: '/tmp/qwen.js',
      NODE_OPTIONS: '--max_old_space_size_percentage=50',
    };
    expect(() =>
      createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: policy,
        sourceEnv,
      }),
    ).toThrow('percentage');
    const occupied = registry.reserve();
    const reclaim = vi.fn();
    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: policy,
      reclaimIdleChild: reclaim,
    });
    await expect(
      factory('/tmp/a', { NODE_OPTIONS: sourceEnv.NODE_OPTIONS }),
    ).rejects.toThrow('percentage');
    expect(registry.committedProcessCount).toBe(1);
    expect(reclaim).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
    occupied.cancel();
    await expect(factory('/tmp/a')).resolves.toBeDefined();
  });

  it('rejects an unmodeled enforcing policy before spawning', () => {
    const snapshot = createChildHeapPolicy({
      budget,
      mode: 'observe',
    }).snapshot();
    expect(() =>
      createSpawnChannelFactory({
        processRegistry: new ProcessRegistry(),
        childHeapPolicy: {
          decide: () => ({ refuse: false }),
          snapshot: () => ({
            ...snapshot,
            mode: 'enforce',
            perChildCeilingMb: null,
            maxConcurrentChildren: 0,
          }),
        },
      }),
    ).toThrow('positive heap ceiling');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it.each(['sync', 'async'] as const)(
    'releases an enforcing reservation after a %s spawn failure',
    async (failure) => {
      const registry = new ProcessRegistry();
      const child = createFakeChildProcess();
      if (failure === 'sync')
        mockSpawn.mockImplementationOnce(() => {
          throw new Error('spawn failed');
        });
      else {
        Object.defineProperty(child, 'pid', { value: undefined });
        mockSpawn.mockReturnValueOnce(child);
      }
      const factory = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: createChildHeapPolicy({ budget, mode: 'enforce' }),
      });
      const pending = factory('/tmp/a');
      if (failure === 'sync')
        await expect(pending).rejects.toThrow('spawn failed');
      else {
        await pending;
        expect(registry.committedProcessCount).toBe(1);
        child.emit('error', new Error('spawn failed'));
      }
      expect(registry.committedProcessCount).toBe(0);
    },
  );

  describe.each(['admit', 'enforce'] as const)('admission mode %s', (mode) => {
    it('shares the final slot across factories and releases rejected reservations', async () => {
      const registry = new ProcessRegistry();
      const policy = createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
        mode,
      });
      const first = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: policy,
      });
      const second = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: policy,
      });
      const results = await Promise.allSettled([
        first('/tmp/a'),
        second('/tmp/b'),
      ]);
      expect(results[0].status).toBe('fulfilled');
      expect(results[1]).toMatchObject({
        status: 'rejected',
        reason: {
          code: 'acp_child_capacity_exhausted',
          maxConcurrentChildren: 1,
          committedAcpChildren: 1,
        },
      });
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(registry.committedProcessCount).toBe(1);
      expect(policy.snapshot().refusals).toBe(1);
      await expect(second('/tmp/b')).rejects.toBeInstanceOf(
        AcpChildCapacityExceededError,
      );
      expect(registry.committedProcessCount).toBe(1);
      const child = mockSpawn.mock.results[0].value as ChildProcess;
      child.emit('exit', 0, null);
      expect(registry.committedProcessCount).toBe(0);
      await expect(second('/tmp/b')).resolves.toBeDefined();
      expect(mockSpawn).toHaveBeenCalledTimes(2);
    });

    it('cancels the rejected reservation before reclamation and retries only after release', async () => {
      const registry = new ProcessRegistry();
      const policy = createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
        mode,
      });
      const occupied = registry.reserve();
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reclaim = vi.fn(async () => {
        expect(registry.committedProcessCount).toBe(1);
        await waiting;
        occupied.cancel();
      });
      const factory = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: policy,
        reclaimIdleChild: reclaim,
      });
      const controller = new AbortController();
      const startup: ChannelFactoryStartupContext = {};
      const pending = factory(
        '/tmp/new',
        undefined,
        controller.signal,
        startup,
      );
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(registry.committedProcessCount).toBe(1);
      release();
      await pending;
      expect(reclaim).toHaveBeenCalledTimes(1);
      expect(reclaim).toHaveBeenCalledWith(controller.signal);
      expect(startup.getTimeoutError).toBeUndefined();
      expect(policy.snapshot().refusals).toBe(1);
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(registry.committedProcessCount).toBe(1);
    });

    it.each(['occupied', 'failed', 'competing', 'aborted'] as const)(
      'does not cascade reclamation or spawn after %s reclamation',
      async (outcome) => {
        const registry = new ProcessRegistry();
        const policy = createChildHeapPolicy({
          budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
          mode,
        });
        const occupied = registry.reserve();
        const controller = new AbortController();
        const reclaim = vi.fn(async () => {
          expect(registry.committedProcessCount).toBe(1);
          if (outcome === 'failed') throw new Error('teardown failed');
          if (outcome === 'competing') {
            occupied.cancel();
            registry.reserve();
          }
          if (outcome === 'aborted') {
            occupied.cancel();
            controller.abort(new Error('cancelled during reclaim'));
          }
        });
        const factory = createSpawnChannelFactory({
          processRegistry: registry,
          childHeapPolicy: policy,
          reclaimIdleChild: reclaim,
        });
        const pending = factory('/tmp/new', undefined, controller.signal);
        if (outcome === 'aborted') {
          await expect(pending).rejects.toThrow('cancelled during reclaim');
        } else {
          await expect(pending).rejects.toBeInstanceOf(
            AcpChildCapacityExceededError,
          );
          await expect(pending).rejects.toMatchObject({
            code: 'acp_child_capacity_exhausted',
            maxConcurrentChildren: 1,
            committedAcpChildren: 1,
          });
        }
        expect(reclaim).toHaveBeenCalledTimes(1);
        expect(reclaim).toHaveBeenCalledWith(controller.signal);
        expect(mockSpawn).not.toHaveBeenCalled();
        expect(registry.committedProcessCount).toBe(
          outcome === 'aborted' ? 0 : 1,
        );
      },
    );

    it('admits after the registry releases even if teardown reports an unclean exit', async () => {
      const registry = new ProcessRegistry();
      const occupied = registry.reserve();
      const diagnostic = vi.fn();
      const factory = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: createChildHeapPolicy({
          budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
          mode,
        }),
        reclaimIdleChild: async () => {
          occupied.cancel();
          throw new Error('unclean exit after release');
        },
        onDiagnosticLine: diagnostic,
      });
      await expect(factory('/tmp/new')).resolves.toBeDefined();
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(registry.committedProcessCount).toBe(1);
      expect(diagnostic).toHaveBeenCalledWith(
        expect.stringContaining('unclean exit after release'),
        'warn',
      );
    });

    it.each([20, 80])(
      'preserves capacity errors at the bridge startup deadline (%s ms)',
      async (initializeTimeoutMs) => {
        const registry = new ProcessRegistry();
        const occupied = registry.reserve();
        let finish!: () => void;
        const waiting = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const factory = createSpawnChannelFactory({
          processRegistry: registry,
          childHeapPolicy: createChildHeapPolicy({
            budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
            mode,
          }),
          reclaimIdleChild: async () => {
            await waiting;
            occupied.cancel();
          },
        });
        let startupSignal: AbortSignal | undefined;
        let pendingFactory: ReturnType<typeof factory> | undefined;
        const bridge = makeBridge({
          initializeTimeoutMs,
          channelFactory: (...args) => {
            startupSignal = args[2];
            pendingFactory = factory(...args);
            return pendingFactory;
          },
        });
        try {
          await expect(bridge.preheat()).rejects.toMatchObject({
            code: 'acp_child_capacity_exhausted',
            maxConcurrentChildren: 1,
            committedAcpChildren: 1,
          });
          expect(startupSignal?.aborted).toBe(true);
          expect(startupSignal?.reason).toBeInstanceOf(
            AcpChildCapacityExceededError,
          );
          finish();
          await expect(pendingFactory).rejects.toBe(startupSignal?.reason);
          expect(mockSpawn).not.toHaveBeenCalled();
          expect(registry.committedProcessCount).toBe(0);
        } finally {
          finish();
          await bridge.shutdown();
        }
      },
    );
  });

  it('keeps the admitted child arguments identical to legacy spawning', async () => {
    const policy = createChildHeapPolicy({ budget, mode: 'admit' });
    await createSpawnChannelFactory({
      processRegistry: new ProcessRegistry(),
      childHeapPolicy: policy,
    })('/tmp/a');
    const admittedArgs = mockSpawn.mock.calls[0][1];
    await createSpawnChannelFactory()('/tmp/a');
    expect(mockSpawn.mock.calls[1][1]).toEqual(admittedArgs);
  });

  it('never reclaims in observe mode', async () => {
    const registry = new ProcessRegistry();
    registry.reserve();
    const reclaim = vi.fn();
    await createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
        mode: 'observe',
      }),
      reclaimIdleChild: reclaim,
    })('/tmp/new');
    expect(reclaim).not.toHaveBeenCalled();
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it.each(['admit', 'enforce'] as const)(
    'requires explicit shared registry wiring for %s',
    (mode) => {
      const policy = createChildHeapPolicy({ budget, mode });
      expect(() =>
        createSpawnChannelFactory({ childHeapPolicy: policy }),
      ).toThrow('shared process registry');
      expect(mockSpawn).not.toHaveBeenCalled();
    },
  );

  it('leaves argv byte-identical while counting what it would have refused', async () => {
    const policy = createChildHeapPolicy({ budget, mode: 'observe' });
    const registry = new ProcessRegistry();
    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: policy,
    });
    // Non-null because the mode is `observe`; `off` publishes no limit.
    const limit = policy.snapshot().maxConcurrentChildren!;

    for (let i = 0; i < limit + 2; i++) await factory(`/tmp/w${i}`);
    const observed = mockSpawn.mock.calls.at(-1)?.[1] as string[];

    mockSpawn.mockClear();
    await createSpawnChannelFactory({ processRegistry: new ProcessRegistry() })(
      '/tmp/w0',
    );
    const bare = mockSpawn.mock.calls[0]?.[1] as string[];

    // Nothing applied: passing a derived --max-old-space-size would change the
    // child's GC and OOM behaviour, which an observing mode may not do.
    expect(observed).toEqual(bare);
    // Every spawn still went through — and the two past the modeled limit are
    // counted, which is the whole product of this mode.
    expect(registry.committedProcessCount).toBe(limit + 2);
    expect(policy.snapshot().refusals).toBe(2);
  });

  it('releases the reservation when a supplied policy throws', async () => {
    // `childHeapPolicy` is a public factory option, so `decide()` is caller
    // code and may throw. The reservation is taken before it runs; if the
    // throw escapes without cancelling, the token is held for the process
    // lifetime and every later spawn sees an inflated committed count.
    const registry = new ProcessRegistry();
    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: {
        decide: () => {
          throw new Error('policy exploded');
        },
        snapshot: () =>
          createChildHeapPolicy({ budget, mode: 'observe' }).snapshot(),
      },
    });

    await expect(factory('/tmp/w0')).rejects.toThrow('policy exploded');

    // Nothing was spawned, so nothing may remain committed. A leak shows up
    // here as 1 — the reservation that outlived its own spawn.
    expect(registry.committedProcessCount).toBe(0);
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

describe('createStderrForwarder', () => {
  it('calls onDiagnosticLine for each complete line', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[test] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('hello\nworld\n');
    expect(captured).toEqual([
      { line: '[test] hello', level: 'warn' },
      { line: '[test] world', level: 'warn' },
    ]);
    // Also writes to process.stderr
    expect(stderrSpy).toHaveBeenCalledWith('[test] hello\n');
    expect(stderrSpy).toHaveBeenCalledWith('[test] world\n');
    stderrSpy.mockRestore();
  });

  it('buffers partial lines until newline arrives', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[p] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('partial');
    expect(captured).toHaveLength(0); // no newline yet
    forwarder.onData(' more\n');
    expect(captured).toEqual([{ line: '[p] partial more', level: 'warn' }]);
    stderrSpy.mockRestore();
  });

  it('flushes buffered content on end', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[p] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('partial');
    expect(captured).toHaveLength(0);
    forwarder.onEnd();
    expect(captured).toEqual([{ line: '[p] partial', level: 'warn' }]);
    stderrSpy.mockRestore();
  });

  it('does not call onDiagnosticLine for empty lines', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[p] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('\n\n');
    expect(captured).toHaveLength(0);
    stderrSpy.mockRestore();
  });

  it('force-flushes with [truncated] when buffer exceeds 64 KiB cap', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[x] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    // Write 65 KiB without a newline — exceeds the 64 KiB cap
    const bigChunk = 'A'.repeat(65 * 1024);
    forwarder.onData(bigChunk);
    // Should have force-flushed the first 64 KiB with [truncated]
    expect(captured.length).toBeGreaterThanOrEqual(1);
    expect(captured[0]!.line).toContain('[truncated]');
    expect(captured[0]!.level).toBe('warn');
    // The flushed line should have the prefix
    expect(captured[0]!.line).toMatch(/^\[x\] /);
    stderrSpy.mockRestore();
  });

  it('redacts credentials from forwarded lines', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[p] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('Authorization: Bearer eyJsecret123\n');
    expect(captured).toHaveLength(1);
    expect(captured[0]!.line).not.toContain('eyJsecret123');
    expect(captured[0]!.line).toContain('<redacted>');
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('<redacted>'),
    );
    expect(stderrSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('eyJsecret123'),
    );
    stderrSpy.mockRestore();
  });

  it('redacts credentials in force-truncated lines', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[x] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    const bigChunk = 'Bearer secrettoken123 ' + 'A'.repeat(65 * 1024);
    forwarder.onData(bigChunk);
    expect(captured.length).toBeGreaterThanOrEqual(1);
    expect(captured[0]!.line).toContain('<redacted>');
    expect(captured[0]!.line).not.toContain('secrettoken123');
    stderrSpy.mockRestore();
  });

  it('redacts credentials flushed via onEnd (partial line)', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[p] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('Bearer secrettoken123');
    expect(captured).toHaveLength(0);
    forwarder.onEnd();
    expect(captured).toHaveLength(1);
    expect(captured[0]!.line).not.toContain('secrettoken123');
    expect(captured[0]!.line).toContain('<redacted>');
    stderrSpy.mockRestore();
  });

  it('works without onDiagnosticLine (still writes to stderr)', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[no-cb] ',
    });
    forwarder.onData('line1\n');
    expect(stderrSpy).toHaveBeenCalledWith('[no-cb] line1\n');
    stderrSpy.mockRestore();
  });
});

// Decoupled canary: we deliberately hand-roll the test set instead of
// importing `SCRUBBED_CHILD_ENV_KEYS` from `spawnChannel.ts` so the
// helper's behavior (clone + scrub + override + denylist-wins ordering)
// is tested as a pure function with parameterized input, independent
// of any current production denylist. The multi-key test below
// forward-guards expansion when a future sandboxed-agent mode grows
// the production set per the WARNING on `SCRUBBED_CHILD_ENV_KEYS`.
const SCRUBBED = new Set<string>([
  'QWEN_SERVER_TOKEN',
  'QWEN_CODE_SIMPLE',
  'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
]);

describe('scrubChildEnv (defaultSpawnChannelFactory env policy)', () => {
  it('shallow-clones source — never aliases into the live process.env', () => {
    const source = { FOO: 'bar' };
    const result = scrubChildEnv(source, SCRUBBED);
    result['MUTATED'] = 'yes';
    expect(source).not.toHaveProperty('MUTATED');
  });

  it('strips QWEN_SERVER_TOKEN from the child env', () => {
    const source = { QWEN_SERVER_TOKEN: 'super-secret', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED);
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(result['PATH']).toBe('/usr/bin');
  });

  it('strips QWEN_CODE_SIMPLE from the child env', () => {
    const source = { QWEN_CODE_SIMPLE: '1', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED);
    expect(result).not.toHaveProperty('QWEN_CODE_SIMPLE');
    expect(result['PATH']).toBe('/usr/bin');
  });

  it('passes through non-scrubbed env vars unchanged', () => {
    const source = {
      OPENAI_API_KEY: 'sk-test',
      DASHSCOPE_API_KEY: 'ds-test',
      HOME: '/home/user',
    };
    const result = scrubChildEnv(source, SCRUBBED);
    expect(result).toEqual(source);
  });

  it('overrides with a string value ADD the key', () => {
    const source = { PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, { NEW_KEY: 'new-value' });
    expect(result['NEW_KEY']).toBe('new-value');
  });

  it('overrides with a string value REPLACE an existing key', () => {
    const source = { PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, { PATH: '/override/bin' });
    expect(result['PATH']).toBe('/override/bin');
  });

  it('overrides with undefined value DELETE the key from the child env (PR 14 fix #4247 wenshao R5)', () => {
    const source = { STALE_VAR: 'leftover', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, { STALE_VAR: undefined });
    expect(result).not.toHaveProperty('STALE_VAR');
    expect(result['PATH']).toBe('/usr/bin');
  });

  it('overrides CANNOT re-introduce a scrubbed key (defense in depth)', () => {
    const source = { PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, {
      QWEN_SERVER_TOKEN: 'sneaky-attempt-via-override',
    });
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
  });

  it('overrides CANNOT re-introduce QWEN_CODE_SIMPLE', () => {
    const source = { PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, {
      QWEN_CODE_SIMPLE: '1',
    });
    expect(result).not.toHaveProperty('QWEN_CODE_SIMPLE');
  });

  it('overrides CANNOT undo the scrub by setting undefined for a scrubbed key', () => {
    // Edge case: `undefined` value would normally delete; but for a
    // scrubbed key, the `continue` in the loop short-circuits BEFORE
    // the undefined-vs-string check. The key stays deleted (by the
    // earlier scrub pass) regardless of what overrides says.
    const source = { QWEN_SERVER_TOKEN: 'secret', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, {
      QWEN_SERVER_TOKEN: undefined,
    });
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
  });

  it('overrides are applied AFTER scrub — the denylist always wins', () => {
    // Verifies the documented ordering invariant: even if the scrub
    // and override touch the same key in conflicting ways, scrub wins.
    const source = { QWEN_SERVER_TOKEN: 'from-process-env' };
    const result = scrubChildEnv(source, SCRUBBED, {
      QWEN_SERVER_TOKEN: 'from-override',
    });
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
  });

  it('empty overrides leaves scrub-only behavior intact', () => {
    const source = { QWEN_SERVER_TOKEN: 'secret', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, {});
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(result['PATH']).toBe('/usr/bin');
  });

  it('no overrides arg works the same as empty overrides', () => {
    const source = { QWEN_SERVER_TOKEN: 'secret', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED);
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(result['PATH']).toBe('/usr/bin');
  });

  it('multi-key scrub set strips every listed key', () => {
    // Forward-compat: if a future sandboxed-agent mode expands the
    // denylist (as the WARNING comment on SCRUBBED_CHILD_ENV_KEYS
    // anticipates), this verifies the loop handles multiple keys.
    const sandboxScrub = new Set<string>([
      'QWEN_SERVER_TOKEN',
      'QWEN_CODE_SIMPLE',
      'AWS_SECRET_ACCESS_KEY',
      'OPENAI_API_KEY',
    ]);
    const source = {
      QWEN_SERVER_TOKEN: 't1',
      QWEN_CODE_SIMPLE: 't2',
      AWS_SECRET_ACCESS_KEY: 't3',
      OPENAI_API_KEY: 't4',
      PATH: '/usr/bin',
    };
    const result = scrubChildEnv(source, sandboxScrub);
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(result).not.toHaveProperty('QWEN_CODE_SIMPLE');
    expect(result).not.toHaveProperty('AWS_SECRET_ACCESS_KEY');
    expect(result).not.toHaveProperty('OPENAI_API_KEY');
    expect(result['PATH']).toBe('/usr/bin');
  });
});

describe('getAcpMemoryArgs', () => {
  it('always includes --expose-gc and optionally --max-old-space-size', () => {
    const args = getAcpMemoryArgs();
    expect(args).toContain('--expose-gc');
    const heapArg = args.find((a) => a.startsWith('--max-old-space-size='));
    if (heapArg) {
      const sizeMB = Number(heapArg.split('=')[1]);
      expect(sizeMB).toBeGreaterThan(0);
      expect(sizeMB).toBeLessThanOrEqual(16_384);
    }
  });

  it('respects the 16GB cap', () => {
    const args = getAcpMemoryArgs();
    const heapArg = args.find((a) => a.startsWith('--max-old-space-size='));
    if (heapArg) {
      const sizeMB = Number(heapArg.split('=')[1]);
      expect(sizeMB).toBeLessThanOrEqual(16_384);
    }
  });
});
