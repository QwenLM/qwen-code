/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  unregisterSessionModel,
  unregisterSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ManagedToolConflictError,
  ManagedToolExecutor,
  ManagedToolInvalidError,
  ManagedToolUnavailableError,
  type ManagedToolSet,
} from './managed-runtime-tool-executor.js';
import {
  pickManagedToolSet,
  restrictManagedToolSetToResident,
} from './managed-tool-set-cache.js';
import { createManagedToolSet } from './managed-runtime-toolset.js';
import {
  ALL_MANAGED_TOOL_NAMES,
  createLazyManagedToolSet,
  RESIDENT_MANAGED_TOOL_NAMES,
} from './managed-worker-tool-config.js';

const execFileAsync = promisify(execFile);
const serveDistDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../dist',
);

const tempDirs: string[] = [];
const sessionIds: string[] = [];

function createWorkspace(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mw-tool-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (sessionIds.length > 0) {
    const id = sessionIds.pop()!;
    unregisterSessionProjectDir(id);
    unregisterSessionModel(id);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('managed-worker-tool-config', () => {
  it('exposes admitted tool names synchronously on createLazyManagedToolSet while loading tools on demand', async () => {
    const ws = createWorkspace();
    const sid = 'lazy-boot-v1-session';
    sessionIds.push(sid);
    const toolSet = createLazyManagedToolSet(ws, sid);

    expect(toolSet.tools.size).toBe(ALL_MANAGED_TOOL_NAMES.length);
    expect([...toolSet.tools.keys()]).toEqual([...ALL_MANAGED_TOOL_NAMES]);
    expect(toolSet.tools.has(ToolNames.READ_FILE)).toBe(true);
    expect(toolSet.tools.has(ToolNames.SHELL)).toBe(true);
    expect(toolSet.tools.get(ToolNames.READ_FILE)).toBeUndefined();

    const resident = restrictManagedToolSetToResident(toolSet);
    expect([...resident.tools.keys()]).toEqual([
      ...RESIDENT_MANAGED_TOOL_NAMES,
    ]);
    expect(await resident.resolveTool!(ToolNames.SHELL)).toBeUndefined();

    const picked = pickManagedToolSet(resident, ToolNames.READ_FILE);
    const readTool = await picked.resolveTool!(ToolNames.READ_FILE);
    expect(readTool?.name).toBe(ToolNames.READ_FILE);
    expect(toolSet.tools.get(ToolNames.READ_FILE)).toBe(readTool);
    expect(toolSet.tools.get(ToolNames.SHELL)).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'resolves directory admission live after a subdirectory becomes an out-of-workspace symlink',
    () => {
      const ws = createWorkspace();
      const outside = createWorkspace();
      const sub = path.join(ws, 'sub');
      mkdirSync(sub);
      for (const [sid, make] of [
        ['admits-eager', createManagedToolSet],
        ['admits-lazy', createLazyManagedToolSet],
      ] as const) {
        sessionIds.push(sid);
        const toolSet = make(ws, sid);
        expect(toolSet.admitsDirectory(sub)).toBe(true);
        expect(toolSet.admitsDirectory(outside)).toBe(false);
        rmSync(sub, { recursive: true, force: true });
        symlinkSync(outside, sub);
        expect(toolSet.admitsDirectory(sub)).toBe(false);
        rmSync(sub, { force: true });
        mkdirSync(sub);
      }
    },
  );

  it('re-checks session closure after async resolveTool and rejects deeply nested inputs deterministically', async () => {
    const ws = createWorkspace();
    let releaseResolve!: () => void;
    const resolveGate = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });

    const baseSet = createLazyManagedToolSet(ws, 'race-session');
    sessionIds.push('race-session');
    const toolSet: ManagedToolSet = {
      ...baseSet,
      resolveTool: async (name) => {
        await resolveGate;
        return baseSet.resolveTool!(name);
      },
    };
    const executor = new ManagedToolExecutor(async () => toolSet);

    const pending = executor.execute(
      {
        sessionId: 'race-session',
        promptId: 'prompt-race-1',
        callId: 'call-race-1',
        argsDigest: `sha256:${'a'.repeat(64)}`,
      },
      ToolNames.READ_FILE,
      { file_path: path.join(ws, 'missing.txt') },
    );

    // Wait a tick so execute() suspends at await tools.resolveTool(), then
    // close session admission before releasing the loader.
    await new Promise((resolve) => setTimeout(resolve, 10));
    executor.closeConfinedSessionAdmission('race-session');
    releaseResolve();

    await expect(pending).rejects.toBeInstanceOf(ManagedToolConflictError);

    // Deterministic iterative depth limit rejects >512 nesting levels regardless
    // of surrounding HTTP stack depth.
    let deep: unknown = 0;
    for (let i = 0; i < 600; i += 1) {
      deep = [deep];
    }
    await expect(
      executor.execute(
        {
          sessionId: 'other-session',
          promptId: 'prompt-deep-1',
          callId: 'call-deep-1',
          argsDigest: `sha256:${'b'.repeat(64)}`,
        },
        ToolNames.READ_FILE,
        { nested: deep },
      ),
    ).rejects.toBeInstanceOf(ManagedToolInvalidError);
  });

  it('rejects V2 execute when Provider claims the session or closeSessionAdmission runs during delayed resolveTool', async () => {
    const ws = createWorkspace();

    for (const mode of ['provider-takeover', 'close-admission'] as const) {
      let releaseResolve!: () => void;
      const resolveGate = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      const sid = `session-${mode}`;
      sessionIds.push(sid);
      const baseSet = createLazyManagedToolSet(ws, sid);
      const delayedSet: ManagedToolSet = {
        ...baseSet,
        resolveTool: async (name) => {
          await resolveGate;
          return baseSet.resolveTool!(name);
        },
      };
      const executor = new ManagedToolExecutor(async () => delayedSet);
      const reference = {
        sessionId: sid,
        promptId: `prompt-${mode}`,
        callId: `call-${mode}`,
        argsDigest: `sha256:${'c'.repeat(64)}`,
      };

      const pending = executor.execute(reference, ToolNames.READ_FILE, {
        file_path: path.join(ws, 'missing.txt'),
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      if (mode === 'provider-takeover') {
        executor.claimProviderSession(sid);
      } else {
        executor.closeSessionAdmission(sid);
      }
      releaseResolve();

      await expect(pending).rejects.toBeInstanceOf(ManagedToolConflictError);
      expect(executor.status(reference)).toBeNull();
    }
  });

  it('settles an in-flight call as cancelled when its lazy tool load finishes after cancel', async () => {
    const ws = createWorkspace();
    const sid = 'cancel-load-session';
    sessionIds.push(sid);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const baseSet = createLazyManagedToolSet(ws, sid);
    const delayedSet: ManagedToolSet = {
      ...baseSet,
      resolveTool: async (name) => {
        await gate;
        return baseSet.resolveTool!(name);
      },
    };
    const executor = new ManagedToolExecutor(async () => delayedSet);
    const reference = {
      sessionId: sid,
      promptId: 'prompt-cancel-load',
      callId: 'call-cancel-load',
      argsDigest: 'sha256:' + 'e'.repeat(64),
    };
    const pending = executor.execute(reference, ToolNames.READ_FILE, {
      file_path: path.join(ws, 'missing.txt'),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(executor.cancel(reference)).toBeNull();
    release();
    await expect(pending).resolves.toMatchObject({
      executionStatus: 'cancelled',
    });
    expect(executor.status(reference)).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'cancelled' },
    });
  });

  it.each(['close', 'provider'] as const)(
    'does not start V3 capture when the session changes during the final revalidation (%s)',
    async (mode) => {
      const ws = createWorkspace();
      const sid = `v3-final-revalidate-${mode}`;
      sessionIds.push(sid);
      const baseSet = createLazyManagedToolSet(ws, sid);
      const identity = {
        tenantId: 'tenant',
        sessionId: sid,
        turnId: 'turn-v3-final',
        executionCallId: `exec-v3-final-${mode}`,
        callId: `call-v3-final-${mode}`,
        invocationDigest: '0'.repeat(64),
        bindingGeneration: '1',
        captureId: 'capture-v3-final',
        revision: 1,
      };
      const sink = {
        identity,
        write: async () => {},
        finish: async () => {},
        setStarted: () => {},
        setProcessResult: () => {},
        setStopRequested: () => {},
        failCapture: () => {},
        finalize: async (
          executionStatus: 'success',
          responseParts: readonly unknown[],
        ) => ({ executionStatus, responseParts, capture: null }),
      };
      let revalidations = 0;
      let releaseGate!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const secondStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const revalidate = vi.fn(async () => {
        revalidations += 1;
        if (revalidations === 2) {
          started();
          await gate;
        }
        return true;
      });
      let runs = 0;
      const discardWorkerRun = vi.fn();
      const releaseExecution = vi.fn();
      const prepare = vi.fn(async () => ({
        identity,
        sink: sink as never,
      }));
      const executor = new ManagedToolExecutor(
        async () => ({
          ...baseSet,
          revalidate,
          runShell: async () => {
            runs += 1;
            return { llmContent: 'ok', returnDisplay: 'ok' } as never;
          },
        }),
        { prepare, discardWorkerRun, releaseExecution } as never,
      );
      const input = { command: 'printf hello' };
      const reference = {
        sessionId: sid,
        promptId: 'turn-v3-final',
        callId: `call-v3-final-${mode}`,
        argsDigest: managedToolDigest(input),
      };
      const pending = executor.executeV3({
        reference,
        capture: {
          tenantId: 'tenant',
          sessionId: sid,
          turnId: 'turn-v3-final',
          executionCallId: `exec-v3-final-${mode}`,
          bindingGeneration: '1',
          capturePolicy: 'complete_required',
        },
        toolName: ToolNames.SHELL,
        input,
      });
      await secondStarted;
      if (mode === 'close') executor.closeSessionAdmission(sid);
      else executor.claimProviderSession(sid);
      releaseGate();
      await expect(pending).rejects.toBeInstanceOf(ManagedToolConflictError);
      expect(runs).toBe(0);
      expect(discardWorkerRun).toHaveBeenCalledWith(`exec-v3-final-${mode}`);
      expect(releaseExecution).toHaveBeenCalledWith(`exec-v3-final-${mode}`);
    },
  );

  it('joins a concurrent identical V3 call without discarding its shared prepared capture', async () => {
    const ws = createWorkspace();
    const sid = 'v3-shared-capture';
    sessionIds.push(sid);
    const baseSet = createLazyManagedToolSet(ws, sid);
    const identity = {
      tenantId: 'tenant',
      sessionId: sid,
      turnId: 'turn-shared',
      executionCallId: 'exec-shared',
      callId: 'call-shared',
      invocationDigest: '1'.repeat(64),
      bindingGeneration: '1',
      captureId: 'capture-shared',
      revision: 1,
    };
    const finalize = vi.fn(
      async (
        executionStatus: 'success',
        responseParts: readonly unknown[],
      ) => ({ executionStatus, responseParts, capture: null }),
    );
    const sink = {
      identity,
      write: async () => {},
      finish: async () => {},
      setStarted: () => {},
      setProcessResult: () => {},
      setStopRequested: () => {},
      failCapture: () => {},
      finalize,
    };
    let preparedCount = 0;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let markSecondPreparing!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const secondPreparing = new Promise<void>((resolve) => {
      markSecondPreparing = resolve;
    });
    const discardWorkerRun = vi.fn();
    const releaseExecution = vi.fn();
    const prepare = vi.fn(async () => {
      preparedCount += 1;
      if (preparedCount === 1) {
        await firstGate;
        return { identity, sink: sink as never };
      }
      markSecondPreparing();
      releaseFirst();
      await secondGate;
      // The remote publisher re-parses a fresh identity object per request
      // and returns a distinct first-entry sink while sharing one channel.
      const clonedIdentity = structuredClone(identity);
      return {
        identity: clonedIdentity,
        sink: { ...sink, identity: clonedIdentity } as never,
      };
    });
    let runs = 0;
    const executor = new ManagedToolExecutor(
      async () => ({
        ...baseSet,
        runShell: async () => {
          runs += 1;
          return { llmContent: 'ok', returnDisplay: 'ok' } as never;
        },
      }),
      { prepare, discardWorkerRun, releaseExecution } as never,
    );
    const input = { command: 'printf hello' };
    const reference = {
      sessionId: sid,
      promptId: 'turn-shared',
      callId: 'call-shared',
      argsDigest: managedToolDigest(input),
    };
    const request = {
      reference,
      capture: {
        tenantId: 'tenant',
        sessionId: sid,
        turnId: 'turn-shared',
        executionCallId: 'exec-shared',
        bindingGeneration: '1',
        capturePolicy: 'complete_required' as const,
      },
      toolName: ToolNames.SHELL,
      input,
    };
    const firstPromise = executor.executeV3(request);
    const secondPromise = executor.executeV3(request);
    await secondPreparing;
    const first = await firstPromise;
    expect(first).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'success' },
    });
    // Let the retry resume only after the first entry has settled and cleared
    // captureSink, so the identity value branch is the only match.
    expect(executor.statusV3(reference).state).toBe('settled');
    releaseSecond();
    const second = await secondPromise;
    expect(second).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'success' },
    });
    expect(second.result).toEqual(first.result);
    expect(runs).toBe(1);
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(discardWorkerRun).not.toHaveBeenCalled();
    expect(releaseExecution).not.toHaveBeenCalled();
  });

  it('does not discard a concurrent identical V3 call’s shared capture when one fails revalidation', async () => {
    const ws = createWorkspace();
    const sid = 'v3-shared-failure';
    sessionIds.push(sid);
    const identity = {
      tenantId: 'tenant',
      sessionId: sid,
      turnId: 'turn-shared-failure',
      executionCallId: 'exec-shared-failure',
      callId: 'call-shared-failure',
      invocationDigest: '2'.repeat(64),
      bindingGeneration: '1',
      captureId: 'capture-shared-failure',
      revision: 1,
    };
    const sink = {
      identity,
      write: async () => {},
      finish: async () => {},
      setStarted: () => {},
      setProcessResult: () => {},
      setStopRequested: () => {},
      failCapture: () => {},
      finalize: async (
        executionStatus: 'success',
        responseParts: readonly unknown[],
      ) => ({ executionStatus, responseParts, capture: null }),
    };
    let preparedCount = 0;
    let releasePrepared!: () => void;
    const bothPrepared = new Promise<void>((resolve) => {
      releasePrepared = resolve;
    });
    let markSecondRevalidate!: () => void;
    let releaseRevalidate!: () => void;
    const secondRevalidate = new Promise<void>((resolve) => {
      markSecondRevalidate = resolve;
    });
    const revalidateGate = new Promise<void>((resolve) => {
      releaseRevalidate = resolve;
    });
    let revalidations = 0;
    const revalidate = vi.fn(async () => {
      revalidations += 1;
      if (revalidations === 1) return false;
      markSecondRevalidate();
      await revalidateGate;
      return true;
    });
    const prepare = vi.fn(async () => {
      preparedCount += 1;
      if (preparedCount === 2) releasePrepared();
      await bothPrepared;
      return { identity, sink: sink as never };
    });
    const discardWorkerRun = vi.fn();
    const releaseExecution = vi.fn();
    const baseSet = createLazyManagedToolSet(ws, sid);
    const shellTool = (await baseSet.resolveTool!(ToolNames.SHELL))!;
    let runs = 0;
    const executor = new ManagedToolExecutor(
      async () => ({
        ...baseSet,
        resolveTool: undefined,
        tools: new Map([[ToolNames.SHELL, shellTool]]),
        revalidate,
        runShell: async () => {
          runs += 1;
          return { llmContent: 'ok', returnDisplay: 'ok' } as never;
        },
      }),
      { prepare, discardWorkerRun, releaseExecution } as never,
    );
    const input = { command: 'printf hello' };
    const reference = {
      sessionId: sid,
      promptId: 'turn-shared-failure',
      callId: 'call-shared-failure',
      argsDigest: managedToolDigest(input),
    };
    const request = {
      reference,
      capture: {
        tenantId: 'tenant',
        sessionId: sid,
        turnId: 'turn-shared-failure',
        executionCallId: 'exec-shared-failure',
        bindingGeneration: '1',
        capturePolicy: 'complete_required' as const,
      },
      toolName: ToolNames.SHELL,
      input,
    };
    const first = executor.executeV3(request);
    const second = executor.executeV3(request);
    await expect(first).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    await secondRevalidate;
    releaseRevalidate();
    await expect(second).resolves.toMatchObject({
      state: 'settled',
      result: { executionStatus: 'success' },
    });
    expect(runs).toBe(1);
    expect(discardWorkerRun).not.toHaveBeenCalled();
    expect(releaseExecution).not.toHaveBeenCalled();
  });

  it('discards a losing concurrent prepare result when distinct publishers prepare the same executionCallId', async () => {
    const ws = createWorkspace();
    const sid = 'v3-distinct-publishers';
    sessionIds.push(sid);
    const identity = {
      tenantId: 'tenant',
      sessionId: sid,
      turnId: 'turn-distinct',
      executionCallId: 'exec-distinct',
      callId: 'call-distinct',
      invocationDigest: '3'.repeat(64),
      bindingGeneration: '1',
      captureId: 'capture-distinct',
      revision: 1,
    };
    const makeSink = (captureId: string) => ({
      identity: { ...identity, captureId },
      write: async () => {},
      finish: async () => {},
      setStarted: () => {},
      setProcessResult: () => {},
      setStopRequested: () => {},
      failCapture: () => {},
      finalize: async (
        executionStatus: 'success',
        responseParts: readonly unknown[],
      ) => ({ executionStatus, responseParts, capture: null }),
    });
    const publisherOne = {
      prepare: vi.fn(),
      discardWorkerRun: vi.fn(),
      releaseExecution: vi.fn(),
      finish: undefined,
    };
    const publisherTwo = {
      prepare: vi.fn(),
      discardWorkerRun: vi.fn(),
      releaseExecution: vi.fn(),
      finish: undefined,
    };
    const sinkOne = makeSink('capture-one');
    const sinkTwo = makeSink('capture-two');
    let preparedCount = 0;
    let releasePrepared!: () => void;
    const bothPrepared = new Promise<void>((resolve) => {
      releasePrepared = resolve;
    });
    const prepare = vi.fn(async () => {
      const call = ++preparedCount;
      if (call === 2) releasePrepared();
      await bothPrepared;
      return call === 1
        ? {
            publisher: publisherOne,
            identity: sinkOne.identity,
            sink: sinkOne as never,
          }
        : {
            publisher: publisherTwo,
            identity: sinkTwo.identity,
            sink: sinkTwo as never,
          };
    });
    let markSecondRevalidate!: () => void;
    let releaseRevalidate!: () => void;
    const secondRevalidate = new Promise<void>((resolve) => {
      markSecondRevalidate = resolve;
    });
    const revalidateGate = new Promise<void>((resolve) => {
      releaseRevalidate = resolve;
    });
    let revalidateCalls = 0;
    const revalidate = vi.fn(async () => {
      revalidateCalls += 1;
      if (revalidateCalls === 1) return true;
      markSecondRevalidate();
      await revalidateGate;
      return true;
    });
    const baseSet = createLazyManagedToolSet(ws, sid);
    const shellTool = (await baseSet.resolveTool!(ToolNames.SHELL))!;
    let runs = 0;
    const executor = new ManagedToolExecutor(
      async () => ({
        ...baseSet,
        resolveTool: undefined,
        tools: new Map([[ToolNames.SHELL, shellTool]]),
        revalidate,
        runShell: async () => {
          runs += 1;
          return { llmContent: 'ok', returnDisplay: 'ok' } as never;
        },
      }),
      {
        prepare,
        discardWorkerRun: vi.fn(),
        releaseExecution: vi.fn(),
      } as never,
    );
    const input = { command: 'printf distinct' };
    const reference = {
      sessionId: sid,
      promptId: 'turn-distinct',
      callId: 'call-distinct',
      argsDigest: managedToolDigest(input),
    };
    const request = {
      reference,
      capture: {
        tenantId: 'tenant',
        sessionId: sid,
        turnId: 'turn-distinct',
        executionCallId: 'exec-distinct',
        bindingGeneration: '1',
        capturePolicy: 'complete_required' as const,
      },
      toolName: ToolNames.SHELL,
      input,
    };
    const first = executor.executeV3(request);
    const second = executor.executeV3(request);
    await expect(first).resolves.toMatchObject({
      state: 'settled',
      result: { executionStatus: 'success' },
    });
    await secondRevalidate;
    releaseRevalidate();
    await expect(second).resolves.toMatchObject({
      state: 'settled',
      result: { executionStatus: 'success' },
    });
    expect(runs).toBe(1);
    expect(publisherOne.discardWorkerRun).not.toHaveBeenCalled();
    expect(publisherOne.releaseExecution).not.toHaveBeenCalled();
    expect(publisherTwo.discardWorkerRun).toHaveBeenCalledWith('exec-distinct');
    expect(publisherTwo.releaseExecution).toHaveBeenCalledWith('exec-distinct');
  });

  it('settles a V3 lazy tool load as not_started when cancelled before capture preparation', async () => {
    const ws = createWorkspace();
    const sid = 'cancel-v3-load-session';
    sessionIds.push(sid);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const baseSet = createLazyManagedToolSet(ws, sid);
    const delayedSet: ManagedToolSet = {
      ...baseSet,
      resolveTool: async (name) => {
        await gate;
        return baseSet.resolveTool!(name);
      },
    };
    const prepare = vi.fn(async () => {
      throw new Error('capture preparation must not start after cancellation');
    });
    const executor = new ManagedToolExecutor(async () => delayedSet, {
      prepare,
    } as never);
    const input = { command: 'echo hi' };
    const reference = {
      sessionId: sid,
      promptId: 'prompt-v3-cancel',
      callId: 'call-v3-cancel',
      argsDigest: managedToolDigest(input),
    };
    const capture = {
      tenantId: 'tenant',
      sessionId: sid,
      turnId: reference.promptId,
      executionCallId: 'exec-v3-cancel',
      bindingGeneration: '1',
      capturePolicy: 'complete_required' as const,
    };
    const pending = executor.executeV3({
      reference,
      capture,
      toolName: ToolNames.SHELL,
      input,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(executor.cancelV3(reference)).toEqual({ state: 'unknown' });
    release();
    const result = await pending;
    expect(result).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'not_started' },
    });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('rejects a call if its mount directory changes while the lazy tool loads', async () => {
    const ws = createWorkspace();
    const sid = 'revalidate-load-session';
    sessionIds.push(sid);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const baseSet = createLazyManagedToolSet(ws, sid);
    const revalidate = vi.fn(async () => false);
    const delayedSet: ManagedToolSet = {
      ...baseSet,
      revalidate,
      resolveTool: async (name) => {
        await gate;
        return baseSet.resolveTool!(name);
      },
    };
    const executor = new ManagedToolExecutor(async () => delayedSet);
    const pending = executor.execute(
      {
        sessionId: sid,
        promptId: 'prompt-revalidate',
        callId: 'call-revalidate',
        argsDigest: 'sha256:' + 'f'.repeat(64),
      },
      ToolNames.READ_FILE,
      { file_path: path.join(ws, 'missing.txt') },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await expect(pending).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    expect(revalidate).toHaveBeenCalled();
  });

  it('keeps worker CLI --max-old-space-size=512 isolated from foreground Shell Node children', async () => {
    const ws = createWorkspace();
    const childProbeFile = path.join(ws, 'child-probe.cjs');
    const resultFile = path.join(ws, 'child-result.json');
    writeFileSync(
      childProbeFile,
      `const fs = require('node:fs');
const v8 = require('node:v8');
fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({
  childLimitMB: Math.round(v8.getHeapStatistics().heap_size_limit / 1048576),
  childNodeOptions: process.env.NODE_OPTIONS ?? null,
  childModel: process.env.QWEN_CODE_MODEL ?? null,
  childModelIdentity: process.env.QWEN_CODE_MODEL_IDENTITY ?? null,
}));
`,
    );
    const env = { ...process.env };
    delete env['NODE_OPTIONS'];
    const executorModuleUrl = pathToFileURL(
      path.join(serveDistDir, 'managed-runtime-tool-executor.js'),
    ).href;
    const probeScript = `
      import fs from 'node:fs';
      import v8 from 'node:v8';
      const { ManagedToolExecutor } = await import(${JSON.stringify(executorModuleUrl)});
      const workerLimitMB = Math.round(v8.getHeapStatistics().heap_size_limit / 1048576);
      const executor = ManagedToolExecutor.forWorkspace(${JSON.stringify(ws)}, 'rt-heap-iso');
      const command = ${JSON.stringify(`"${process.execPath}" "${childProbeFile}"`)};
      const res = await executor.execute(
        {
          sessionId: 'sess-heap-iso',
          promptId: 'prompt-heap-iso',
          callId: 'call-heap-iso',
          argsDigest: 'sha256:' + 'd'.repeat(64),
        },
        'run_shell_command',
        { command },
      );
      await executor.close();
      const child = JSON.parse(fs.readFileSync(${JSON.stringify(resultFile)}, 'utf8'));
      console.log(JSON.stringify({ workerLimitMB, status: res.executionStatus, child }));
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--max-old-space-size=512', '--input-type=module', '-e', probeScript],
      { cwd: ws, env },
    );
    const parsed = JSON.parse(stdout.trim()) as {
      workerLimitMB: number;
      status: string;
      child: {
        childLimitMB: number;
        childNodeOptions: string | null;
        childModel: string | null;
        childModelIdentity: string | null;
      };
    };
    const { stdout: controlOut } = await execFileAsync(
      process.execPath,
      [
        '-e',
        'const v8=require("node:v8"); console.log(JSON.stringify({ limitMB: Math.round(v8.getHeapStatistics().heap_size_limit/1048576) }));',
      ],
      { cwd: ws, env },
    );
    const { limitMB: controlLimitMB } = JSON.parse(controlOut.trim()) as {
      limitMB: number;
    };
    expect(parsed.status).toBe('success');
    // V8 adds platform-specific headroom over the requested cap (e.g. 704 MB on
    // macOS arm64); bound relative to the 512 MB limit instead of one OS value.
    expect(parsed.workerLimitMB).toBeLessThanOrEqual(512 * 2);
    expect(parsed.child.childLimitMB).toBe(controlLimitMB);
    expect(parsed.child.childNodeOptions).toBeNull();
    expect(parsed.child.childModel).toBe('managed-runtime-worker');
    expect(parsed.child.childModelIdentity).toBe('managed-runtime-worker');
  }, 15_000);
});
