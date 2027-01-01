/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ManagedExternalPublication,
  ManagedRuntimeBusyError,
} from './managed-external-publication.js';
import type { ManagedExternalContextBoot } from './managed-external-storage.js';
import { createManagedRuntimeHttpApp } from './managed-runtime-http.js';
import type { ManagedToolExecutor } from './managed-runtime-tool-executor.js';

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true });
  }
});

function makeBoot(mountRoot: string): ManagedExternalContextBoot {
  return {
    type: 'boot',
    version: 2,
    managedContext: 'managed-context/1',
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    workspaceGeneration: '1',
    storageId: 'workspace-1',
    mountRoot,
    capabilityDigest:
      'sha256:3c5d6034815a24441f8ba119e7f6f81baa09686d4bbfd7bbf3ce75837be2f840',
    isolationClass: 'session',
    runtimeInstanceId: 'rt-1',
    runtimeIncarnation: 'inc-1',
    leaseId: 'lease-1',
    epoch: 1,
    token: 'tok-secret',
    provisionRequestId: 'prov-1',
    storage: {
      kind: 'external',
      physicalKey: 'pk-1',
      aliasPath: mountRoot,
      mountRoot,
      registrationRevision: 3,
    },
  };
}

describe('ManagedExternalPublication active-terminal fail-closed guard', () => {
  it('rejects stopDrained with 409 managed_runtime_busy without sealing or interrupting active terminals, then succeeds once terminals close', async () => {
    const dir = await mkdtemp(
      path.join(os.tmpdir(), 'qwen-ext-pub-terminal-busy-'),
    );
    tempDirs.push(dir);
    const boot = makeBoot(dir);

    const publication = new ManagedExternalPublication(dir, boot);
    let active = true;
    const sealTerminalAdmission = vi.fn();
    publication.attachTerminals({
      hasActiveTerminals: () => active,
      sealAdmission: sealTerminalAdmission,
    });

    const sealExecutorAdmission = vi.fn();
    const retireSsh = vi.fn(async () => undefined);
    const executor = {
      sealAdmission: sealExecutorAdmission,
      retireSsh,
    } as unknown as ManagedToolExecutor;

    const app = createManagedRuntimeHttpApp();
    publication.register(app, executor);
    const server = createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const stopUrl = `http://127.0.0.1:${port}/internal/managed-runtime/v2/publication:stop-drained`;
    const headers = {
      Authorization: `Bearer ${boot.token}`,
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
      'X-Qwen-Managed-Lease-Id': boot.leaseId,
      'X-Qwen-Managed-Lease-Epoch': String(boot.epoch),
      'X-Qwen-Managed-Runtime-Incarnation': boot.runtimeIncarnation,
      'X-Qwen-Managed-Storage-Revision': String(
        boot.storage.registrationRevision,
      ),
    };

    // Change state before the serialized callback can run, in both directions.
    const busyOnEntry = publication.stopDrained(executor);
    active = false;
    await expect(busyOnEntry).rejects.toBeInstanceOf(ManagedRuntimeBusyError);

    const busyWhileQueued = publication.stopDrained(executor);
    active = true;
    await expect(busyWhileQueued).rejects.toBeInstanceOf(
      ManagedRuntimeBusyError,
    );
    expect(sealExecutorAdmission).not.toHaveBeenCalled();
    expect(sealTerminalAdmission).not.toHaveBeenCalled();
    expect(retireSsh).not.toHaveBeenCalled();

    // HTTP route maps ManagedRuntimeBusyError to 409 managed_runtime_busy with Cache-Control: no-store.
    const busyRes = await fetch(stopUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ protocolVersion: 2, channel: 'all' }),
    });
    expect(busyRes.status).toBe(409);
    expect(busyRes.headers.get('cache-control')).toBe('no-store');
    expect(await busyRes.json()).toMatchObject({
      code: 'managed_runtime_busy',
    });
    expect(sealExecutorAdmission).not.toHaveBeenCalled();
    expect(sealTerminalAdmission).not.toHaveBeenCalled();
    expect(retireSsh).not.toHaveBeenCalled();

    // Once active terminals drop to 0, stopDrained seals terminals & executor and succeeds.
    active = false;
    const drainedRes = await fetch(stopUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ protocolVersion: 2, channel: 'all' }),
    });
    expect(drainedRes.status).toBe(200);
    const body = (await drainedRes.json()) as Record<string, unknown>;
    expect(body['protocolVersion']).toBe(2);
    expect(body['state']).toBe('drained');
    expect(body['receipts']).toEqual([]);
    expect(sealTerminalAdmission).toHaveBeenCalledTimes(1);
    expect(sealExecutorAdmission).toHaveBeenCalledTimes(1);
    expect(retireSsh).toHaveBeenCalledTimes(1);

    await publication.close();
  });
});
