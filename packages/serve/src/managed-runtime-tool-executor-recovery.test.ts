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

function mcpInvokeInput(reference: {
  sessionId: string;
  callId: string;
}): Record<string, unknown> {
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: reference.sessionId,
  };
  return {
    kind: 'mcp-invoke',
    sessionKey,
    operationId: reference.callId,
    serverId: 'server-1',
    serverRevision: 1,
    configRevision: 1,
    connectionGeneration: 1,
    catalogRevision: 1,
    request: { kind: 'tool_call', name: 'tool', arguments: {} },
    grant: {
      sessionKey,
      operationId: reference.callId,
      domain: 'mcp_operation',
      operationRevision: 1,
      ownerId: 'harness',
      workspaceGeneration: '1',
      resourceScope: {
        recordRef: {
          resourceId: `record:${reference.callId}`,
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
  it('retries an mcpCalls record whose first invoke failed before the runtime registered an operation', async () => {
    const ws = createWorkspace();
    const sid = 'mcp-retry-session';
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
    const reference = {
      sessionId: sid,
      promptId: 'prompt-mcp-retry',
      callId: 'call-mcp-retry',
      argsDigest: `sha256:${'a'.repeat(64)}`,
    };
    const invoke = vi
      .spyOn(mcp, 'invokeTool')
      .mockRejectedValueOnce(new Error('transient pre-registration failure'))
      .mockResolvedValueOnce({
        operationId: reference.callId,
        state: 'settled',
        response: { isError: false, content: [] },
      } as never);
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
    try {
      const input = mcpInvokeInput(reference);
      await expect(
        executor.execute(reference, 'managed_mcp_call', input),
      ).rejects.toThrow('transient pre-registration failure');
      await expect(
        executor.execute(reference, 'managed_mcp_call', input),
      ).resolves.toMatchObject({ executionStatus: 'success' });
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      await executor.close();
      await mcp.close();
    }
  });

  it('keeps an mcpCalls record fail-closed when the first invoke outcome is unknown', async () => {
    const ws = createWorkspace();
    const sid = 'mcp-unknown-session';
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
    const reference = {
      sessionId: sid,
      promptId: 'prompt-mcp-unknown',
      callId: 'call-mcp-unknown',
      argsDigest: `sha256:${'e'.repeat(64)}`,
    };
    const invoke = vi
      .spyOn(mcp, 'invokeTool')
      .mockRejectedValue(new ManagedMcpToolUnknownError('outcome unknown'));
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
    try {
      const input = mcpInvokeInput(reference);
      await expect(
        executor.execute(reference, 'managed_mcp_call', input),
      ).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
      await expect(
        executor.execute(reference, 'managed_mcp_call', input),
      ).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      await executor.close();
      await mcp.close();
    }
  });

  it.each(['lazy', 'eager'] as const)(
    'settles a v2 call as cancelled when cancel arrives while resolveTools is pending (%s)',
    async (mode) => {
      const ws = createWorkspace();
      const sid = `pending-v2-resolve-${mode}`;
      sessionIds.push(sid);
      const probe = path.join(ws, 'probe.txt');
      writeFileSync(probe, 'probe\n');
      const baseSet = createLazyManagedToolSet(ws, sid);
      let toolSet: ManagedToolSet = baseSet;
      if (mode === 'eager') {
        const { resolveTool: _resolveTool, ...eager } = baseSet;
        toolSet = {
          ...eager,
          tools: new Map([
            [
              ToolNames.READ_FILE,
              (await baseSet.resolveTool!(ToolNames.READ_FILE))!,
            ],
          ]),
        };
      }
      const entered = deferred();
      const gate = deferred();
      const executor = new ManagedToolExecutor(async () => {
        entered.resolve();
        await gate.promise;
        return toolSet;
      });
      const reference = {
        sessionId: sid,
        promptId: `prompt-pending-v2-${mode}`,
        callId: `call-pending-v2-${mode}`,
        argsDigest: `sha256:${'c'.repeat(64)}`,
      };
      const pending = executor.execute(reference, ToolNames.READ_FILE, {
        file_path: probe,
      });
      await entered.promise;
      expect(executor.cancel(reference)).toBeNull();
      gate.resolve();
      await expect(pending).resolves.toMatchObject({
        executionStatus: 'cancelled',
      });
      expect(executor.status(reference)).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'cancelled' },
      });
    },
  );

  it.each(['lazy', 'eager'] as const)(
    'settles a v3 call as not_started when cancelV3 arrives while resolveTools is pending (%s)',
    async (mode) => {
      const ws = createWorkspace();
      const sid = `pending-v3-resolve-${mode}`;
      sessionIds.push(sid);
      const baseSet = createLazyManagedToolSet(ws, sid);
      let toolSet: ManagedToolSet = baseSet;
      if (mode === 'eager') {
        const { resolveTool: _resolveTool, ...eager } = baseSet;
        toolSet = {
          ...eager,
          tools: new Map([
            [ToolNames.SHELL, (await baseSet.resolveTool!(ToolNames.SHELL))!],
          ]),
        };
      }
      const entered = deferred();
      const gate = deferred();
      const prepare = vi.fn(async () => {
        throw new Error(
          'capture preparation must not start after cancellation',
        );
      });
      const executor = new ManagedToolExecutor(
        async () => {
          entered.resolve();
          await gate.promise;
          return toolSet;
        },
        { prepare } as never,
      );
      const input = { command: 'echo pending-v3' };
      const reference = {
        sessionId: sid,
        promptId: `prompt-pending-v3-${mode}`,
        callId: `call-pending-v3-${mode}`,
        argsDigest: managedToolDigest(input),
      };
      const pending = executor.executeV3({
        reference,
        capture: {
          tenantId: 'tenant',
          sessionId: sid,
          turnId: reference.promptId,
          executionCallId: `exec-pending-v3-${mode}`,
          bindingGeneration: '1',
          capturePolicy: 'complete_required',
        },
        toolName: ToolNames.SHELL,
        input,
      });
      await entered.promise;
      expect(executor.cancelV3(reference)).toEqual({ state: 'unknown' });
      gate.resolve();
      await expect(pending).resolves.toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started' },
      });
      expect(prepare).not.toHaveBeenCalled();
    },
  );

  it.each(['resolveTools', 'resolveTool'] as const)(
    'joins a concurrent V3 retry after a cancelled resolve instead of overwriting it (%s)',
    async (mode) => {
      const ws = createWorkspace();
      const sid = `pending-v3-race-${mode}`;
      sessionIds.push(sid);
      const baseSet = createLazyManagedToolSet(ws, sid);
      let runs = 0;
      const entered = deferred();
      const gate = deferred();
      const toolSet: ManagedToolSet = {
        ...baseSet,
        runShell: async () => {
          runs += 1;
          return { llmContent: 'ok', returnDisplay: 'ok' } as never;
        },
        ...(mode === 'resolveTool'
          ? {
              resolveTool: async (name: string) => {
                entered.resolve();
                await gate.promise;
                return baseSet.resolveTool!(name);
              },
            }
          : {}),
      };
      const discardStarted = deferred();
      const discardGate = deferred();
      const discardWorkerRun = vi.fn(async () => {
        discardStarted.resolve();
        await discardGate.promise;
      });
      const releaseExecution = vi.fn();
      const prepare = vi.fn(async () => {
        throw new Error(
          'capture preparation must not start after cancellation',
        );
      });
      const executor = new ManagedToolExecutor(
        async () => {
          if (mode === 'resolveTools') {
            entered.resolve();
            await gate.promise;
          }
          return toolSet;
        },
        { prepare, discardWorkerRun, releaseExecution } as never,
      );
      const input = { command: 'echo race' };
      const reference = {
        sessionId: sid,
        promptId: `prompt-v3-race-${mode}`,
        callId: `call-v3-race-${mode}`,
        argsDigest: managedToolDigest(input),
      };
      const request = {
        reference,
        capture: {
          tenantId: 'tenant',
          sessionId: sid,
          turnId: reference.promptId,
          executionCallId: `exec-v3-race-${mode}`,
          bindingGeneration: '1',
          capturePolicy: 'complete_required' as const,
        },
        toolName: ToolNames.SHELL,
        input,
      };
      const first = executor.executeV3(request);
      await entered.promise;
      expect(executor.cancelV3(reference)).toEqual({ state: 'unknown' });
      gate.resolve();
      await discardStarted.promise;
      const second = await executor.executeV3(request);
      expect(second).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started' },
      });
      expect(runs).toBe(0);
      expect(prepare).not.toHaveBeenCalled();
      discardGate.resolve();
      await expect(first).resolves.toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started' },
      });
      expect(executor.statusV3(reference)).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started' },
      });
      expect(runs).toBe(0);
      expect(discardWorkerRun).toHaveBeenCalledTimes(1);
      expect(releaseExecution).toHaveBeenCalledTimes(1);
      await executor.close();
    },
  );

  it('settles an MCP call as cancelled when cancel arrives while resolveTools is pending', async () => {
    const ws = createWorkspace();
    const sid = 'pending-mcp-cancel';
    sessionIds.push(sid);
    const baseSet = createLazyManagedToolSet(ws, sid);
    const entered = deferred();
    const gate = deferred();
    const invokeTool = vi.fn();
    const mcp = {
      invokeTool,
      toolStatus: vi.fn(() => ({
        operationId: 'call-mcp-pending-cancel',
        state: 'outcome_unknown',
      })),
      cancelTool: vi.fn(),
      close: vi.fn(async () => {}),
    };
    const executor = new ManagedToolExecutor(
      async () => {
        entered.resolve();
        await gate.promise;
        return baseSet;
      },
      undefined,
      mcp as never,
    );
    const reference = {
      sessionId: sid,
      promptId: 'prompt-mcp-pending-cancel',
      callId: 'call-mcp-pending-cancel',
      argsDigest: `sha256:${'e'.repeat(64)}`,
    };
    const input = mcpInvokeInput(reference);
    const pending = executor.execute(reference, 'managed_mcp_call', input);
    await entered.promise;
    expect(executor.cancel(reference)).toBeNull();
    gate.resolve();
    await expect(pending).resolves.toEqual({
      executionStatus: 'cancelled',
      responseParts: [],
    });
    expect(invokeTool).not.toHaveBeenCalled();
    expect(executor.status(reference)).toEqual({
      state: 'settled',
      lastSequence: 1,
      result: { executionStatus: 'cancelled', responseParts: [] },
    });
    await expect(
      executor.execute(reference, 'managed_mcp_call', input),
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
    const reference = (callId: string) => ({
      sessionId: sid,
      promptId: 'prompt-warm-v2',
      callId,
      argsDigest: `sha256:${'a'.repeat(64)}`,
    });
    const first = await executor.execute(
      reference('call-warm-1'),
      ToolNames.READ_FILE,
      { file_path: probe },
    );
    expect(first.executionStatus).toBe('success');
    expect(revalidate).toHaveBeenCalledTimes(1);
    const second = await executor.execute(
      reference('call-warm-2'),
      ToolNames.READ_FILE,
      { file_path: probe },
    );
    expect(second.executionStatus).toBe('success');
    expect(revalidate).toHaveBeenCalledTimes(1);
    await executor.close();
  });

  it('awaits capture release when a V3 call is cancelled after capture preparation', async () => {
    const ws = createWorkspace();
    const sid = 'pending-v3-post-prepare';
    sessionIds.push(sid);
    const baseSet = createLazyManagedToolSet(ws, sid);
    let revalidations = 0;
    const entered = deferred();
    const revalidateGate = deferred();
    const discardStarted = deferred();
    const discardGate = deferred();
    const discardWorkerRun = vi.fn(async () => {
      discardStarted.resolve();
      await discardGate.promise;
    });
    const releaseExecution = vi.fn();
    const prepare = vi.fn(async () => ({
      identity: {} as never,
      sink: { identity: {} } as never,
    }));
    const executor = new ManagedToolExecutor(
      async () => ({
        ...baseSet,
        revalidate: async () => {
          revalidations += 1;
          if (revalidations === 2) {
            entered.resolve();
            await revalidateGate.promise;
          }
          return true;
        },
      }),
      { prepare, discardWorkerRun, releaseExecution } as never,
    );
    const input = { command: 'echo post-prepare-cancel' };
    const reference = {
      sessionId: sid,
      promptId: 'prompt-v3-post-prepare',
      callId: 'call-v3-post-prepare',
      argsDigest: managedToolDigest(input),
    };
    const executionCallId = 'exec-v3-post-prepare';
    const pending = executor.executeV3({
      reference,
      capture: {
        tenantId: 'tenant',
        sessionId: sid,
        turnId: reference.promptId,
        executionCallId,
        bindingGeneration: '1',
        capturePolicy: 'complete_required',
      },
      toolName: ToolNames.SHELL,
      input,
    });
    await entered.promise;
    expect(executor.cancelV3(reference)).toEqual({ state: 'unknown' });
    revalidateGate.resolve();
    await discardStarted.promise;
    let resolved = false;
    void pending.then(() => {
      resolved = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(resolved).toBe(false);
    discardGate.resolve();
    await expect(pending).resolves.toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
      },
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(discardWorkerRun).toHaveBeenCalledWith(executionCallId);
    expect(releaseExecution).toHaveBeenCalledWith(executionCallId);
    await executor.close();
  });
});
