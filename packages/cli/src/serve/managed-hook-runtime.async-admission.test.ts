/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HookEventName,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedHookExecute } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { sessionIdContext } from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import type {
  ManagedExtensionProcessOwners,
  ManagedExtensionProcessReceipt,
} from './managed-extension-process.js';
import {
  ManagedHookRuntime,
  type ManagedHookDefinition,
} from './managed-hook-runtime.js';

const hookDebug = vi.hoisted(() => vi.fn());
vi.mock(
  '@qwen-code/qwen-code-core/utils/debugLogger.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/debugLogger.js')
      >();
    return {
      ...actual,
      createDebugLogger: (tag?: string) =>
        tag === 'MANAGED_HOOK'
          ? { ...actual.createDebugLogger(tag), debug: hookDebug }
          : actual.createDebugLogger(tag),
    };
  },
);

const key = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: 'session',
};
const pin = {
  catalogId: 'hooks',
  catalogRevision: 1,
  definitionDigest: 'a'.repeat(64),
};
let directory: string;
let runtimes: ManagedHookRuntime[];
let loggedSessionId: string | undefined;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'managed-hook-admission-'));
  runtimes = [];
  loggedSessionId = undefined;
  hookDebug.mockReset();
  hookDebug.mockImplementation(() => {
    loggedSessionId = sessionIdContext.getStore();
  });
  // Timeouts are faked and nothing advances them before a first answer, so
  // that answer comes from the owner start or from the execution's end, never
  // from the 250 ms bound.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(runtimes.map((r) => r.close()));
  await rm(directory, { recursive: true, force: true });
});

function definition(async: boolean): ManagedHookDefinition {
  return {
    hookId: 'one',
    eventName: HookEventName.UserPromptSubmit,
    sequential: false,
    onceKey: null,
    failClosed: false,
    async,
    config: { type: HookType.Command, command: 'flush', timeout: 5000 },
  };
}

function owners() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
  });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const fake = {
    mode: 'linux-cgroup' as const,
    child,
    started,
    start: vi.fn(async (input: { onSpawned?: () => void }) => {
      input.onSpawned?.();
      markStarted();
      return { ownerId: 'owner', child };
    }),
    stop: vi.fn(
      async (): Promise<ManagedExtensionProcessReceipt> => ({
        ownerId: 'owner',
        sessionId: key.sessionId,
        configRevision: pin.catalogRevision,
        mode: 'linux-cgroup',
        scope: 'process_tree',
        state: 'stopped',
      }),
    ),
    exit() {
      child.exitCode = 0;
      child.emit('exit', 0, null);
    },
  };
  return fake;
}

function runtime(
  hook: ManagedHookDefinition,
  processes: ReturnType<typeof owners>,
) {
  const result = new ManagedHookRuntime(
    { ...key, workspaceGeneration: '1' },
    async (id) => (id === 'runtime-session' ? directory : undefined),
    {
      version: 1,
      catalogs: [
        {
          ...pin,
          tenantId: key.tenantId,
          workspaceId: key.workspaceId,
          hooks: [hook],
        },
      ],
    },
    processes as unknown as ManagedExtensionProcessOwners,
  );
  runtimes.push(result);
  return result;
}

function request(): ManagedHookExecute {
  return {
    kind: 'hook-execute',
    pin,
    sessionKey: key,
    operationId: 'execution',
    hookId: 'one',
    input: {
      session_id: key.sessionId,
      cwd: '/not-the-workspace',
      transcript_path: '',
      hook_event_name: HookEventName.UserPromptSubmit,
      timestamp: new Date().toISOString(),
    },
    grant: {
      sessionKey: key,
      operationId: 'execution',
      domain: 'hook_execution',
      operationRevision: 1,
      ownerId: 'harness',
      workspaceGeneration: '1',
      resourceScope: {
        recordRef: {
          resourceId: 'record',
          kind: 'managed-hook_execution',
          schemaVersion: 1,
          byteLength: 1,
          digest: 'b'.repeat(64),
        },
        phases: ['execute'],
      },
      leaseDurationMs: 300_000,
      expiresAt: Date.now() + 300_000,
    },
  };
}

function status(instance: ManagedHookRuntime) {
  return instance.control('runtime-session', {
    kind: 'hook-status',
    sessionKey: key,
    operationId: 'lookup',
    targetOperationId: 'execution',
  });
}

