/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import express from 'express';
import request from 'supertest';
import {
  HOSTED_HARNESS_HEALTH_FILENAME,
  HOSTED_HARNESS_HEALTH_FORMAT,
} from './hosted-harness-health.js';
import { ManagedLocalPersonalWorker } from './managed-local-personal-worker.js';
import { runManagedLocalServe } from './managed-local-serve.js';
import type { ManagedLocalState } from './managed-local-state.js';
import {
  describeDisabledDefaultWorkerGatewayNotice,
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS,
  ownsBundledGatewayPairing,
  resetWorkerGatewaySqliteProbeForTesting,
} from './managed-local-worker-gateway.js';
import { mountManagedLocalWorkerManagement } from './managed-local-worker-management.js';
import { resetServeHost, setServeHost } from './host.js';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(() => ({ status: 0 })),
  openState: vi.fn(),
  resetStorage: vi.fn(),
  resolveRuntime: vi.fn(),
  startWeb: vi.fn(),
  stdout: vi.fn(),
  stderr: vi.fn(),
  loadModels: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
  spawnSync: mocks.spawnSync,
}));
vi.mock('./managed-local-runtime.js', () => ({
  resolveManagedLocalRuntime: mocks.resolveRuntime,
  readManagedLocalRuntimeMetadata: async () => ({}),
}));
vi.mock('./managed-local-state.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-local-state.js')>();
  return {
    ...actual,
    openManagedLocalState: mocks.openState,
    resetManagedLocalStorageBeforeStartup: mocks.resetStorage,
  };
});
vi.mock('./managed-local-web.js', () => ({
  signedManagedHeaders: () => ({}),
}));
vi.mock('./managed-local-channels.js', () => ({
  resolveManagedLocalChannels: vi.fn(async () => []),
  parseManagedLocalWorkspaceSummary: vi.fn(() => ({ workspaceId: 'ws' })),
  bindManagedLocalChannelWorkspaces: vi.fn(async () => ({})),
  startManagedLocalChannelChildren: vi.fn(async () => ({
    names: [],
    stopAll: vi.fn(async () => {}),
  })),
}));
vi.mock('./managed-local-models.js', () => ({
  loadManagedLocalModels: mocks.loadModels,
}));
vi.mock('./managed-local-gateway.js', () => ({
  startManagedLocalGateway: mocks.startWeb,
}));
vi.mock('./run-qwen-serve.js', () => ({
  prewarmServeRuntimeModules: vi.fn(),
  runQwenServe: mocks.startWeb,
}));
vi.mock('./web-shell-resolver.js', () => ({
  resolveWebShellDir: () => '/package/web-shell',
}));
vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: mocks.stderr,
  writeStderrLineSafe: vi.fn(),
}));

function clearGatewayEnv(overrides: Record<string, string> = {}): void {
  for (const key of Object.values(MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS)) {
    vi.stubEnv(key, overrides[key] ?? '');
  }
}

function sampleState(): ManagedLocalState {
  return {
    schemaVersion: 1,
    installationId: 'local-id',
    publicToken: 'persisted-public-token',
    harnessToken: 'private-harness-token',
    brokerToken: 'private-broker-token',
    signingKey: 'private-signing-key',
    writerBindingKey: 'private-writer-key',
    runtimeCredentialKey: 'private-runtime-key',
    capabilityDigest: `sha256:${'a'.repeat(64)}`,
    javaPort: 5011,
    harnessPort: 5012,
    workerGatewayPorts: {
      publicPort: 18780,
      providerPort: 18781,
      proxyPort: 18782,
    },
  };
}

