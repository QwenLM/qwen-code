/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  unregisterSessionModel,
  unregisterSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManagedMcpRuntime } from './managed-mcp-runtime.js';
import {
  ManagedMcpToolUnknownError,
  ManagedToolConflictError,
  ManagedToolExecutor,
  type ManagedToolSet,
} from './managed-runtime-tool-executor.js';
import { createLazyManagedToolSet } from './managed-worker-tool-config.js';

const tempDirs: string[] = [];
const sessionIds: string[] = [];

function createWorkspace(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mt-exec-recovery-'));
  tempDirs.push(dir);
  return dir;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function reference(
  sessionId: string,
  callId: string,
  argsDigest = `sha256:${'a'.repeat(64)}`,
) {
  return { sessionId, promptId: `prompt-${callId}`, callId, argsDigest };
}

function mcpInvokeInput(ref: {
  sessionId: string;
  callId: string;
}): Record<string, unknown> {
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: ref.sessionId,
  };
  return {
    kind: 'mcp-invoke',
    sessionKey,
    operationId: ref.callId,
    serverId: 'server-1',
    serverRevision: 1,
    configRevision: 1,
    connectionGeneration: 1,
    catalogRevision: 1,
    request: { kind: 'tool_call', name: 'tool', arguments: {} },
    grant: {
      sessionKey,
      operationId: ref.callId,
      domain: 'mcp_operation',
      operationRevision: 1,
      ownerId: 'harness',
      workspaceGeneration: '1',
      resourceScope: {
        recordRef: {
          resourceId: `record:${ref.callId}`,
          kind: 'managed-mcp_operation',
          schemaVersion: 1,
          byteLength: 1,
          digest: 'b'.repeat(64),
        },
        phases: ['configure', 'discover', 'invoke', 'release'],
      },
      leaseDurationMs: 300_000,
      expiresAt: Date.now() + 300_000,
    },
  };
}

async function modeToolSet(
  mode: 'lazy' | 'eager',
  ws: string,
  sessionId: string,
  toolName: string,
): Promise<ManagedToolSet> {
  const base = createLazyManagedToolSet(ws, sessionId);
  if (mode === 'lazy') return base;
  const { resolveTool: _resolveTool, ...eager } = base;
  return {
    ...eager,
    tools: new Map([[toolName, (await base.resolveTool!(toolName))!]]),
  };
}

function v3Request(
  ref: ReturnType<typeof reference>,
  input: Record<string, unknown>,
  executionCallId: string,
) {
  return {
    reference: ref,
    capture: {
      tenantId: 'tenant',
      sessionId: ref.sessionId,
      turnId: ref.promptId,
      executionCallId,
      bindingGeneration: '1',
      capturePolicy: 'complete_required' as const,
    },
    toolName: ToolNames.SHELL,
    input,
  };
}

const prepareMustNotRun = () =>
  vi.fn(async () => {
    throw new Error('capture preparation must not start after cancellation');
  });

function settledMcp() {
  return {
    invokeTool: vi.fn(async () => ({
      operationId: 'settled',
      state: 'settled',
      response: { isError: false, content: [] },
    })),
    toolStatus: vi.fn(() => ({
      operationId: 'settled',
      state: 'settled',
      response: { isError: false, content: [] },
    })),
    cancelTool: vi.fn(),
    close: vi.fn(async () => {}),
  };
}

