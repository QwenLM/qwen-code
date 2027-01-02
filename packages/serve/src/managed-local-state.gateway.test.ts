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
    let stubDir: string;
    let worker: ManagedLocalPersonalWorker;
    const origin = (port: number) => `http://127.0.0.1:${port}`;

    beforeEach(async () => {
      directory = await mkdtemp(path.join(os.tmpdir(), 'gateway-migration-'));
      stubDir = await mkdtemp(path.join(os.tmpdir(), 'gateway-worker-stub-'));
      const cliEntry = path.join(stubDir, 'cli.mjs');
      await writeFile(cliEntry, 'setInterval(() => {}, 1000);\n');
      worker = new ManagedLocalPersonalWorker(directory, cliEntry, {});
    });

    afterEach(async () => {
      await worker.close();
      await rm(directory, { recursive: true, force: true });
      await rm(stubDir, { recursive: true, force: true });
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
        await local.syncBundledGateway(
          actual.publicUrl,
          worker,
          async (nodeId) => nodeId === 'node',
        );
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

    it('rejects an invalid migration target before updating instance state', async () => {
      const local = await openManagedLocalState(directory);
      try {
        const before = await readManagedLocalStateFile(directory);
        await expect(
          local.syncBundledGateway('https://gateway.example.test', worker),
        ).rejects.toThrow();
        expect(await readManagedLocalStateFile(directory)).toEqual(before);
      } finally {
        await local.release();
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

    it('still retargets a legacy pairing after an aborted first upgrade boot wrote workerGatewayPorts', async () => {
      const seeded = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      });
      await seeded.release();
      const stalePort = seeded.state.workerGatewayPorts!.publicPort!;
      const legacy = { ...(await readManagedLocalStateFile(directory))! };
      delete legacy.bundledGateway;
      delete legacy.workerGatewayPorts;
      await writeFile(
        path.join(directory, 'state.json'),
        JSON.stringify(legacy),
      );
      await seedWorker(origin(stalePort));
      // First upgrade boot writes workerGatewayPorts then aborts before sync.
      const aborted = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      });
      const allocatedPort = aborted.state.workerGatewayPorts!.publicPort!;
      await aborted.release();
      expect(allocatedPort).not.toBe(stalePort);
      // Next boot reuses allocatedPort and still migrates the legacy pairing.
      const current = await restart();
      expect(current).toBe(origin(allocatedPort));
      expect(await worker.status()).toMatchObject({
        serverUrl: current,
        enabled: true,
      });
    });

    it('does not hijack an unowned loopback pairing or persist a :0 port in state.json', async () => {
      const init = await openManagedLocalState(directory);
      await init.release();
      await seedWorker(origin(9000));
      const local = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      });
      try {
        const current = origin(local.state.workerGatewayPorts!.publicPort!);
        await local.syncBundledGateway(current, worker, async () => false);
        expect((await worker.status()).serverUrl).toBe(origin(9000));
        expect(
          (await readManagedLocalStateFile(directory))!.bundledGateway,
        ).toEqual({ origin: current });
      } finally {
        await local.release();
      }

      // Even when state.bundledGateway already recorded 127.0.0.1:8780 (or an
      // interrupted previousOrigin), an unowned external loopback pairing on
      // that port must not be hijacked when switching to a new bundled port.
      const recorded = { ...(await readManagedLocalStateFile(directory))! };
      recorded.bundledGateway = {
        origin: origin(8780),
        previousOrigin: origin(9000),
      };
      await writeFile(
        path.join(directory, 'state.json'),
        JSON.stringify(recorded),
      );
      const third = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      });
      try {
        const nextOrigin = origin(third.state.workerGatewayPorts!.publicPort!);
        await third.syncBundledGateway(nextOrigin, worker, async () => false);
        expect((await worker.status()).serverUrl).toBe(origin(9000));
        expect(
          (await readManagedLocalStateFile(directory))!.bundledGateway,
        ).toEqual({ origin: nextOrigin });
      } finally {
        await third.release();
      }

      // Reset bundledGateway and seed an invalid :0 loopback config: state must
      // never record :0 as previousOrigin.
      const state = { ...(await readManagedLocalStateFile(directory))! };
      delete state.bundledGateway;
      await writeFile(
        path.join(directory, 'state.json'),
        JSON.stringify(state),
      );
      await rm(path.join(directory, 'personal-worker'), {
        recursive: true,
        force: true,
      });
      await seedWorker('http://127.0.0.1:0');
      const second = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      });
      try {
        const current = origin(second.state.workerGatewayPorts!.publicPort!);
        await second.syncBundledGateway(current, worker, async () => true);
        expect((await worker.status()).serverUrl).toBe('http://127.0.0.1:0');
        expect(
          (await readManagedLocalStateFile(directory))!.bundledGateway,
        ).toEqual({ origin: current });
      } finally {
        await second.release();
      }
    });

    it.each([
      'http://127.0.0.2:9000',
      'https://127.0.0.1:9000',
      'http://gateway.example.test:9000',
    ])('skips ownership lookup for an unrelated pairing at %s', async (url) => {
      const local = await openManagedLocalState(directory);
      try {
        await seedWorker(url);
        const ownsPairing = vi.fn(async () => true);
        await local.syncBundledGateway(origin(8780), worker, ownsPairing);
        expect(ownsPairing).not.toHaveBeenCalled();
        expect((await worker.status()).serverUrl).toBe(url);
      } finally {
        await local.release();
      }
    });

    it('does not adopt an unrecorded loopback pairing without an ownership lookup', async () => {
      const local = await openManagedLocalState(directory);
      try {
        await seedWorker(origin(9000));
        await local.syncBundledGateway(origin(8780), worker);
        expect((await worker.status()).serverUrl).toBe(origin(9000));
        await local.syncBundledGateway(origin(18780), worker);
        expect((await worker.status()).serverUrl).toBe(origin(9000));
      } finally {
        await local.release();
      }
    });

    it('resumes an independent loopback Worker while a bundled gateway is active', async () => {
      await seedWorker(origin(9100));
      await worker.resume([], origin(8780));
      expect(await worker.status()).toMatchObject({
        serverUrl: origin(9100),
        running: true,
      });
    });

    it('keeps a recorded inactive gateway paused when the active port changes', async () => {
      await seedWorker(origin(54321));
      await worker.resume([origin(54321)], origin(54322));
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

    it('advances state.bundledGateway before rethrowing when config.json is corrupt', async () => {
      const first = await restart();
      await seedWorker(first);
      await writeFile(
        path.join(directory, 'personal-worker', 'config.json'),
        '{corrupt',
        { mode: 0o600 },
      );
      const local = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      });
      const second = origin(local.state.workerGatewayPorts!.publicPort! + 1);
      try {
        await expect(
          local.syncBundledGateway(second, worker, async () => true),
        ).rejects.toThrow(/Invalid personal worker configuration\./);
        expect(
          (await readManagedLocalStateFile(directory))!.bundledGateway,
        ).toEqual({ origin: second, previousOrigin: first });
        // A second hop before config is repaired must keep the original
        // previousOrigin (first), not evict it with second.
        const third = origin(local.state.workerGatewayPorts!.publicPort! + 2);
        await expect(
          local.syncBundledGateway(third, worker, async () => true),
        ).rejects.toThrow(/Invalid personal worker configuration\./);
        expect(
          (await readManagedLocalStateFile(directory))!.bundledGateway,
        ).toEqual({ origin: third, previousOrigin: first });
      } finally {
        await local.release();
      }
    });

    it('repoints directly from previousOrigin to a third origin in one hop without touching the dead intermediate origin', async () => {
      const first = await restart();
      await seedWorker(first);
      const local = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      });
      const basePort = local.state.workerGatewayPorts!.publicPort!;
      const middle = origin(basePort + 1);
      const third = origin(basePort + 2);
      const stateFile = path.join(directory, 'state.json');
      const seeded = {
        ...(await readManagedLocalStateFile(directory))!,
        bundledGateway: { origin: middle, previousOrigin: first },
      };
      await writeFile(stateFile, JSON.stringify(seeded));
      await local.release();

      const reopened = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      });
      const repointCalls: Array<[string, string]> = [];
      const wrappedWorker = {
        readPairingIdentity: () => worker.readPairingIdentity(),
        repointBundledGateway: async (from: string, to: string) => {
          repointCalls.push([from, to]);
          return worker.repointBundledGateway(from, to);
        },
      };
      try {
        await reopened.syncBundledGateway(
          third,
          wrappedWorker,
          async () => true,
        );
        expect(repointCalls).toEqual([[first, third]]);
        expect((await worker.status()).serverUrl).toBe(third);
      } finally {
        await reopened.release();
      }
    });

    it('preserves last.origin rather than disproven previousOrigin when ownsPairing fails on a post-rename interruption', async () => {
      const first = await restart();
      const second = origin(Number(new URL(first).port) + 1);
      const third = origin(Number(new URL(first).port) + 2);
      await seedWorker(second);
      const stateFile = path.join(directory, 'state.json');
      await writeFile(
        stateFile,
        JSON.stringify({
          ...(await readManagedLocalStateFile(directory))!,
          bundledGateway: { origin: second, previousOrigin: first },
        }),
      );
      const reopened = await openManagedLocalState(directory, {
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      });
      try {
        await expect(
          reopened.syncBundledGateway(third, worker, async () => {
            throw new Error('transient lookup error');
          }),
        ).rejects.toThrow(/transient lookup error/);
        expect(
          (await readManagedLocalStateFile(directory))!.bundledGateway,
        ).toEqual({ origin: third, previousOrigin: second });
      } finally {
        await reopened.release();
      }
    });
  },
);
