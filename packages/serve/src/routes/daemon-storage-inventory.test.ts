/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonStorageInventory } from '../daemon-storage-inventory.js';
import { tagListener } from '../local-control/listener-identity.js';
import { registerDaemonStorageInventoryRoute } from './daemon-storage-inventory.js';

function makeInventory(): DaemonStorageInventory {
  return {
    generatedAt: '2026-12-17T00:00:00.000Z',
    truncated: false,
    qwenHome: '/tmp/qwen-home',
    topLevelDirs: [],
    worktrees: [],
    largeTranscripts: [],
    backups: [],
    reclaimableSummary: {
      totalWorktreeBytes: 0,
      reclaimableWorktreeBytes: 0,
      inUseWorktreeBytes: 0,
      worktreeCount: 0,
      inUseWorktreeCount: 0,
      topLevelDirsBytes: 0,
      largeTranscriptsBytes: 0,
      backupBytes: 0,
    },
  };
}

describe('registerDaemonStorageInventoryRoute', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
  });

  async function startApp(opts: {
    runtimeToken?: string;
    listenerKind?: 'primary' | 'local-control' | 'remote-access';
    collectInventory?: (options: {
      topN: number;
      maxDurationMs: number;
      signal: AbortSignal;
    }) => Promise<DaemonStorageInventory>;
  }) {
    const app = express();
    const collectInventory =
      opts.collectInventory ?? vi.fn(async () => makeInventory());
    registerDaemonStorageInventoryRoute(app, {
      runtimeToken: opts.runtimeToken,
      collectInventory,
    });
    const server = http.createServer(app);
    if (opts.listenerKind) {
      tagListener(server, { kind: opts.listenerKind });
    }
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, collectInventory };
  }

  it('returns the inventory with defaults and explicit bounded query values', async () => {
    const { url, collectInventory } = await startApp({});

    const defaultRes = await fetch(`${url}/daemon/storage/inventory`);
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.headers.get('cache-control')).toBe('no-store');
    expect(await defaultRes.json()).toEqual(makeInventory());
    expect(collectInventory).toHaveBeenCalledWith(
      expect.objectContaining({
        topN: 10,
        maxDurationMs: 3_000,
        signal: expect.any(AbortSignal),
      }),
    );

    const explicitRes = await fetch(
      `${url}/daemon/storage/inventory?topN=4&maxDurationMs=750`,
    );
    expect(explicitRes.status).toBe(200);
    expect(collectInventory).toHaveBeenLastCalledWith(
      expect.objectContaining({
        topN: 4,
        maxDurationMs: 750,
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('validates topN and maxDurationMs and rejects unknown parameters', async () => {
    const { url, collectInventory } = await startApp({});
    for (const query of [
      'topN=0',
      'topN=abc',
      'topN=-1',
      'topN=1.5',
      'topN=101',
      'maxDurationMs=0',
      'maxDurationMs=abc',
      'maxDurationMs=60001',
      'unknown=1',
      'topN=1&topN=2',
    ]) {
      const res = await fetch(`${url}/daemon/storage/inventory?${query}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'invalid_storage_inventory_query',
      });
    }
    expect(collectInventory).not.toHaveBeenCalled();
  });

  it('restricts the route to the primary listener', async () => {
    const { url, collectInventory } = await startApp({
      listenerKind: 'local-control',
    });
    const res = await fetch(`${url}/daemon/storage/inventory`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'storage_inventory_connection_unsupported',
    });
    expect(collectInventory).not.toHaveBeenCalled();
  });

  it('enforces the runtime credential when a runtime token is configured', async () => {
    const token = 't'.repeat(32);
    const { url, collectInventory } = await startApp({ runtimeToken: token });

    const missing = await fetch(`${url}/daemon/storage/inventory`);
    expect(missing.status).toBe(403);
    expect(await missing.json()).toMatchObject({
      code: 'storage_inventory_connection_unsupported',
    });

    const wrong = await fetch(`${url}/daemon/storage/inventory`, {
      headers: { authorization: `Bearer ${'w'.repeat(32)}` },
    });
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toMatchObject({
      code: 'storage_inventory_connection_unsupported',
    });

    const ok = await fetch(`${url}/daemon/storage/inventory`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(makeInventory());
    expect(collectInventory).toHaveBeenCalledTimes(1);
  });

  it('returns 500 when the inventory collector throws', async () => {
    const { url } = await startApp({
      collectInventory: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const res = await fetch(`${url}/daemon/storage/inventory`);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Daemon storage inventory failed',
      code: 'daemon_storage_inventory_failed',
    });
  });

  it('aborts the scan signal cleanly when the client disconnects mid-request', async () => {
    let observedAborted = false;
    let markStarted!: () => void;
    const collectorStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const { url } = await startApp({
      collectInventory: vi.fn(
        ({ signal }) =>
          new Promise<DaemonStorageInventory>((resolve) => {
            signal.addEventListener('abort', () => {
              observedAborted = true;
              resolve(makeInventory());
            });
            markStarted();
          }),
      ),
    });

    const controller = new AbortController();
    const pending = fetch(`${url}/daemon/storage/inventory`, {
      signal: controller.signal,
    }).catch(() => undefined);
    await collectorStarted;
    controller.abort();
    await pending;
    await vi.waitFor(() => {
      expect(observedAborted).toBe(true);
    });
  });
});
