/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import { createLazyManagedMcpRuntime } from './managed-mcp-lazy.js';
import { registerLazyManagedRuntimeProviderRoute } from './managed-runtime-provider-lazy.js';
import { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import { MANAGED_RUNTIME_PROVIDER_ROUTE } from './managed-runtime-route-definitions.js';

const gates = vi.hoisted(() => {
  const makeGate = () => {
    let release!: () => void;
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { opened, release };
  };
  return {
    provider: makeGate(),
    mcp: makeGate(),
    mcpCalls: { invoke: 0, cancel: 0 },
    providerHandler: undefined as ((body: unknown) => void) | undefined,
  };
});

vi.mock('./managed-runtime-provider-worker.js', async () => {
  await gates.provider.opened;
  return {
    ManagedRuntimeProviderWorker: class {
      hasActiveSession() {
        return false;
      }
      getDrainInspection() {
        return { pendingInvocations: 0, hasActivity: false };
      }
      async close() {}
    },
    handleManagedRuntimeProviderRequest: async (
      _provider: unknown,
      req: { body: unknown },
      res: {
        status: (code: number) => { json: (body: unknown) => void };
      },
    ) => {
      gates.providerHandler?.(req.body);
      res.status(200).json({ ok: true, body: req.body });
    },
  };
});

vi.mock('./managed-mcp-runtime.js', async () => {
  await gates.mcp.opened;
  return {
    loadManagedMcpManifest: () => ({ version: 1, servers: [] }),
    ManagedMcpRuntime: class {
      sealAdmission() {}
      close() {
        return Promise.resolve();
      }
      setFileHistoryActive() {}
      getDrainInspection() {
        return { pendingStarts: 0, pendingInvocations: 0, hasActivity: false };
      }
      hasPendingWork() {
        return false;
      }
      hasHolds() {
        return false;
      }
      hasUnsettledExtensionOperations() {
        return false;
      }
      publishedDefinitions() {
        return [];
      }
      drainSession() {
        return Promise.resolve();
      }
      control() {
        return Promise.resolve({ operationId: 'op', state: 'settled' });
      }
      invokeTool(_runtimeSessionId: string, input: { operationId: string }) {
        gates.mcpCalls.invoke++;
        return Promise.resolve({
          operationId: input.operationId,
          state: 'settled',
        });
      }
      toolStatus() {
        return { operationId: 'inv-1', state: 'settled' };
      }
      cancelTool() {
        gates.mcpCalls.cancel++;
      }
    },
  };
});

const boot: ManagedContextBoot = {
  type: 'boot',
  version: 2,
  managedContext: 'managed-context/1',
  token: 'secret',
  runtimeInstanceId: 'rt-1',
  runtimeIncarnation: 'inc-1',
  leaseId: 'lease-1',
  epoch: 1,
  provisionRequestId: 'prov-1',
  tenantId: 'tenant-1',
  workspaceId: 'ws-1',
  workspaceGeneration: '1',
  storageId: 'storage-1',
  mountRoot: '/tmp',
  capabilityDigest: `sha256:${'a'.repeat(64)}`,
  isolationClass: 'workspace',
};

const invokeInput = {
  kind: 'mcp-invoke',
  sessionKey: {
    tenantId: boot.tenantId,
    workspaceId: boot.workspaceId,
    sessionId: 'logical-s1',
  },
  operationId: 'inv-1',
  serverId: 'srv-1',
  serverRevision: 1,
  configRevision: 1,
  connectionGeneration: 1,
  catalogRevision: 1,
  request: { kind: 'tool_call', name: 'ping', arguments: {} },
  grant: {
    sessionKey: {
      tenantId: boot.tenantId,
      workspaceId: boot.workspaceId,
      sessionId: 'logical-s1',
    },
    operationId: 'inv-1',
    domain: 'mcp_configuration',
    operationRevision: 1,
    ownerId: 'harness-a',
    workspaceGeneration: '1',
    leaseDurationMs: 300_000,
    expiresAt: Date.now() + 300_000,
    resourceScope: {
      recordRef: {
        resourceId: 'record-a',
        kind: 'managed-mcp_configuration',
        schemaVersion: 1,
        byteLength: 1,
        digest: 'b'.repeat(64),
      },
      phases: ['invoke'],
    },
  },
};

const servers: Server[] = [];

afterEach(async () => {
  gates.provider.release();
  gates.mcp.release();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  gates.mcpCalls.invoke = 0;
  gates.mcpCalls.cancel = 0;
  gates.providerHandler = undefined;
  vi.clearAllMocks();
});

describe('lazy runtime proxy load-window fences', () => {
  it('treats a provider Session as active while its first module load is pending', async () => {
    const executor = new ManagedToolExecutor(async () => {
      throw new Error('unused');
    }, undefined);
    const app = express();
    registerLazyManagedRuntimeProviderRoute(app, boot, executor, async () => ({
      directory: '/tmp',
      workspaceRoot: '/tmp',
      preapproved: true,
    }));
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const request = fetch(
      `http://127.0.0.1:${port}${MANAGED_RUNTIME_PROVIDER_ROUTE.path}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${boot.token}`,
          'cache-control': 'no-store',
          'x-qwen-managed-lease-id': boot.leaseId,
          'x-qwen-managed-lease-epoch': String(boot.epoch),
        },
        body: JSON.stringify({
          protocolVersion: 1,
          providerProtocol: 'managed-runtime-provider/1',
          session: {
            harnessSessionId: 'harness-1',
            runtimeSessionId: 'runtime-s1',
            turnKind: 'bootstrap',
          },
          operation: { kind: 'acquire' },
        }),
      },
    );
    try {
      await vi.waitFor(() =>
        expect(executor.hasActiveSession('runtime-s1')).toBe(true),
      );
      expect(() => executor.closeSessionAdmission('runtime-s1')).toThrowError(
        expect.objectContaining({ code: 'managed_runtime_owner_hold_pending' }),
      );
      gates.provider.release();
      const response = await request;
      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(executor.hasActiveSession('runtime-s1')).toBe(false),
      );
    } finally {
      gates.provider.release();
      await executor.close();
    }
  });

  it('does not fence a release during its own first provider load', async () => {
    gates.provider.release();
    const executor = new ManagedToolExecutor(async () => {
      throw new Error('unused');
    }, undefined);
    gates.providerHandler = (body) => {
      const runtimeSessionId = (
        body as { session: { runtimeSessionId: string } }
      ).session.runtimeSessionId;
      executor.closeSessionAdmission(runtimeSessionId);
    };
    const app = express();
    registerLazyManagedRuntimeProviderRoute(app, boot, executor, async () => ({
      directory: '/tmp',
      workspaceRoot: '/tmp',
      preapproved: true,
    }));
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const response = await fetch(
      `http://127.0.0.1:${port}${MANAGED_RUNTIME_PROVIDER_ROUTE.path}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${boot.token}`,
          'cache-control': 'no-store',
          'x-qwen-managed-lease-id': boot.leaseId,
          'x-qwen-managed-lease-epoch': String(boot.epoch),
        },
        body: JSON.stringify({
          protocolVersion: 1,
          providerProtocol: 'managed-runtime-provider/1',
          session: {
            harnessSessionId: 'harness-2',
            runtimeSessionId: 'runtime-s-release',
            turnKind: 'bootstrap',
          },
          operation: { kind: 'release' },
        }),
      },
    );
    try {
      expect(response.status).toBe(200);
      expect(executor.hasActiveSession('runtime-s-release')).toBe(false);
    } finally {
      await executor.close();
    }
  });

  it('drops a cancel during MCP first load without replaying it after loading', async () => {
    const mcp = createLazyManagedMcpRuntime(boot, async () => undefined, {});
    const invokePromise = mcp.invokeTool('runtime-s1', invokeInput);
    const statusInput = {
      kind: 'mcp-status',
      sessionKey: invokeInput.sessionKey,
      operationId: 'lookup',
      targetOperationId: 'inv-1',
    };
    expect(mcp.getDrainInspection()).toEqual({
      pendingStarts: 0,
      pendingInvocations: 1,
      hasActivity: true,
    });
    expect(mcp.toolStatus('runtime-s1', statusInput)).toEqual({
      operationId: 'lookup',
      state: 'outcome_unknown',
    });
    expect(() => mcp.cancelTool('runtime-s1', invokeInput)).not.toThrow();
    gates.mcp.release();
    const result = await invokePromise;
    expect(result).toMatchObject({ operationId: 'inv-1', state: 'settled' });
    expect(gates.mcpCalls).toEqual({ invoke: 1, cancel: 0 });
    mcp.cancelTool('runtime-s1', invokeInput);
    expect(gates.mcpCalls.cancel).toBe(1);
    expect(mcp.getDrainInspection().pendingInvocations).toBe(0);
    await mcp.close();
  });
});
