/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setServeHost } from './host.js';
import express from 'express';
import request from 'supertest';
import {
  daemonTokenFilePath,
  readDaemonDiscoveries,
  readDaemonToken,
  writeDaemonToken,
} from './daemon-discovery.js';
import {
  DAEMON_UPDATE_PROCESS_STARTED_AT_ENV,
  formatExecveProcessStartedAt,
  listenerIdentityVerified,
} from './daemon-identity.js';
import {
  startManagedLocalGateway,
  type ManagedLocalGatewayHandle,
} from './managed-local-gateway.js';
import { mountManagedLocalWeb } from './managed-local-web.js';

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  installation: vi.fn(),
  settings: vi.fn(),
  stageNpm: vi.fn(),
  activate: vi.fn(),
  cleanup: vi.fn(),
  releaseLease: vi.fn(),
}));

const imageProxyMocks = vi.hoisted(() => ({
  register: vi.fn(),
  dispose: vi.fn(),
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: mocks.settings,
}));

vi.mock('./routes/image-proxy.js', () => ({
  registerImageProxyRoutes: imageProxyMocks.register,
}));

const BROWSER_TOKEN = 'managed-only-update-browser-token-123456';
const SIGNING_KEY = '0123456789abcdef0123456789abcdef';

describe('managed-local pure gateway self-update routes', () => {
  let rootDir: string;
  let webShellDir: string;
  let dataDir: string;
  let discoveryDir: string;
  let launcherFile: string;
  let javaServer: HttpServer;
  let javaUrl: string;
  let gateway: ManagedLocalGatewayHandle | undefined;
  let lastJavaBody = '';
  let lastJavaSignature = '';

  beforeEach(async () => {
    vi.clearAllMocks();
    imageProxyMocks.register.mockReturnValue(imageProxyMocks.dispose);
    imageProxyMocks.dispose.mockResolvedValue(undefined);
    lastJavaBody = '';
    lastJavaSignature = '';
    rootDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'managed-local-gw-update-')),
    );
    webShellDir = path.join(rootDir, 'web-shell');
    dataDir = path.join(rootDir, 'data');
    discoveryDir = path.join(rootDir, 'discovery');
    launcherFile = path.join(rootDir, 'cli-entry.js');
    await mkdir(webShellDir, { recursive: true });
    await mkdir(path.join(dataDir, 'logs'), { recursive: true });
    await writeFile(
      path.join(webShellDir, 'index.html'),
      '<!doctype html><html><body>Managed</body></html>',
    );
    await writeFile(launcherFile, '// fake cli launcher\n');
    await writeFile(
      path.join(rootDir, 'package.json'),
      JSON.stringify({ name: '@qwen-code/qwen-code', version: '1.0.0' }),
    );

    javaServer = createHttpServer(
      (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          lastJavaBody = Buffer.concat(chunks).toString('utf8');
          lastJavaSignature = String(req.headers['x-qwen-signature'] ?? '');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      },
    );
    await new Promise<void>((resolve) =>
      javaServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = javaServer.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected TCP address');
    }
    javaUrl = `http://127.0.0.1:${addr.port}`;

    mocks.settings.mockReturnValue({ merged: { general: {} } });
    mocks.check.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available',
        update: {
          current: '1.0.0',
          latest: '2.0.0',
          name: '@qwen-code/qwen-code',
          type: 'major',
        },
      },
    });
    mocks.installation.mockResolvedValue({
      isStandalone: false,
      isGlobal: true,
      packageManager: 'npm',
    });
    mocks.activate.mockResolvedValue({ launcher: launcherFile });
    mocks.cleanup.mockResolvedValue(undefined);
    mocks.releaseLease.mockResolvedValue(undefined);
    mocks.stageNpm.mockResolvedValue({
      activate: mocks.activate,
      cleanup: mocks.cleanup,
    });
    vi.stubEnv('QWEN_CODE_CLI', launcherFile);
    vi.stubEnv(
      'QWEN_CODE_MANAGED_NPM_PIN',
      JSON.stringify({ bootstrap: launcherFile }),
    );

    setServeHost({
      getVersion: async () => '1.0.0',
      selfUpdate: {
        checkForUpdatesDetailed: mocks.check,
        describeUpdateCheckFailure: () => 'offline',
        getInstallationInfo: (...args) => mocks.installation(...args),
        formatUpdateInstructions: () => ['npm i -g @qwen-code/qwen-code@2.0.0'],
        prepareStandaloneUpdate: vi.fn(),
        stageManagedNpmUpdate: mocks.stageNpm,
        ensureManagedNpmVersionLease: async () => ({
          release: mocks.releaseLease,
        }),
        pruneManagedNpmVersions: async () => ({
          removed: 0,
          orphanedStagingRemoved: 0,
          reclaimedBytes: 0,
          errors: 0,
        }),
      },
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await gateway?.close();
    gateway = undefined;
    await new Promise<void>((resolve) => javaServer.close(() => resolve()));
    setServeHost({ getVersion: async () => 'unknown' });
    await rm(rootDir, { recursive: true, force: true });
  });

  function baseGatewayOptions() {
    return {
      port: 0,
      hostname: '127.0.0.1',
      token: BROWSER_TOKEN,
      dataDirectory: dataDir,
      webShellDir,
      discoveryDir,
      qwenCodeVersion: '1.0.0',
      managedLocalWeb: {
        javaUrl,
        signingKey: SIGNING_KEY,
        tenantId: 'tenant-1',
        actorId: 'actor-1',
        productScope: 'local:test',
        agentId: 'qwen-code',
        localUpdateAvailable: true,
        localOps: { startedAt: new Date().toISOString() },
      },
    };
  }

  it('omits localUpdateAvailable and returns unavailable when restartForUpdate is not configured', async () => {
    gateway = await startManagedLocalGateway(baseGatewayOptions());
    const auth = { Authorization: `Bearer ${BROWSER_TOKEN}` };

    const caps = await (
      await fetch(`${gateway.url}/capabilities`, { headers: auth })
    ).json();
    expect(caps).toEqual({ mode: 'managed', managedOnly: true });

    const boot = await (
      await fetch(`${gateway.url}/managed/boot`, { headers: auth })
    ).json();
    expect(boot.localUpdateAvailable).toBeUndefined();

    const status = await (
      await fetch(`${gateway.url}/daemon/update`, { headers: auth })
    ).json();
    expect(status.state).toBe('unavailable');
  });

  it('exposes /daemon/update*, enforces auth and body validation, preserves HMAC proxy, and triggers restartForUpdate', async () => {
    const restartForUpdate = vi.fn(async () => {});
    gateway = await startManagedLocalGateway({
      ...baseGatewayOptions(),
      restartForUpdate,
    });
    const auth = { Authorization: `Bearer ${BROWSER_TOKEN}` };

    // Unauthenticated requests are rejected.
    expect((await fetch(`${gateway.url}/daemon/update`)).status).toBe(401);

    // Capabilities & boot advertise update support.
    const caps = await (
      await fetch(`${gateway.url}/capabilities`, { headers: auth })
    ).json();
    expect(caps).toEqual({
      mode: 'managed',
      managedOnly: true,
      features: ['daemon_update'],
    });
    const boot = await (
      await fetch(`${gateway.url}/managed/boot`, { headers: auth })
    ).json();
    expect(boot.localUpdateAvailable).toBe(true);

    // Invalid JSON and non-empty JSON bodies are rejected with 400.
    const badJson = await fetch(`${gateway.url}/daemon/update/prepare`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({
      error: 'Invalid JSON request body',
    });

    const extraParams = await fetch(`${gateway.url}/daemon/update/prepare`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    expect(extraParams.status).toBe(400);

    const oversized = await fetch(`${gateway.url}/daemon/update/prepare`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ padding: 'x'.repeat(17 * 1024) }),
    });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({
      error: 'Request body too large',
    });

    // Scoped JSON parser does not break raw-body HMAC signing for Managed APIs.
    const rawPayload = '{"hello": "raw-whitespace-preserved"}';
    const proxyRes = await fetch(
      `${gateway.url}/api/agent/web-shell/v1/sessions/query`,
      {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: rawPayload,
      },
    );
    expect(proxyRes.status).toBe(200);
    expect(lastJavaBody).toBe(rawPayload);
    expect(lastJavaSignature.length).toBeGreaterThan(0);

    // Full check -> prepare -> restart flow.
    const availableRes = await fetch(`${gateway.url}/daemon/update`, {
      headers: auth,
    });
    expect(availableRes.status).toBe(200);
    const availableBody = await availableRes.json();
    expect(availableBody).toMatchObject({
      state: 'available',
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      canInstall: true,
    });

    const prepRes = await fetch(`${gateway.url}/daemon/update/prepare`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect([200, 202]).toContain(prepRes.status);

    const gwUrl = gateway.url;
    await vi.waitFor(async () => {
      const readyBody = await (
        await fetch(`${gwUrl}/daemon/update`, { headers: auth })
      ).json();
      expect(readyBody.state).toBe('ready');
    });

    const restartRes = await fetch(`${gateway.url}/daemon/update/restart`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(restartRes.status).toBe(202);
    expect((await restartRes.json()).state).toBe('restarting');

    await vi.waitFor(() => {
      expect(restartForUpdate).toHaveBeenCalledExactlyOnceWith(launcherFile);
    });
    expect(mocks.activate).toHaveBeenCalledTimes(1);
    const cleanupCallsBeforeClose = mocks.cleanup.mock.calls.length;

    await gateway.close();
    gateway = undefined;
    // Ordinary close after restartStarted must not run cleanup again.
    expect(mocks.cleanup).toHaveBeenCalledTimes(cleanupCallsBeforeClose);
    expect(mocks.releaseLease).toHaveBeenCalledTimes(1);
  });

  it('keeps a staged update owned by an in-flight restart when the gateway closes', async () => {
    const restartForUpdate = vi.fn(async () => {});
    gateway = await startManagedLocalGateway({
      ...baseGatewayOptions(),
      restartForUpdate,
    });
    const auth = { Authorization: `Bearer ${BROWSER_TOKEN}` };
    const prepRes = await fetch(`${gateway.url}/daemon/update/prepare`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect([200, 202]).toContain(prepRes.status);
    const gwUrl = gateway.url;
    await vi.waitFor(async () => {
      const readyBody = await (
        await fetch(`${gwUrl}/daemon/update`, { headers: auth })
      ).json();
      expect(readyBody.state).toBe('ready');
    });

    let releaseActivate: () => void = () => {};
    mocks.activate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseActivate = () => resolve({ launcher: launcherFile });
        }),
    );
    const restartRes = await fetch(`${gateway.url}/daemon/update/restart`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(restartRes.status).toBe(202);
    await vi.waitFor(() => {
      expect(mocks.activate).toHaveBeenCalledTimes(1);
    });
    expect(mocks.cleanup).not.toHaveBeenCalled();

    await gateway.close();
    gateway = undefined;
    // In-flight restart owns the staged payload: closing the gateway while
    // activate() is pending must not let cleanup delete it.
    expect(mocks.cleanup).not.toHaveBeenCalled();
    expect(mocks.releaseLease).toHaveBeenCalledTimes(1);

    releaseActivate();
    await vi.waitFor(() => {
      expect(restartForUpdate).toHaveBeenCalledExactlyOnceWith(launcherFile);
    });
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
  });

  it('cleans up a staged unactivated update and releases version lease on ordinary close', async () => {
    gateway = await startManagedLocalGateway({
      ...baseGatewayOptions(),
      restartForUpdate: vi.fn(async () => {}),
    });
    const auth = { Authorization: `Bearer ${BROWSER_TOKEN}` };

    await fetch(`${gateway.url}/daemon/update`, { headers: auth });
    await fetch(`${gateway.url}/daemon/update/prepare`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: '{}',
    });
    const gwUrl = gateway.url;
    await vi.waitFor(async () => {
      const body = await (
        await fetch(`${gwUrl}/daemon/update`, { headers: auth })
      ).json();
      expect(body.state).toBe('ready');
    });

    await gateway.close();
    gateway = undefined;
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(mocks.releaseLease).toHaveBeenCalledTimes(1);
  });

  it('surfaces manualOnlyInstructions when configured (e.g. colocated bundle)', async () => {
    const managedDir = path.join(rootDir, 'managed-bundle');
    await mkdir(managedDir, { recursive: true });
    await writeFile(
      path.join(managedDir, 'manifest.json'),
      JSON.stringify({ managedLocal: true }),
    );
    mocks.installation.mockResolvedValueOnce({
      isStandalone: true,
      standaloneDir: managedDir,
    });
    gateway = await startManagedLocalGateway({
      ...baseGatewayOptions(),
      restartForUpdate: vi.fn(async () => {}),
      daemonUpdateManualOnlyInstructions: (latest) => [
        `Download qwen-code-managed-local v${latest}.`,
      ],
    });
    const auth = { Authorization: `Bearer ${BROWSER_TOKEN}` };

    const body = await (
      await fetch(`${gateway.url}/daemon/update`, { headers: auth })
    ).json();
    expect(body).toEqual({
      state: 'available',
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      canInstall: false,
      instructions: ['Download qwen-code-managed-local v2.0.0.'],
    });
    expect(mocks.stageNpm).not.toHaveBeenCalled();
  });

  it('does not emit localUpdateAvailable on /managed/boot when managedOnly is false', async () => {
    const app = express();
    mountManagedLocalWeb(app, {
      javaUrl,
      signingKey: SIGNING_KEY,
      tenantId: 'tenant-1',
      actorId: 'actor-1',
      productScope: 'local:test',
      agentId: 'qwen-code',
      managedOnly: false,
      localUpdateAvailable: true,
    });
    const res = await request(app).get('/managed/boot').expect(200);
    expect(res.body.localUpdateAvailable).toBeUndefined();
    expect(res.body.managedOnly).toBeUndefined();
  });

  it('preserves inherited original process startedAt in discovery after >10m execve while recording serviceStartedAt and rejecting PID reuse', async () => {
    const originalStartMs = Date.now() - 30 * 60_000;
    const originalStartIso = new Date(originalStartMs).toISOString();
    vi.stubEnv(
      DAEMON_UPDATE_PROCESS_STARTED_AT_ENV,
      formatExecveProcessStartedAt(process.pid, originalStartIso),
    );

    gateway = await startManagedLocalGateway({
      ...baseGatewayOptions(),
      restartForUpdate: vi.fn(async () => {}),
    });

    // Consumed once on boot so children never inherit it.
    expect(process.env[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV]).toBeUndefined();

    const { entries } = readDaemonDiscoveries(discoveryDir);
    expect(entries).toHaveLength(1);
    const record = entries[0]!.record;
    expect(record.startedAt).toBe(originalStartIso);
    expect(record.serviceStartedAt).toBeDefined();
    expect(Date.parse(record.serviceStartedAt!)).toBeGreaterThan(
      originalStartMs + 25 * 60_000,
    );

    // /daemon/status uptime reflects the new service boot time, not the 30m old process.
    const statusBody = (await (
      await fetch(`${gateway.url}/daemon/status`, {
        headers: { Authorization: `Bearer ${BROWSER_TOKEN}` },
      })
    ).json()) as { daemon: { uptimeMs: number } };
    expect(statusBody.daemon.uptimeMs).toBeLessThan(60_000);

    // Original PID (>10m old) remains manageable; a recycled PID started later is rejected.
    expect(
      listenerIdentityVerified(
        record,
        record.pidNamespace,
        () => true,
        () => originalStartMs,
      ),
    ).toBe(true);
    expect(
      listenerIdentityVerified(
        record,
        record.pidNamespace,
        () => true,
        () => Date.now(),
      ),
    ).toBe(false);
  });

  it('records an explicit processStartedAt option as original startedAt with serviceStartedAt when the env marker is unset', async () => {
    delete process.env[DAEMON_UPDATE_PROCESS_STARTED_AT_ENV];
    const originalStartMs = Date.now() - 25 * 60_000;
    const originalStartIso = new Date(originalStartMs).toISOString();
    gateway = await startManagedLocalGateway({
      ...baseGatewayOptions(),
      processStartedAt: originalStartIso,
      restartForUpdate: vi.fn(async () => {}),
    });

    const { entries } = readDaemonDiscoveries(discoveryDir);
    expect(entries).toHaveLength(1);
    const record = entries[0]!.record;
    expect(record.startedAt).toBe(originalStartIso);
    expect(record.serviceStartedAt).toBeDefined();
    expect(Date.parse(record.serviceStartedAt!)).toBeGreaterThan(
      originalStartMs + 20 * 60_000,
    );
    expect(
      listenerIdentityVerified(
        record,
        record.pidNamespace,
        () => true,
        () => originalStartMs,
      ),
    ).toBe(true);
  });

  it('keeps close pending until the lazy image-proxy disposal settles', async () => {
    let releaseDispose: () => void = () => {};
    imageProxyMocks.dispose.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseDispose = resolve;
      }),
    );
    gateway = await startManagedLocalGateway({
      ...baseGatewayOptions(),
      restartForUpdate: vi.fn(async () => {}),
    });
    const auth = { Authorization: `Bearer ${BROWSER_TOKEN}` };
    const response = await fetch(
      `${gateway.url}/image-proxy?url=${encodeURIComponent('https://93.184.216.34/shot.png')}`,
      { headers: auth },
    );
    expect(response.status).toBe(404);
    expect(imageProxyMocks.register).toHaveBeenCalledTimes(1);

    let closeSettled = false;
    const closing = gateway.close().then(() => {
      closeSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closeSettled).toBe(false);
    releaseDispose();
    await closing;
    expect(imageProxyMocks.dispose).toHaveBeenCalledTimes(1);
    expect(closeSettled).toBe(true);
    gateway = undefined;
  });

  it('finishes closing the listener and releasing the lease when token cleanup fails', async () => {
    gateway = await startManagedLocalGateway({
      ...baseGatewayOptions(),
      restartForUpdate: vi.fn(async () => {}),
    });
    const tokenPath = daemonTokenFilePath(
      gateway.port,
      process.pid,
      discoveryDir,
    );
    await mkdir(tokenPath, { recursive: true });
    const handle = gateway;
    gateway = undefined;
    await expect(handle.close()).rejects.toMatchObject({
      code: expect.stringMatching(/^(EISDIR|EPERM)$/),
      syscall: 'unlink',
      path: tokenPath,
    });
    expect(handle.server.listening).toBe(false);
    expect(mocks.releaseLease).toHaveBeenCalledTimes(1);
  });

  it('removes the persisted token sidecar on normal close and preserves it for update close', async () => {
    const normal = await startManagedLocalGateway({
      ...baseGatewayOptions(),
      restartForUpdate: vi.fn(async () => {}),
    });
    writeDaemonToken(normal.port, process.pid, 'saved-token', discoveryDir);
    await normal.close();
    expect(
      readDaemonToken(normal.port, process.pid, discoveryDir),
    ).toBeUndefined();

    const updating = await startManagedLocalGateway({
      ...baseGatewayOptions(),
      restartForUpdate: vi.fn(async () => {}),
    });
    try {
      writeDaemonToken(updating.port, process.pid, 'saved-token', discoveryDir);
      await updating.close({ preserveDaemonToken: true });
      expect(readDaemonToken(updating.port, process.pid, discoveryDir)).toBe(
        'saved-token',
      );
    } finally {
      await rm(discoveryDir, { recursive: true, force: true });
    }
  });
});