function gatedDiscard() {
  const started = deferred();
  const gate = deferred();
  return {
    started,
    gate,
    discardWorkerRun: vi.fn(async () => {
      started.resolve();
      await gate.promise;
    }),
    releaseExecution: vi.fn(),
  };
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

describe('managed runtime tool executor recovery', () => {
  it('retries mcpCalls pre-registration failures and keeps unknown outcomes fail-closed', async () => {
    const ws = createWorkspace();
    const sid = 'mcp-call-outcomes';
    sessionIds.push(sid);
    const mcp = new ManagedMcpRuntime(
      {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        workspaceGeneration: '1',
      },
      async () => ws,
      { version: 1, servers: [] },
    );
    const executor = new ManagedToolExecutor(
      async () => ({
        sessionId: sid,
        directory: ws,
        admitsDirectory: () => true,
        tools: new Map(),
      }),
      undefined,
      mcp,
    );
    const retryRef = reference(sid, 'call-mcp-retry');
    const unknownRef = reference(sid, 'call-mcp-unknown');
    const invoke = vi
      .spyOn(mcp, 'invokeTool')
      .mockRejectedValueOnce(new Error('transient pre-registration failure'))
      .mockResolvedValueOnce({
        operationId: retryRef.callId,
        state: 'settled',
        response: { isError: false, content: [] },
      } as never)
      .mockRejectedValueOnce(new ManagedMcpToolUnknownError('outcome unknown'));
    try {
      const retryInput = mcpInvokeInput(retryRef);
      await expect(
        executor.execute(retryRef, 'managed_mcp_call', retryInput),
      ).rejects.toThrow('transient pre-registration failure');
      await expect(
        executor.execute(retryRef, 'managed_mcp_call', retryInput),
      ).resolves.toMatchObject({ executionStatus: 'success' });
      const unknownInput = mcpInvokeInput(unknownRef);
      await expect(
        executor.execute(unknownRef, 'managed_mcp_call', unknownInput),
      ).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
      await expect(
        executor.execute(unknownRef, 'managed_mcp_call', unknownInput),
      ).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
      expect(invoke).toHaveBeenCalledTimes(3);
    } finally {
      await executor.close();
      await mcp.close();
    }
  });

  it.each([
    ['v2', 'lazy'],
    ['v2', 'eager'],
    ['v3', 'lazy'],
    ['v3', 'eager'],
  ] as const)(
    'settles a %s call as cancelled when cancel arrives while resolveTools is pending (%s)',
    async (version, mode) => {
      const ws = createWorkspace();
      const sid = `pending-${version}-${mode}`;
      sessionIds.push(sid);
      const probe = path.join(ws, 'probe.txt');
      writeFileSync(probe, 'probe\n');
      const toolSet = await modeToolSet(
        mode,
        ws,
        sid,
        version === 'v2' ? ToolNames.READ_FILE : ToolNames.SHELL,
      );
      const entered = deferred();
      const gate = deferred();
      const prepare = prepareMustNotRun();
      const executor = new ManagedToolExecutor(
        async () => {
          entered.resolve();
          await gate.promise;
          return toolSet;
        },
        version === 'v3' ? ({ prepare } as never) : undefined,
      );
      const input =
        version === 'v2' ? { file_path: probe } : { command: 'echo v3' };
      const digest = version === 'v2' ? undefined : managedToolDigest(input);
      const target = reference(sid, `p-${version}-${mode}`, digest);
      const pending =
        version === 'v2'
          ? executor.execute(target, ToolNames.READ_FILE, input)
          : executor.executeV3(
              v3Request(target, input, `exec-pending-v3-${mode}`),
            );
      await entered.promise;
      expect(
        version === 'v2' ? executor.cancel(target) : executor.cancelV3(target),
      ).toEqual(version === 'v2' ? null : { state: 'unknown' });
      gate.resolve();
      await expect(pending).resolves.toMatchObject(
        version === 'v2'
          ? { executionStatus: 'cancelled' }
          : { state: 'settled', result: { executionStatus: 'not_started' } },
      );
      if (version === 'v2')
        expect(executor.status(target)).toMatchObject({
          state: 'settled',
          result: { executionStatus: 'cancelled' },
        });
      else expect(prepare).not.toHaveBeenCalled();
    },
  );

  it.each(['resolveTools', 'resolveTool'] as const)(
    'joins a concurrent V3 retry after a cancelled resolve instead of overwriting it (%s)',
    async (mode) => {
      const ws = createWorkspace();
      const sid = `pending-v3-race-${mode}`;
      sessionIds.push(sid);
      const base = createLazyManagedToolSet(ws, sid);
      let runs = 0;
      const entered = deferred();
      const gate = deferred();
      const toolSet: ManagedToolSet = {
        ...base,
        runShell: async () => {
          runs += 1;
          return { llmContent: 'ok', returnDisplay: 'ok' } as never;
        },
        ...(mode === 'resolveTool'
          ? {
              resolveTool: async (name: string) => {
                entered.resolve();
                await gate.promise;
                return base.resolveTool!(name);
              },
            }
          : {}),
      };
      const discard = gatedDiscard();
      const prepare = prepareMustNotRun();
      const executor = new ManagedToolExecutor(
        async () => {
          if (mode === 'resolveTools') {
            entered.resolve();
            await gate.promise;
          }
          return toolSet;
        },
        {
          prepare,
          discardWorkerRun: discard.discardWorkerRun,
          releaseExecution: discard.releaseExecution,
        } as never,
      );
      const input = { command: 'echo race' };
      const target = reference(sid, `race-${mode}`, managedToolDigest(input));
      const request = v3Request(target, input, `exec-v3-race-${mode}`);
      const first = executor.executeV3(request);
      await entered.promise;
      expect(executor.cancelV3(target)).toEqual({ state: 'unknown' });
      gate.resolve();
      await discard.started.promise;
      const second = await executor.executeV3(request);
      expect(second).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started' },
      });
      expect(runs).toBe(0);
      expect(prepare).not.toHaveBeenCalled();
      discard.gate.resolve();
      await expect(first).resolves.toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started' },
      });
      expect(executor.statusV3(target)).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started' },
      });
      expect(discard.discardWorkerRun).toHaveBeenCalledTimes(1);
      expect(discard.releaseExecution).toHaveBeenCalledTimes(1);
      await executor.close();
    },
  );

  it('rejects a V2 tool call that races an MCP call for the same callId during revalidate', async () => {
    const ws = createWorkspace();
    const sid = 'cross-v2-revalidate';
    sessionIds.push(sid);
    const probe = path.join(ws, 'probe.txt');
    writeFileSync(probe, 'probe\n');
    const started = deferred();
    const gate = deferred();
    const base = createLazyManagedToolSet(ws, sid);
    const executor = new ManagedToolExecutor(
      async () => ({
        ...base,
        revalidate: async () => {
          started.resolve();
          await gate.promise;
          return true;
        },
      }),
      undefined,
      settledMcp() as never,
    );
    const target = reference(sid, 'call-cross-v2');
    const first = executor.execute(target, ToolNames.READ_FILE, {
      file_path: probe,
    });
    await started.promise;
    await expect(
      executor.execute(target, 'managed_mcp_call', mcpInvokeInput(target)),
    ).resolves.toMatchObject({ executionStatus: 'success' });
    gate.resolve();
    await expect(first).rejects.toBeInstanceOf(ManagedToolConflictError);
    expect(executor.status(target)).toMatchObject({ state: 'settled' });
    await executor.close();
  });

  it('rejects an eager V2 tool call when an MCP call claims the callId during resolveTools', async () => {
    const ws = createWorkspace();
    const sid = 'cross-v2-eager';
    sessionIds.push(sid);
    const probe = path.join(ws, 'probe.txt');
    writeFileSync(probe, 'probe\n');
    const toolSet = await modeToolSet('eager', ws, sid, ToolNames.READ_FILE);
    const started = deferred();
    const gate = deferred();
    let calls = 0;
    const executor = new ManagedToolExecutor(
      async () => {
        calls += 1;
        if (calls === 1) {
          started.resolve();
          await gate.promise;
        }
        return toolSet;
      },
      undefined,
      settledMcp() as never,
    );
    const target = reference(sid, 'call-cross-v2-eager');
    const first = executor.execute(target, ToolNames.READ_FILE, {
      file_path: probe,
    });
    await started.promise;
    await expect(
      executor.execute(target, 'managed_mcp_call', mcpInvokeInput(target)),
    ).resolves.toMatchObject({ executionStatus: 'success' });
    gate.resolve();
    await expect(first).rejects.toBeInstanceOf(ManagedToolConflictError);
    await executor.close();
  });

  it('rejects V3 background, monitor and eager foreground calls when an MCP record owns the callId', async () => {
    const ws = createWorkspace();
    const sid = 'cross-v3-occupied';
    sessionIds.push(sid);
    const toolSet = await modeToolSet('eager', ws, sid, ToolNames.SHELL);
    const prepare = vi.fn(async () => ({
      identity: {} as never,
      sink: { identity: {} } as never,
    }));
    const executor = new ManagedToolExecutor(
      async () => toolSet,
      { prepare, discardWorkerRun: vi.fn() } as never,
      settledMcp() as never,
    );
    const target = reference(sid, 'call-cross-v3');
    await expect(
      executor.execute(target, 'managed_mcp_call', mcpInvokeInput(target)),
    ).resolves.toMatchObject({ executionStatus: 'success' });
    for (const [index, input] of (
      [
        { command: 'true', is_background: true },
        { command: 'tail -f x', is_monitor: true },
        { command: 'echo hi' },
      ] as const
    ).entries()) {
      const ref = {
        ...target,
        argsDigest: managedToolDigest(input),
      };
      await expect(
        executor.executeV3(v3Request(ref, input, `exec-cross-v3-${index}`)),
      ).rejects.toBeInstanceOf(ManagedToolConflictError);
      expect(executor.statusV3(ref)).toEqual({ state: 'unknown' });
    }
    expect(prepare).not.toHaveBeenCalled();
    await executor.close();
  });

  it('rejects a V3 foreground call that races an MCP call for the same callId during capture preparation', async () => {
    const ws = createWorkspace();
    const sid = 'cross-v3-race';
    sessionIds.push(sid);
    const toolSet = await modeToolSet('eager', ws, sid, ToolNames.SHELL);
    const started = deferred();
    const gate = deferred();
    const prepare = vi.fn(async () => {
      started.resolve();
      await gate.promise;
      return { identity: {} as never, sink: { identity: {} } as never };
    });
    const discardWorkerRun = vi.fn();
    const executor = new ManagedToolExecutor(
      async () => toolSet,
      { prepare, discardWorkerRun } as never,
      settledMcp() as never,
    );
    const input = { command: 'echo race' };
    const target = reference(
      sid,
      'call-cross-v3-race',
      managedToolDigest(input),
    );
    const first = executor.executeV3(
      v3Request(target, input, 'exec-cross-v3-race'),
    );
    await started.promise;
    await expect(
      executor.execute(target, 'managed_mcp_call', mcpInvokeInput(target)),
    ).resolves.toMatchObject({ executionStatus: 'success' });
    gate.resolve();
    await expect(first).rejects.toBeInstanceOf(ManagedToolConflictError);
    expect(executor.statusV3(target)).toEqual({ state: 'unknown' });
    expect(discardWorkerRun).toHaveBeenCalledWith('exec-cross-v3-race');
    await executor.close();
  });

  it('settles an MCP call as cancelled when cancel arrives while resolveTools is pending', async () => {
    const ws = createWorkspace();
    const sid = 'pending-mcp-cancel';
    sessionIds.push(sid);
    const baseSet = createLazyManagedToolSet(ws, sid);
    const entered = deferred();
    const gate = deferred();
    const invokeTool = vi.fn();
    const mcp = { invokeTool, close: vi.fn(async () => {}) };
    const executor = new ManagedToolExecutor(
      async () => {
        entered.resolve();
        await gate.promise;
        return baseSet;
      },
      undefined,
      mcp as never,
    );
    const target = reference(sid, 'call-mcp-pending');
    const input = mcpInvokeInput(target);
    const pending = executor.execute(target, 'managed_mcp_call', input);
    await entered.promise;
    expect(executor.cancel(target)).toBeNull();
    gate.resolve();
    await expect(pending).resolves.toEqual({
      executionStatus: 'cancelled',
      responseParts: [],
    });
    expect(invokeTool).not.toHaveBeenCalled();
    expect(executor.status(target)).toEqual({
      state: 'settled',
      lastSequence: 1,
      result: { executionStatus: 'cancelled', responseParts: [] },
    });
    await expect(
      executor.execute(target, 'managed_mcp_call', input),
    ).resolves.toEqual({
      executionStatus: 'cancelled',
      responseParts: [],
    });
    expect(invokeTool).not.toHaveBeenCalled();
    await executor.close();
  });

  it('skips mount revalidation for an already materialized V2 tool', async () => {
    const ws = createWorkspace();
    const sid = 'warm-v2-no-revalidate';
    sessionIds.push(sid);
    const probe = path.join(ws, 'probe.txt');
    writeFileSync(probe, 'warm\n');
    const revalidate = vi.fn(async () => true);
    const toolSet = { ...createLazyManagedToolSet(ws, sid), revalidate };
    const executor = new ManagedToolExecutor(async () => toolSet);
    for (const callId of ['call-warm-1', 'call-warm-2']) {
      const result = await executor.execute(
        reference(sid, callId),
        ToolNames.READ_FILE,
        { file_path: probe },
      );
      expect(result.executionStatus).toBe('success');
      expect(revalidate).toHaveBeenCalledTimes(1);
    }
    await executor.close();
  });

  it('awaits capture release when a V3 call is cancelled after capture preparation', async () => {
    const ws = createWorkspace();
    const sid = 'pending-v3-post-prepare';
    sessionIds.push(sid);
    const base = createLazyManagedToolSet(ws, sid);
    let revalidations = 0;
    const entered = deferred();
    const revalidateGate = deferred();
    const discard = gatedDiscard();
    const prepare = vi.fn(async () => ({
      identity: {} as never,
      sink: { identity: {} } as never,
    }));
    const executor = new ManagedToolExecutor(
      async () => ({
        ...base,
        revalidate: async () => {
          if (++revalidations === 2) {
            entered.resolve();
            await revalidateGate.promise;
          }
          return true;
        },
      }),
      {
        prepare,
        discardWorkerRun: discard.discardWorkerRun,
        releaseExecution: discard.releaseExecution,
      } as never,
    );
    const input = { command: 'echo post-prepare-cancel' };
    const target = reference(sid, 'v3-post', managedToolDigest(input));
    const executionCallId = 'exec-v3-post-prepare';
    const pending = executor.executeV3(
      v3Request(target, input, executionCallId),
    );
    await entered.promise;
    expect(executor.cancelV3(target)).toEqual({ state: 'unknown' });
    revalidateGate.resolve();
    await discard.started.promise;
    let resolved = false;
    void pending.then(() => {
      resolved = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(resolved).toBe(false);
    discard.gate.resolve();
    await expect(pending).resolves.toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
      },
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(discard.discardWorkerRun).toHaveBeenCalledTimes(1);
    expect(discard.discardWorkerRun).toHaveBeenCalledWith(executionCallId);
    expect(discard.releaseExecution).toHaveBeenCalledWith(executionCallId);
    await executor.close();
  });
});
