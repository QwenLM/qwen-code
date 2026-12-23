/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildManagedLocalWorkerGatewayJavaEnv,
  buildManagedLocalWorkerGatewaySpawnEnv,
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS,
  probeWorkerGatewayHealth,
  resolveManagedLocalWorkerGatewayConfig,
  startManagedLocalWorkerGateway,
  validateManagedLocalWorkerGatewayUrl,
  type ManagedLocalWorkerGatewayHandle,
} from './managed-local-worker-gateway.js';

async function allocateFreePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('managed-local-worker-gateway', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  it('defaults to disabled with zero side effects when neither options nor env opt in', async () => {
    const config = resolveManagedLocalWorkerGatewayConfig({}, {});
    expect(config).toEqual({ mode: 'disabled', enabled: false });

    const handle = await startManagedLocalWorkerGateway(config);
    expect(handle.enabled).toBe(false);
    expect(handle.mode).toBe('disabled');
    expect(handle.getStatus()).toEqual({
      enabled: false,
      mode: 'disabled',
      healthy: false,
    });
    expect(buildManagedLocalWorkerGatewayJavaEnv(handle)).toEqual({});
    await expect(handle.stop()).resolves.toBeUndefined();
    await expect(handle.stop()).resolves.toBeUndefined();
  });

  it('validates and resolves external gateway URL from options or env and honors explicit enabled=false', () => {
    expect(() =>
      validateManagedLocalWorkerGatewayUrl('ftp://gateway.example.com'),
    ).toThrow(/must use http:\/\/ or https:\/\//);
    expect(() =>
      validateManagedLocalWorkerGatewayUrl(
        'https://user:pass@gateway.example.com',
      ),
    ).toThrow(/must not contain credentials/);
    expect(() =>
      validateManagedLocalWorkerGatewayUrl('https://gateway.example.com?a=1'),
    ).toThrow(/must not contain credentials, query parameters, or fragments/);

    const fromEnv = resolveManagedLocalWorkerGatewayConfig(
      {},
      {
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.url]:
          'https://gateway.example.com///',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerUrl]:
          'http://127.0.0.1:9781/',
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerToken]: 'tok_ext_1',
      },
    );
    expect(fromEnv).toEqual({
      mode: 'external',
      enabled: true,
      publicUrl: 'https://gateway.example.com',
      providerUrl: 'http://127.0.0.1:9781',
      providerToken: 'tok_ext_1',
      providerId: 'worker-gateway',
      healthPath: '/healthz',
    });

    const disabledOverride = resolveManagedLocalWorkerGatewayConfig(
      { enabled: false },
      {
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.url]:
          'https://gateway.example.com',
      },
    );
    expect(disabledOverride).toEqual({ mode: 'disabled', enabled: false });
  });

  it('probes external /healthz endpoint and surfaces healthy/unhealthy states', async () => {
    let healthyFlag = true;
    const server = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        res.statusCode = healthyFlag ? 200 : 503;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: healthyFlag }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const config = resolveManagedLocalWorkerGatewayConfig({
      url: `http://127.0.0.1:${port}`,
      providerToken: 'tok_ext_2',
    });
    const handle = await startManagedLocalWorkerGateway(config, {
      readyTimeoutMs: 3_000,
    });
    expect(handle.mode).toBe('external');
    expect(handle.getStatus()).toMatchObject({
      enabled: true,
      mode: 'external',
      healthy: true,
      publicUrl: `http://127.0.0.1:${port}`,
    });
    expect(buildManagedLocalWorkerGatewayJavaEnv(handle)).toEqual({
      QWEN_MANAGED_WORKER_GATEWAY_PUBLIC_URL: `http://127.0.0.1:${port}`,
      QWEN_MANAGED_WORKER_GATEWAY_PROVIDER_TOKEN: 'tok_ext_2',
      QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_TOKEN: 'tok_ext_2',
      QWEN_MANAGED_WORKER_GATEWAY_PROVIDER_ID: 'worker-gateway',
      QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_ID: 'worker-gateway',
    });

    healthyFlag = false;
    const degraded = await handle.probeHealth();
    expect(degraded.ok).toBe(false);
    expect(degraded.status).toBe(503);
    expect(handle.getStatus().healthy).toBe(false);
    await handle.stop();
  });

  it('builds spawn config and WORKER_GATEWAY_* child environment cleanly from dataDirectory and env', () => {
    const config = resolveManagedLocalWorkerGatewayConfig(
      {
        enabled: true,
        dataDirectory: '/tmp/managed-local-test',
        entryPath: '/opt/worker-gateway/dist/cli.js',
        publicPort: 18780,
        providerPort: 18781,
        proxyPort: 18782,
        providerToken: 'prov_secret_123',
        managementToken: 'mgmt_secret_456',
      },
      {},
    );
    expect(config.mode).toBe('spawn');
    if (config.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(config.dbPath).toBe(
      path.join(
        '/tmp/managed-local-test',
        'worker-gateway',
        'worker-gateway.db',
      ),
    );
    const childEnv = buildManagedLocalWorkerGatewaySpawnEnv(config, {
      PATH: '/usr/bin',
    });
    expect(childEnv).toMatchObject({
      PATH: '/usr/bin',
      WORKER_GATEWAY_PROVIDER_TOKEN: 'prov_secret_123',
      WORKER_GATEWAY_MANAGEMENT_TOKEN: 'mgmt_secret_456',
      WORKER_GATEWAY_PUBLIC_PORT: '18780',
      WORKER_GATEWAY_PROVIDER_PORT: '18781',
      WORKER_GATEWAY_PROXY_PORT: '18782',
      WORKER_GATEWAY_DB_PATH: config.dbPath,
    });
  });

  it('supervises a spawned child process: waits for /healthz, checks status, and stops cleanly on SIGTERM', async () => {
    const publicPort = await allocateFreePort();
    const providerPort = await allocateFreePort();
    const proxyPort = await allocateFreePort();

    const childScript = `
      const http = require('node:http');
      const port = Number(process.env.WORKER_GATEWAY_PUBLIC_PORT);
      const server = http.createServer((req, res) => {
        if (req.url === '/healthz') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true, tokenSet: Boolean(process.env.WORKER_GATEWAY_PROVIDER_TOKEN) }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      server.listen(port, '127.0.0.1', () => {
        process.stdout.write('gateway-ready\\n');
      });
      process.once('SIGTERM', () => {
        server.close(() => process.exit(0));
      });
    `;

    const outputs: string[] = [];
    let unexpectedExits = 0;
    const config = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      command: process.execPath,
      args: ['-e', childScript],
      publicPort,
      providerPort,
      proxyPort,
      providerToken: 'spawn_tok_1',
    });

    const handle: ManagedLocalWorkerGatewayHandle =
      await startManagedLocalWorkerGateway(config, {
        readyTimeoutMs: 8_000,
        pollIntervalMs: 40,
        onOutput: (_stream, chunk) => outputs.push(chunk),
        onUnexpectedExit: () => {
          unexpectedExits += 1;
        },
      });
    cleanups.push(() => handle.stop());

    expect(handle.mode).toBe('spawn');
    expect(handle.pid).toBeTypeOf('number');
    expect(handle.getStatus()).toMatchObject({
      enabled: true,
      mode: 'spawn',
      healthy: true,
      publicUrl: `http://127.0.0.1:${publicPort}`,
      providerUrl: `http://127.0.0.1:${providerPort}`,
      proxyOrigin: `http://127.0.0.1:${proxyPort}`,
      pid: handle.pid,
    });
    expect(outputs.join('')).toContain('gateway-ready');

    const health = await probeWorkerGatewayHealth(handle.publicUrl!);
    expect(health.ok).toBe(true);
    expect(health.body).toMatchObject({ ok: true, tokenSet: true });

    await handle.stop();
    expect(handle.getStatus().healthy).toBe(false);
    expect(unexpectedExits).toBe(0);
    if (handle.pid !== undefined) {
      expect(isPidAlive(handle.pid)).toBe(false);
    }
  });

  it('fails fast with stderr diagnostics when a spawned gateway exits before becoming healthy', async () => {
    const publicPort = await allocateFreePort();
    const providerPort = await allocateFreePort();
    const proxyPort = await allocateFreePort();

    const config = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      command: process.execPath,
      args: [
        '-e',
        'process.stderr.write("fatal: bind failed\\n"); process.exit(2);',
      ],
      publicPort,
      providerPort,
      proxyPort,
      providerToken: 'spawn_tok_fail',
    });

    await expect(
      startManagedLocalWorkerGateway(config, {
        readyTimeoutMs: 5_000,
        pollIntervalMs: 30,
      }),
    ).rejects.toThrow(/exited prematurely \(exit code 2\): fatal: bind failed/);
  });

  it('escalates to SIGKILL when a spawned child ignores SIGTERM during stop()', async () => {
    const publicPort = await allocateFreePort();
    const providerPort = await allocateFreePort();
    const proxyPort = await allocateFreePort();

    const stubbornScript = `
      const http = require('node:http');
      const port = Number(process.env.WORKER_GATEWAY_PUBLIC_PORT);
      process.on('SIGTERM', () => {});
      const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      });
      server.listen(port, '127.0.0.1');
    `;

    const config = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      command: process.execPath,
      args: ['-e', stubbornScript],
      publicPort,
      providerPort,
      proxyPort,
      providerToken: 'spawn_tok_stubborn',
    });

    const handle = await startManagedLocalWorkerGateway(config, {
      readyTimeoutMs: 8_000,
      pollIntervalMs: 40,
      stopGraceMs: 150,
    });
    cleanups.push(() => handle.stop());

    await handle.stop();
    if (handle.pid !== undefined) {
      expect(isPidAlive(handle.pid)).toBe(false);
    }
  });
});