function installServeMocks(
  directory: string,
  syncImpl?: (
    origin: string,
    worker: Pick<
      ManagedLocalPersonalWorker,
      'repointBundledGateway' | 'readPairingIdentity'
    >,
  ) => Promise<void>,
) {
  mkdirSync(path.join(directory, 'logs'), { recursive: true });
  mocks.resolveRuntime.mockResolvedValue({
    java: '/package/jre/bin/java',
    serverJar: '/package/server.jar',
    cliEntry: '/package/cli.js',
  });
  mocks.loadModels.mockReturnValue({ models: [], defaultModelId: undefined });
  const syncBundledGateway = vi.fn(syncImpl ?? (async () => {}));
  mocks.openState.mockResolvedValue({
    state: sampleState(),
    directory,
    syncBundledGateway,
    release: vi.fn(async () => {}),
  });
  mocks.startWeb.mockResolvedValue({
    url: 'http://127.0.0.1:4170',
    server: Object.assign(new EventEmitter(), {
      address: () => ({ address: '127.0.0.1', port: 4170 }),
    }),
    close: vi.fn(async () => {}),
    onClose: vi.fn(),
  });
  let gatewayChild: ChildProcess | undefined;
  mocks.spawn.mockImplementation((_command, _args, options) => {
    const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env;
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      pid: 240_000 + mocks.spawn.mock.calls.length,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdout,
      stderr: new PassThrough(),
      kill: vi.fn(() => {
        Object.assign(child, { exitCode: 0 });
        queueMicrotask(() => child.emit('exit', 0, null));
        return true;
      }),
    }) as unknown as ChildProcess;
    if (env?.['WORKER_GATEWAY_PUBLIC_PORT']) {
      gatewayChild = child;
      setImmediate(() => {
        stdout.write(
          `[worker-gateway] listening public=http://127.0.0.1:${env['WORKER_GATEWAY_PUBLIC_PORT']} provider=http://127.0.0.1:${env['WORKER_GATEWAY_PROVIDER_PORT']} proxy=http://127.0.0.1:${env['WORKER_GATEWAY_PROXY_PORT']}\n`,
        );
      });
    } else if (env?.['QWEN_RUNTIME_DIR']) {
      const runtimeDir = env['QWEN_RUNTIME_DIR'];
      mkdirSync(runtimeDir, { recursive: true });
      writeFileSync(
        path.join(runtimeDir, HOSTED_HARNESS_HEALTH_FILENAME),
        JSON.stringify({
          format: HOSTED_HARNESS_HEALTH_FORMAT,
          pid: child.pid,
          instanceId: 'managed-local',
          bootId: '11111111-1111-4111-8111-111111111111',
          state: 'ACCEPTING',
          pollStatus: 'ok',
          startedAt: Date.now(),
          lastPollAt: Date.now(),
          updatedAt: Date.now(),
        }),
      );
    }
    return child;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.endsWith('/healthz')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (target.endsWith('/actuator/health/readiness')) {
        return new Response('ready', { status: 200 });
      }
      if (target.includes('/workspaces/create')) {
        return new Response('{}', { status: 200 });
      }
      return new Response('ok', { status: 200 });
    }),
  );
  function exitGateway() {
    if (!gatewayChild) throw new Error('Expected a spawned gateway');
    Object.assign(gatewayChild, { exitCode: 1 });
    gatewayChild.emit('exit', 1, null);
  }
  return { syncBundledGateway, exitGateway };
}

