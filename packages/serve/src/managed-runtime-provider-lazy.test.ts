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
import { registerLazyManagedRuntimeProviderRoute } from './managed-runtime-provider-lazy.js';
import { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import { MANAGED_RUNTIME_PROVIDER_ROUTE } from './managed-runtime-route-definitions.js';

const state = vi.hoisted(() => ({
  failuresRemaining: 1,
  attempts: 0,
  handled: [] as unknown[],
}));

vi.mock('./managed-runtime-provider-worker.js', async () => {
  state.attempts++;
  if (state.failuresRemaining > 0) {
    state.failuresRemaining--;
    throw new Error('transient provider module failure');
  }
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
      state.handled.push(req.body);
      res.status(200).json({ ok: true });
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

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

describe('lazy provider transient load failure', () => {
  it('releases the acquire fence and retries after first module load rejects', async () => {
    state.failuresRemaining = 1;
    state.attempts = 0;
    state.handled.length = 0;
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
    const url = `http://127.0.0.1:${port}${MANAGED_RUNTIME_PROVIDER_ROUTE.path}`;
    const acquire = () =>
      fetch(url, {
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
            harnessSessionId: 'harness-failure',
            runtimeSessionId: 'runtime-failure',
            turnKind: 'bootstrap',
          },
          operation: { kind: 'acquire' },
        }),
      });
    try {
      const failed = await acquire();
      expect(failed.status).toBe(409);
      expect(await failed.json()).toMatchObject({
        code: 'managed_runtime_provider_operation_failed',
      });
      expect(state.failuresRemaining).toBe(0);
      expect(state.attempts).toBe(1);
      expect(executor.hasActiveSession('runtime-failure')).toBe(false);
      expect(() =>
        executor.closeSessionAdmission('runtime-failure'),
      ).not.toThrow();

      const retried = await acquire();
      expect(retried.status).toBe(200);
      expect(state.attempts).toBe(2);
      expect(state.handled).toHaveLength(1);
    } finally {
      await executor.close();
    }
  });
});
