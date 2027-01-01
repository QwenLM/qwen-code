/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedLocalPersonalWorker } from './managed-local-personal-worker.js';
import {
  openManagedLocalState,
  readManagedLocalStateFile,
  validateManagedLocalState,
} from './managed-local-state.js';
import { resolveManagedLocalWorkerGatewayConfig } from './managed-local-worker-gateway.js';

describe.skipIf(process.platform === 'win32')(
  'bundled gateway migration',
  () => {
    let directory: string;
    let worker: ManagedLocalPersonalWorker;
    const origin = (port: number) => `http://127.0.0.1:${port}`;

    beforeEach(async () => {
      directory = await mkdtemp(path.join(os.tmpdir(), 'gateway-migration-'));
      worker = new ManagedLocalPersonalWorker(directory, 'unused', {});
    });

    afterEach(async () => {
      await worker.close();
      await rm(directory, { recursive: true, force: true });
    });

    async function seedWorker(serverUrl: string) {
      const home = path.join(directory, 'personal-worker');
      await mkdir(home, { mode: 0o700 });
      await writeFile(
        path.join(home, 'config.json'),
        JSON.stringify({
          version: 1,
          serverUrl,
          nodeId: 'node',
          deviceToken: 'test',
          displayName: 'test',
          allowedRoots: [directory],
          allowShell: false,
        }),
        { mode: 0o600 },
      );
      await writeFile(path.join(home, 'enabled'), '');
    }

    async function restart(env: NodeJS.ProcessEnv = {}, frontDoorPort = 0) {
      const input = { dataDirectory: directory, defaultEnabled: true };
      const config = resolveManagedLocalWorkerGatewayConfig(input, env);
      if (config.mode !== 'spawn') throw new Error('expected bundled gateway');
      const { publicPort, providerPort, proxyPort } = config;
      const local = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort, providerPort, proxyPort },
        frontDoorPort,
      });
      try {
        const actual = resolveManagedLocalWorkerGatewayConfig(
          { ...input, defaultPorts: local.state.workerGatewayPorts },
          env,
        );
        if (actual.mode !== 'spawn')
          throw new Error('expected bundled gateway');
        await local.syncBundledGateway(actual.publicUrl, worker);
        return actual.publicUrl;
      } finally {
        await local.release();
      }
    }

    it('only accepts canonical bundled loopback origins in saved transitions', async () => {
      const current = await restart();
      const state = await readManagedLocalStateFile(directory);
      for (const previousOrigin of [
        'http://example.org:54321',
        'http://127.0.0.1:0',
        current + '/path',
      ]) {
        expect(() =>
          validateManagedLocalState({
            ...state,
            bundledGateway: { origin: current, previousOrigin },
          }),
        ).toThrow('Invalid local state');
      }
    });

    it('recovers a port change persisted before startup failed, including older port-only state', async () => {
      const initial = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      });
      await initial.release();
      const port = initial.state.workerGatewayPorts!.publicPort!;
      await seedWorker(origin(port));
      const logs = path.join(directory, 'logs');
      await rename(logs, logs + '.bak');
      await writeFile(logs, '');
      await expect(restart({}, port)).rejects.toMatchObject({ code: 'EEXIST' });
      const next = (await readManagedLocalStateFile(directory))!
        .workerGatewayPorts!.publicPort!;
      expect(next).not.toBe(port);
      await rm(logs);
      await rename(logs + '.bak', logs);
      const current = await restart({}, port);
      expect(current).not.toBe(origin(port));
      expect(await worker.status()).toMatchObject({
        serverUrl: current,
        enabled: true,
      });
    });

    it('follows a pinned public port, explicit defaults and automatic ports in both directions', async () => {
      const first = await restart();
      await seedWorker(first);
      for (const [env, expected] of [
        [
          { QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18780' },
          origin(18780),
        ],
        [{ QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true' }, origin(8780)],
        [{}, first],
      ] as const) {
        expect(await restart(env)).toBe(expected);
        expect((await worker.status()).serverUrl).toBe(expected);
      }
    });

    it.each(['before', 'after'])(
      'recovers an interruption %s the configuration rename',
      async (when) => {
        const first = await restart();
        await seedWorker(first);
        const repoint = worker.repointBundledGateway.bind(worker);
        vi.spyOn(worker, 'repointBundledGateway').mockImplementationOnce(
          async (...args) => {
            if (when === 'after') await repoint(...args);
            throw new Error('interrupted');
          },
        );
        const pinned = {
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18780',
        };
        await expect(restart(pinned)).rejects.toThrow('interrupted');
        expect((await worker.status()).serverUrl).toBe(
          when === 'after' ? origin(18780) : first,
        );
        const target = await restart({
          QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18781',
        });
        expect((await worker.status()).serverUrl).toBe(target);
        expect(
          (await readManagedLocalStateFile(directory))!.bundledGateway,
        ).toEqual({ origin: target });
      },
    );

    it('retargets a pairing saved before the state recorded a bundled origin', async () => {
      const seeded = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      });
      await seeded.release();
      const stalePort = seeded.state.workerGatewayPorts!.publicPort!;
      // Model an upgrade from a deployment that pinned the port and therefore
      // never recorded a bundled origin.
      const legacy = { ...(await readManagedLocalStateFile(directory))! };
      delete legacy.bundledGateway;
      delete legacy.workerGatewayPorts;
      await writeFile(
        path.join(directory, 'state.json'),
        JSON.stringify(legacy),
      );
      await seedWorker(origin(stalePort));
      const current = await restart();
      expect(current).not.toBe(origin(stalePort));
      expect(await worker.status()).toMatchObject({
        serverUrl: current,
        enabled: true,
      });
      expect(
        (await readManagedLocalStateFile(directory))!.bundledGateway,
      ).toEqual({ origin: current });
    });

    it('refuses to auto-resume a loopback pairing that is not the active origin', async () => {
      await seedWorker(origin(54321));
      await worker.resume([], origin(54322));
      expect(await worker.status()).toMatchObject({
        serverUrl: origin(54321),
        running: false,
      });
    });

    it('pauses recorded bundled pairings when no gateway is active without blocking other loopback gateways', async () => {
      await seedWorker(origin(54321));
      await worker.resume([origin(54321)], null);
      expect(await worker.status()).toMatchObject({
        serverUrl: origin(54321),
        running: false,
      });
      await worker.resume([origin(54999)], null);
      expect(await worker.status()).toMatchObject({
        serverUrl: origin(54321),
        running: true,
      });
    });

    it('recovers the pairing when a reallocated port was persisted before startup aborted', async () => {
      const first = await restart();
      await seedWorker(first);
      const busy = createServer();
      await new Promise<void>((resolve, reject) =>
        busy
          .once('error', reject)
          .listen(Number(new URL(first).port), '127.0.0.1', resolve),
      );
      try {
        const aborted = await openManagedLocalState(directory, {
          gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
        });
        const next = aborted.state.workerGatewayPorts!.publicPort!;
        expect(origin(next)).not.toBe(first);
        // Persisted the new port but never reached syncBundledGateway.
        await aborted.release();
        await new Promise<void>((resolve) => busy.close(() => resolve()));
        const current = await restart();
        expect(current).toBe(origin(next));
        expect(await worker.status()).toMatchObject({
          serverUrl: current,
          enabled: true,
        });
      } finally {
        if (busy.listening) {
          await new Promise<void>((resolve) => busy.close(() => resolve()));
        }
      }
    });
  },
);