describe('runManagedLocalServe bundled worker-gateway guards', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    // The sqlite probe memo would otherwise make notice assertions depend on
    // which case ran first, or on --sequence.shuffle.
    resetWorkerGatewaySqliteProbeForTesting();
    mocks.spawnSync.mockReturnValue({ status: 0 });
    clearGatewayEnv();
  });

  afterEach(async () => {
    resetServeHost();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it('logs stderr notices for sqlite-unavailable, suppressed bind host, and missing entry', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mls-guard-notice-'));
    tempDirs.push(dir);
    // Run sqlite-unavailable before any status=0 probe caches the interpreter.
    mocks.spawnSync.mockReturnValue({ status: 1 });
    installServeMocks(dir);
    const sqliteHandle = await runManagedLocalServe({
      port: 0,
      dataDirectory: dir,
    });
    await sqliteHandle.close();
    expect(mocks.stderr).toHaveBeenCalledWith(
      expect.stringContaining('lacks node:sqlite (Node.js >= 22.13)'),
    );

    mocks.stderr.mockClear();
    mocks.spawnSync.mockReturnValue({ status: 0 });
    clearGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_HOST: '0.0.0.0',
    });
    const hostHandle = await runManagedLocalServe({
      port: 0,
      dataDirectory: dir,
    });
    await hostHandle.close();
    expect(mocks.stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'require explicit QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true',
      ),
    );

    expect(
      describeDisabledDefaultWorkerGatewayNotice(
        { mode: 'disabled', enabled: false, defaultUnavailable: 'entry' },
        {},
      ),
    ).toContain('bundled worker-gateway entry was not found');
  });

  it('preserves canonical symlink and non-directory dataDirectory errors under implicit default', async () => {
    const actualState = await vi.importActual<
      typeof import('./managed-local-state.js')
    >('./managed-local-state.js');
    const root = await mkdtemp(path.join(os.tmpdir(), 'mls-guard-datadir-'));
    tempDirs.push(root);
    const realDir = path.join(root, 'real');
    const linkDir = path.join(root, 'link');
    const filePath = path.join(root, 'regular-file');
    await mkdir(realDir, { mode: 0o700 });
    await symlink(realDir, linkDir);
    await writeFile(filePath, 'not-a-directory');

    mocks.resolveRuntime.mockResolvedValue({
      java: '/package/jre/bin/java',
      serverJar: '/package/server.jar',
      cliEntry: '/package/cli.js',
    });
    mocks.openState.mockImplementation(actualState.openManagedLocalState);

    await expect(
      runManagedLocalServe({ port: 0, dataDirectory: linkDir }),
    ).rejects.toThrow(/Managed data directory cannot be a symbolic link\./);
    await expect(
      runManagedLocalServe({ port: 0, dataDirectory: filePath }),
    ).rejects.toThrow(/Managed data directory must be a directory\./);
    await expect(
      runManagedLocalServe({
        port: 0,
        dataDirectory: path.join(filePath, 'child'),
      }),
    ).rejects.toThrow(/Managed data directory must be a directory\./);
  });

  it('reserves the requested front-door port during implicit gateway allocation', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mls-guard-port-'));
    tempDirs.push(dir);
    installServeMocks(dir);
    const handle = await runManagedLocalServe({
      port: 4170,
      dataDirectory: dir,
    });
    await handle.close();
    expect(mocks.openState).toHaveBeenCalledWith(
      dir,
      expect.objectContaining({
        frontDoorPort: 4170,
        gatewayPorts: { publicPort: 0, providerPort: 0, proxyPort: 0 },
      }),
    );
  });

  it('keeps the old origin paused and still resumes when syncBundledGateway rejects', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mls-guard-repoint-'));
    tempDirs.push(dir);
    installServeMocks(dir, async () => {
      throw new Error('disk full');
    });
    const resumeSpy = vi
      .spyOn(ManagedLocalPersonalWorker.prototype, 'resume')
      .mockResolvedValue();

    const handle = await runManagedLocalServe({
      port: 0,
      dataDirectory: dir,
    });
    await handle.close();

    expect(mocks.stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'could not update personal worker gateway address. Its old origin stays paused.',
      ),
    );
    // A failed repoint must not suppress resume for pairings that do not point
    // at the bundled origin.
    expect(resumeSpy).toHaveBeenCalledOnce();
    expect(resumeSpy.mock.calls[0]![1]).toBe('http://127.0.0.1:18780');
  });

  it('skips syncBundledGateway when startup is interrupted before personalWorker setup', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mls-guard-closing-'));
    tempDirs.push(dir);
    const { syncBundledGateway } = installServeMocks(dir);
    setServeHost({
      getVersion: async () => {
        process.emit('SIGTERM');
        return '0.36.0';
      },
      getDefaultSandboxImage: async () => undefined,
    });

    await expect(
      runManagedLocalServe({ port: 0, dataDirectory: dir }),
    ).rejects.toThrow(/Managed startup interrupted\./);
    expect(syncBundledGateway).not.toHaveBeenCalled();
  });

  it('waits for an in-flight syncBundledGateway to settle before closing personalWorker on SIGTERM', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mls-guard-inflight-'));
    tempDirs.push(dir);
    let repointSucceeded = false;
    installServeMocks(dir, async (_origin, worker) => {
      process.emit('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Fails with "Personal worker controller closed." if shutdown closed
      // personalWorker before awaiting pendingStartupMetaWrite.
      expect(await worker.readPairingIdentity()).toBeUndefined();
      repointSucceeded = true;
    });
    const closeSpy = vi.spyOn(ManagedLocalPersonalWorker.prototype, 'close');

    await expect(
      runManagedLocalServe({ port: 0, dataDirectory: dir }),
    ).rejects.toThrow(/Managed startup interrupted\./);
    expect(repointSucceeded).toBe(true);
    expect(closeSpy).toHaveBeenCalled();
  });

  it('normalizes subpath external activeOrigin and bounds ownsBundledGatewayPairing responses', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mls-guard-subpath-'));
    tempDirs.push(dir);
    clearGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL: 'http://127.0.0.1:8780/gw',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_URL: 'http://127.0.0.1:8781',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN:
        'provider-token-valid-1234567890',
    });
    installServeMocks(dir);
    mocks.openState.mockResolvedValue({
      state: {
        ...sampleState(),
        bundledGateway: { origin: 'http://127.0.0.1:8780' },
      },
      directory: dir,
      syncBundledGateway: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
    });
    const resumeSpy = vi
      .spyOn(ManagedLocalPersonalWorker.prototype, 'resume')
      .mockResolvedValue();

    const handle = await runManagedLocalServe({ port: 0, dataDirectory: dir });
    await handle.close();
    expect(resumeSpy).toHaveBeenCalledWith([], 'http://127.0.0.1:8780');

    const fetchSpy = vi.fn(
      async () => new Response('x'.repeat(1024 * 1024 + 1), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    await expect(
      ownsBundledGatewayPairing(
        {
          publicUrl: 'http://127.0.0.1:8780',
          managementToken: 'wg_mgmt_test',
          tenantId: 't1',
          actorId: 'a1',
        },
        'node-1',
      ),
    ).rejects.toThrow(/exceeded limit/);
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://127.0.0.1:8780/v1/personal-workers/nodes?includeRevoked=true',
      expect.objectContaining({ redirect: 'error' }),
    );
  });

  it('withholds workerManagement and skips pairing sync when the bundled gateway dies during startup', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mls-guard-dead-gw-'));
    tempDirs.push(dir);
    const { syncBundledGateway, exitGateway } = installServeMocks(dir);
    setServeHost({
      getVersion: async () => {
        exitGateway();
        return '0.36.0';
      },
      getDefaultSandboxImage: async () => undefined,
    });
    const resumeSpy = vi
      .spyOn(ManagedLocalPersonalWorker.prototype, 'resume')
      .mockResolvedValue();

    const handle = await runManagedLocalServe({ port: 0, dataDirectory: dir });
    await handle.close();

    expect(syncBundledGateway).not.toHaveBeenCalled();
    // A dead bundled gateway must not suppress resume for pairings that point
    // elsewhere: only its own origins are paused.
    expect(resumeSpy).toHaveBeenCalledOnce();
    const [inactiveOrigins, activeOrigin] = resumeSpy.mock.calls[0]!;
    expect(activeOrigin).toBeNull();
    expect(inactiveOrigins).toEqual(
      expect.arrayContaining(['http://127.0.0.1:18780']),
    );
    expect(inactiveOrigins).not.toEqual(
      expect.arrayContaining(['http://127.0.0.1:9100']),
    );
    expect(
      mocks.startWeb.mock.calls[0]?.[1]?.managedLocalWeb?.workerManagement,
    ).toBeUndefined();
  });

  it('stops Workers on both loopback addresses when an IPv6 wildcard gateway exits', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mls-guard-ipv6-'));
    tempDirs.push(dir);
    clearGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_HOST: '::0',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN:
        'test-management-token',
    });
    const { exitGateway } = installServeMocks(dir);
    const stop = vi
      .spyOn(ManagedLocalPersonalWorker.prototype, 'stopIfPairedTo')
      .mockResolvedValue();
    const handle = await runManagedLocalServe({ port: 0, dataDirectory: dir });
    try {
      exitGateway();
      expect(stop).toHaveBeenCalledWith('http://127.0.0.1:8780');
      expect(stop).toHaveBeenCalledWith('http://[::1]:8780');
    } finally {
      await handle.close();
    }
  });

  it('refuses management requests when the gateway dies before or during fetch', async () => {
    let alive = false;
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const app = express();
    mountManagedLocalWorkerManagement(app, {
      publicUrl: 'http://127.0.0.1:18780',
      managementToken: 'wg_mgmt_secret',
      tenantId: 't1',
      actorId: 'a1',
      authorized: () => true,
      isAlive: () => alive,
      java: {
        url: 'http://127.0.0.1:5011',
        internalUrl: 'http://127.0.0.1:5011',
        signingKey: 'k'.repeat(64),
        operatorToken: 'op',
      },
    });
    const res = await request(app).get('/v1/personal-workers/nodes');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: {
        code: 'worker_gateway_unavailable',
        message: 'Worker Gateway is not running',
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    alive = true;
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ nodes: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const okRes = await request(app).get('/v1/personal-workers/nodes');
    expect(okRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledOnce();

    const late = Response.json({ nodes: [] });
    fetchSpy.mockImplementationOnce(async () => {
      alive = false;
      return late;
    });
    const unavailable = await request(app).get('/v1/personal-workers/nodes');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toEqual(res.body);
    expect(late.bodyUsed).toBe(true);
  });

  it('keeps the persisted trusted-local posture when the environment omits the profile', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mls-guard-profile-'));
    tempDirs.push(dir);
    installServeMocks(dir);
    mocks.openState.mockResolvedValue({
      state: { ...sampleState(), securityProfile: 'trusted-local' },
      directory: dir,
      syncBundledGateway: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
    });
    const handle = await runManagedLocalServe({ port: 0, dataDirectory: dir });
    await handle.close();
    const gatewaySpawns = mocks.spawn.mock.calls.filter((call) => {
      const env = (call[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env;
      return env?.['WORKER_GATEWAY_PUBLIC_PORT'] !== undefined;
    });
    expect(gatewaySpawns).toHaveLength(0);

    clearGatewayEnv({
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: process.execPath,
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18780',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_PORT: '18781',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROXY_PORT: '18782',
    });
    await expect(
      runManagedLocalServe({ port: 0, dataDirectory: dir }),
    ).rejects.toThrow(/^trusted-local does not support Worker Gateway\.$/);
  });

  it('re-probes node:sqlite after a test-only reset instead of trusting the memo', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mls-guard-probe-'));
    tempDirs.push(dir);
    installServeMocks(dir);
    mocks.spawnSync.mockReturnValue({ status: 0 });
    const first = await runManagedLocalServe({ port: 0, dataDirectory: dir });
    await first.close();
    expect(mocks.stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('lacks node:sqlite'),
    );

    resetWorkerGatewaySqliteProbeForTesting();
    mocks.stderr.mockClear();
    mocks.spawnSync.mockReturnValue({ status: 1 });
    const second = await runManagedLocalServe({ port: 0, dataDirectory: dir });
    await second.close();
    expect(mocks.stderr).toHaveBeenCalledWith(
      expect.stringContaining('lacks node:sqlite'),
    );
  });
});