describe('ManagedHookRuntime first answer', () => {
  it('answers an async command once its process owner has started', async () => {
    const processes = owners();
    const instance = runtime(definition(true), processes);

    expect(await instance.control('runtime-session', request())).toEqual({
      operationId: 'execution',
      state: 'running',
    });
    expect(processes.start).toHaveBeenCalledOnce();
    expect(instance.hasHolds('runtime-session')).toBe(true);

    processes.exit();
    await vi.waitFor(async () =>
      expect(await status(instance)).toMatchObject({
        state: 'settled',
        result: { success: true, outcome: 'success' },
      }),
    );
    expect(instance.hasHolds('runtime-session')).toBe(false);
  });

  it('answers an async command whose owner failed to start with that failure', async () => {
    const processes = owners();
    processes.start.mockRejectedValueOnce(
      new Error('Extension process membership is unproven.'),
    );
    const instance = runtime(definition(true), processes);

    expect(await instance.control('runtime-session', request())).toEqual({
      operationId: 'execution',
      state: 'outcome_unknown',
      error: { code: 'managed_hook_execution_failed' },
    });
  });

  function slowStart(
    processes: ReturnType<typeof owners>,
    failure?: Error,
  ): () => void {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const start = processes.start.getMockImplementation()!;
    processes.start.mockImplementationOnce(async (input) => {
      await gate;
      if (failure) throw failure;
      return start(input);
    });
    return release;
  }

  function track<T>(promise: Promise<T>) {
    const tracked = { promise, answered: false };
    void promise.finally(() => {
      tracked.answered = true;
    });
    return tracked;
  }

  it('withholds running from every answer until a slow owner has started', async () => {
    const processes = owners();
    const release = slowStart(processes);
    const instance = runtime(definition(true), processes);
    const call = request();

    const first = track(instance.control('runtime-session', call));
    await vi.waitFor(() => expect(processes.start).toHaveBeenCalledOnce());
    const lookup = track(status(instance));
    const retry = track(instance.control('runtime-session', call));
    await vi.advanceTimersByTimeAsync(1000);
    expect([first.answered, lookup.answered, retry.answered]).toEqual([
      false,
      false,
      false,
    ]);

    release();
    const running = { operationId: 'execution', state: 'running' };
    expect(await first.promise).toEqual(running);
    expect(await lookup.promise).toEqual(running);
    expect(await retry.promise).toEqual(running);

    processes.exit();
    await vi.waitFor(async () =>
      expect(await status(instance)).toMatchObject({
        state: 'settled',
        result: { success: true, outcome: 'success' },
      }),
    );
    expect(processes.start).toHaveBeenCalledOnce();
  });

  it('answers a slow failed owner start with that failure, never running', async () => {
    const processes = owners();
    const release = slowStart(
      processes,
      new Error('Extension process failed to start.'),
    );
    const instance = runtime(definition(true), processes);
    const call = request();

    const first = track(instance.control('runtime-session', call));
    await vi.waitFor(() => expect(processes.start).toHaveBeenCalledOnce());
    const lookup = track(status(instance));
    await vi.advanceTimersByTimeAsync(1000);
    expect([first.answered, lookup.answered]).toEqual([false, false]);

    release();
    const failed = {
      operationId: 'execution',
      state: 'outcome_unknown',
      error: { code: 'managed_hook_execution_failed' },
    };
    expect(await first.promise).toEqual(failed);
    expect(await lookup.promise).toEqual(failed);
    expect(await instance.control('runtime-session', call)).toEqual(failed);
    expect(processes.start).toHaveBeenCalledOnce();
  });

  it('keeps a sync command answer waiting for its result', async () => {
    const processes = owners();
    const instance = runtime(definition(false), processes);
    let answered = false;
    const answer = instance
      .control('runtime-session', request())
      .finally(() => {
        answered = true;
      });

    await processes.started;
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);

    processes.exit();
    expect(await answer).toMatchObject({
      state: 'settled',
      result: { success: true, outcome: 'success' },
    });
  });
});

describe('ManagedHookRuntime execution timing', () => {
  async function loggedStages() {
    await vi.waitFor(() => expect(hookDebug).toHaveBeenCalledOnce());
    expect(loggedSessionId).toBe(key.sessionId);
    const line = String(hookDebug.mock.calls[0]![0]);
    const stages = [...line.matchAll(/ (\w+)=(\d+\.\d)/g)];
    const offsets = stages.map(([, , ms]) => Number(ms));
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    return { line, stages: stages.map(([, stage]) => stage) };
  }

  it('logs an async command answered before it ended', async () => {
    const processes = owners();
    const instance = runtime(definition(true), processes);

    await instance.control('runtime-session', request());
    processes.exit();

    const { line, stages } = await loggedStages();
    expect(line).toContain(
      'Hook execution timing (ms): operation=execution hook=one async=true state=settled ',
    );
    expect(stages).toEqual([
      'admitted',
      'dispatched',
      'spawned',
      'started',
      'answered',
      'ended',
      'stopped',
      'settled',
    ]);
  });

  it('logs a sync command answered after it settled', async () => {
    const processes = owners();
    const instance = runtime(definition(false), processes);

    const answer = instance.control('runtime-session', request());
    await processes.started;
    processes.exit();
    await answer;

    const { line, stages } = await loggedStages();
    expect(line).toContain('async=false state=settled ');
    expect(stages).toEqual([
      'admitted',
      'dispatched',
      'spawned',
      'started',
      'ended',
      'stopped',
      'settled',
      'answered',
    ]);
  });
});
