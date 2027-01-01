/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectManagedLocalOpsStatus } from './managed-local-diagnostics.js';
import {
  buildManagedLocalWorkerGatewayJavaEnv,
  buildManagedLocalWorkerGatewaySpawnEnv,
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS,
  MAX_WORKER_GATEWAY_HEALTH_BODY_BYTES,
  probeWorkerGatewayHealth,
  resolveManagedLocalWorkerGatewayConfig,
  startManagedLocalWorkerGateway,
  validateManagedLocalWorkerGatewayUrl,
  type ManagedLocalWorkerGatewayHandle,
} from './managed-local-worker-gateway.js';

const VALID_PROVIDER_TOKEN = 'provider-token-valid-1234567890';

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

  it('keeps the resolver disabled by default while managed startup can opt into the default gateway', async () => {
    const config = resolveManagedLocalWorkerGatewayConfig({}, {});
    expect(config).toEqual({ mode: 'disabled', enabled: false });

    const defaultConfig = resolveManagedLocalWorkerGatewayConfig(
      { defaultEnabled: true },
      {},
    );
    expect(
      resolveManagedLocalWorkerGatewayConfig(
        { defaultEnabled: true, entryPath: process.execPath },
        {},
      ).mode,
    ).toBe('disabled');
    expect(defaultConfig.mode).toBe('spawn');
    expect(defaultConfig).toMatchObject({
      publicPort: 0,
      providerPort: 0,
      proxyPort: 0,
    });
    if (defaultConfig.mode === 'spawn') {
      expect(() =>
        buildManagedLocalWorkerGatewaySpawnEnv(defaultConfig),
      ).toThrow(/ports have not been allocated/i);
    }
    await expect(startManagedLocalWorkerGateway(defaultConfig)).rejects.toThrow(
      /ports have not been allocated/i,
    );
    expect(
      resolveManagedLocalWorkerGatewayConfig(
        {
          defaultEnabled: true,
          defaultPorts: {
            publicPort: 19001,
            providerPort: 19002,
            proxyPort: 19003,
          },
        },
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '8781' },
      ),
    ).toMatchObject({
      publicUrl: 'http://127.0.0.1:8781',
      providerUrl: 'http://127.0.0.1:19002',
      proxyOrigin: 'http://127.0.0.1:19003',
    });
    expect(
      resolveManagedLocalWorkerGatewayConfig(
        { defaultEnabled: true },
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'false' },
      ),
    ).toEqual({ mode: 'disabled', enabled: false });
    expect(
      resolveManagedLocalWorkerGatewayConfig(
        { defaultEnabled: true },
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_HOST: '0.0.0.0' },
      ),
    ).toEqual({ mode: 'disabled', enabled: false });
    expect(
      resolveManagedLocalWorkerGatewayConfig(
        {
          defaultEnabled: true,
          defaultPorts: {
            publicPort: 19001,
            providerPort: 19002,
            proxyPort: 19003,
          },
        },
        { QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true' },
      ),
    ).toMatchObject({
      mode: 'spawn',
      publicPort: 8780,
      providerPort: 8781,
      proxyPort: 8782,
    });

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
        [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.providerToken]:
          VALID_PROVIDER_TOKEN,
      },
    );
    expect(fromEnv).toEqual({
      mode: 'external',
      enabled: true,
      publicUrl: 'https://gateway.example.com',
      providerUrl: 'http://127.0.0.1:9781',
      providerToken: VALID_PROVIDER_TOKEN,
      managementTokenExplicit: false,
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
      providerToken: VALID_PROVIDER_TOKEN,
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
      QWEN_MANAGED_WORKER_GATEWAY_PROVIDER_TOKEN: VALID_PROVIDER_TOKEN,
      QWEN_MANAGED_WORKER_GATEWAY_PROVIDER_ID: 'worker-gateway',
    });

    const withProvider = resolveManagedLocalWorkerGatewayConfig({
      url: `http://127.0.0.1:${port}`,
      providerUrl: `http://127.0.0.1:${port}`,
      providerToken: VALID_PROVIDER_TOKEN,
    });
    const withProviderHandle = await startManagedLocalWorkerGateway(
      withProvider,
      { waitForReady: false },
    );
    expect(buildManagedLocalWorkerGatewayJavaEnv(withProviderHandle)).toEqual({
      QWEN_MANAGED_WORKER_GATEWAY_PUBLIC_URL: `http://127.0.0.1:${port}`,
      QWEN_MANAGED_WORKER_GATEWAY_PROVIDER_URL: `http://127.0.0.1:${port}`,
      QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_URL: `http://127.0.0.1:${port}`,
      QWEN_MANAGED_WORKER_GATEWAY_PROVIDER_TOKEN: VALID_PROVIDER_TOKEN,
      QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_TOKEN: VALID_PROVIDER_TOKEN,
      QWEN_MANAGED_WORKER_GATEWAY_PROVIDER_ID: 'worker-gateway',
      QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_ID: 'worker-gateway',
      QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED: 'true',
      QWEN_MANAGED_AGENT_EXTERNAL_OWNER_RECOVERY_ENABLED: 'true',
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
        entryPath: process.execPath,
        publicPort: 18780,
        providerPort: 18781,
        proxyPort: 18782,
        providerToken: VALID_PROVIDER_TOKEN,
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
      WORKER_GATEWAY_PROVIDER_TOKEN: VALID_PROVIDER_TOKEN,
      WORKER_GATEWAY_MANAGEMENT_TOKEN: 'mgmt_secret_456',
      WORKER_GATEWAY_PUBLIC_PORT: '18780',
      WORKER_GATEWAY_PROVIDER_PORT: '18781',
      WORKER_GATEWAY_PROXY_PORT: '18782',
      WORKER_GATEWAY_DB_PATH: config.dbPath,
    });
  });

  it('clears stale bare WORKER_GATEWAY_* env and keeps only resolved optional config', () => {
    const baseConfig = {
      enabled: true,
      entryPath: process.execPath,
      publicPort: 18780,
      providerPort: 18781,
      proxyPort: 18782,
      providerToken: VALID_PROVIDER_TOKEN,
    };
    const stale = {
      PATH: '/usr/bin',
      WORKER_GATEWAY_MANAGEMENT_TOKEN: 'stale-mgmt',
      WORKER_GATEWAY_JAVA_API_URL: 'http://127.0.0.1:18080',
      WORKER_GATEWAY_JAVA_OPERATOR_TOKEN: 'stale-operator',
      WORKER_GATEWAY_JAVA_OPERATOR_HEADER: 'X-Stale',
      WORKER_GATEWAY_ALLOW_ANONYMOUS_PAIRING: 'false',
      worker_gateway_management_token: 'stale-lowercase',
    };
    const minimal = resolveManagedLocalWorkerGatewayConfig(baseConfig, {});
    if (minimal.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    const stripped = buildManagedLocalWorkerGatewaySpawnEnv(minimal, stale);
    expect(stripped['PATH']).toBe('/usr/bin');
    expect(stripped['WORKER_GATEWAY_PROVIDER_TOKEN']).toBe(
      VALID_PROVIDER_TOKEN,
    );
    for (const key of [
      'WORKER_GATEWAY_MANAGEMENT_TOKEN',
      'WORKER_GATEWAY_JAVA_API_URL',
      'WORKER_GATEWAY_JAVA_OPERATOR_TOKEN',
      'WORKER_GATEWAY_JAVA_OPERATOR_HEADER',
      'WORKER_GATEWAY_ALLOW_ANONYMOUS_PAIRING',
      'worker_gateway_management_token',
    ]) {
      expect(stripped[key]).toBeUndefined();
    }

    const configured = resolveManagedLocalWorkerGatewayConfig(
      {
        ...baseConfig,
        managementToken: 'mgmt_secret_456',
        javaApiUrl: 'https://java.example.test',
        javaOperatorToken: 'operator-secret',
        javaOperatorHeader: 'X-Operator',
      },
      {},
    );
    if (configured.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(
      buildManagedLocalWorkerGatewaySpawnEnv(configured, stale),
    ).toMatchObject({
      WORKER_GATEWAY_MANAGEMENT_TOKEN: 'mgmt_secret_456',
      WORKER_GATEWAY_JAVA_API_URL: 'https://java.example.test',
      WORKER_GATEWAY_JAVA_OPERATOR_TOKEN: 'operator-secret',
      WORKER_GATEWAY_JAVA_OPERATOR_HEADER: 'X-Operator',
    });
  });

  it('supervises a spawned child process: waits for /healthz, checks status, and stops cleanly on SIGTERM', async () => {
    const publicPort = await allocateFreePort();
    const providerPort = await allocateFreePort();
    const proxyPort = await allocateFreePort();

    const childScript = `
      const http = require('node:http');
      const net = require('node:net');
      const publicPort = Number(process.env.WORKER_GATEWAY_PUBLIC_PORT);
      const providerPort = Number(process.env.WORKER_GATEWAY_PROVIDER_PORT);
      const proxyPort = Number(process.env.WORKER_GATEWAY_PROXY_PORT);
      const server = http.createServer((req, res) => {
        if (req.url === '/healthz') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true, tokenSet: Boolean(process.env.WORKER_GATEWAY_PROVIDER_TOKEN) }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      const providerServer = net.createServer();
      const proxyServer = net.createServer();
      let listening = 0;
      const onListening = () => {
        listening += 1;
        if (listening === 3) {
          process.stdout.write(
            '[worker-gateway] listening public=http://127.0.0.1:' + publicPort +
            ' provider=http://127.0.0.1:' + providerPort +
            ' proxy=http://127.0.0.1:' + proxyPort + '\\n',
          );
          process.stdout.write('gateway-ready\\n');
        }
      };
      server.listen(publicPort, '127.0.0.1', onListening);
      providerServer.listen(providerPort, '127.0.0.1', onListening);
      proxyServer.listen(proxyPort, '127.0.0.1', onListening);
      process.once('SIGTERM', () => {
        server.close(() => {
          providerServer.close();
          proxyServer.close();
          process.exit(0);
        });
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
      providerToken: VALID_PROVIDER_TOKEN,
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
    expect(buildManagedLocalWorkerGatewayJavaEnv(handle)).toMatchObject({
      QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_URL: `http://127.0.0.1:${providerPort}`,
      QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_TOKEN: VALID_PROVIDER_TOKEN,
      QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_ID: 'worker-gateway',
      QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED: 'true',
      QWEN_MANAGED_AGENT_EXTERNAL_OWNER_RECOVERY_ENABLED: 'true',
    });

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
      providerToken: VALID_PROVIDER_TOKEN,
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
      const net = require('node:net');
      const publicPort = Number(process.env.WORKER_GATEWAY_PUBLIC_PORT);
      const providerPort = Number(process.env.WORKER_GATEWAY_PROVIDER_PORT);
      const proxyPort = Number(process.env.WORKER_GATEWAY_PROXY_PORT);
      process.on('SIGTERM', () => {});
      const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      });
      const providerServer = net.createServer();
      const proxyServer = net.createServer();
      let listening = 0;
      const onListening = () => {
        listening += 1;
        if (listening === 3) {
          process.stdout.write(
            '[worker-gateway] listening public=http://127.0.0.1:' + publicPort +
            ' provider=http://127.0.0.1:' + providerPort +
            ' proxy=http://127.0.0.1:' + proxyPort + '\\n',
          );
        }
      };
      server.listen(publicPort, '127.0.0.1', onListening);
      providerServer.listen(providerPort, '127.0.0.1', onListening);
      proxyServer.listen(proxyPort, '127.0.0.1', onListening);
    `;

    const config = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      command: process.execPath,
      args: ['-e', stubbornScript],
      publicPort,
      providerPort,
      proxyPort,
      providerToken: VALID_PROVIDER_TOKEN,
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

  it('rejects host port/credential injection and colliding spawn bind ports while accepting IPv6 literals', () => {
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: process.execPath,
        publicHost: '127.0.0.1:9999',
      }),
    ).toThrow(/expected a hostname, IPv4, or IPv6 literal without a port/);

    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: process.execPath,
        publicHost: 'user@127.0.0.1',
      }),
    ).toThrow(/Invalid worker gateway publicHost/);

    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: process.execPath,
        publicPort: 18880,
        providerPort: 18880,
        proxyPort: 18882,
      }),
    ).toThrow(/publicPort \(18880\) conflicts with providerPort \(18880\)/);

    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: process.execPath,
        publicHost: '0.0.0.0',
        managementToken: VALID_PROVIDER_TOKEN,
        publicPort: 18881,
        providerHost: '127.0.0.1',
        providerPort: 18881,
        proxyPort: 18882,
      }),
    ).toThrow(/publicPort \(18881\) conflicts with providerPort \(18881\)/);

    const ipv6 = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      entryPath: process.execPath,
      publicHost: '[::1]',
      publicPort: 18890,
      providerHost: '::1',
      providerPort: 18891,
      proxyHost: '::1',
      proxyPort: 18892,
    });
    expect(ipv6.mode).toBe('spawn');
    if (ipv6.mode === 'spawn') {
      expect(ipv6.publicUrl).toBe('http://[::1]:18890');
      expect(ipv6.providerUrl).toBe('http://[::1]:18891');
      expect(ipv6.proxyOrigin).toBe('http://[::1]:18892');
    }
  });

  it('rejects missing management token for wildcard hosts, path-bearing proxy origins, weak tokens, and missing entry files', async () => {
    const base = {
      enabled: true,
      entryPath: process.execPath,
      providerToken: VALID_PROVIDER_TOKEN,
    };
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        ...base,
        publicHost: '0.0.0.0',
      }),
    ).toThrow(/managementToken/);
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        ...base,
        publicHost: '0.0.0.0',
        managementToken: VALID_PROVIDER_TOKEN,
      }),
    ).not.toThrow();
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        ...base,
        proxyOrigin: 'https://proxy.example.test/prefix',
      }),
    ).toThrow(/must not contain path/);
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        ...base,
        proxyOrigin: 'https://proxy.example.test/',
      }),
    ).toThrow(/trailing slash/);
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        ...base,
        providerToken: 'spawn_tok_1',
      }),
    ).toThrow(/16-4096 safe characters/);
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        ...base,
        providerToken: 'replace-with-a-random-token',
      }),
    ).toThrow(/replace-/);
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        ...base,
        entryPath: '/definitely/missing/worker-gateway-cli.js',
      }),
    ).toThrow(/entry file does not exist/);
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig(
        {
          enabled: true,
          entryPath: 'worker-gateway-cli.js',
          publicHost: '127.0.0.1',
        },
        {},
        '/definitely/missing/cwd',
      ),
    ).toThrow(/entry file does not exist/);

    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wg-relative-entry-'));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));
    const relativeEntry = 'worker-gateway-cli.js';
    await writeFile(path.join(tempDir, relativeEntry), '// fixture\n', 'utf8');
    const relativeConfig = resolveManagedLocalWorkerGatewayConfig(
      {
        enabled: true,
        entryPath: relativeEntry,
        publicHost: '127.0.0.1',
        providerToken: VALID_PROVIDER_TOKEN,
      },
      {},
      tempDir,
    );
    expect(relativeConfig.mode).toBe('spawn');
    if (relativeConfig.mode === 'spawn') {
      expect(relativeConfig.args).toEqual([relativeEntry]);
    }
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        url: 'https://gateway.example.test',
        proxyOrigin: 'https://proxy.example.test/prefix',
      }),
    ).toThrow(/must not contain path/);
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        url: 'https://gateway.example.test',
        providerToken: 'tiny',
      }),
    ).not.toThrow();
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        url: 'https://gateway.example.test',
        providerUrl: 'http://127.0.0.1:8781',
        providerToken: 'tiny',
      }),
    ).toThrow(/16-4096 safe characters/);
  });

  it('creates missing dbPath parent directory before spawning, enforces bounded /healthz body, respects pre-aborted signal, and reports unexpected exit', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wg-spawn-dir-'));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));

    // 1. Pre-aborted signal never invokes spawnImpl or creates dbPath directory
    const aborted = new AbortController();
    aborted.abort();
    const spawnSpy = vi.fn();
    const abortedConfig = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      dataDirectory: path.join(tempDir, 'aborted-run'),
      entryPath: process.execPath,
      publicPort: 18910,
      providerPort: 18911,
      proxyPort: 18912,
    });
    await expect(
      startManagedLocalWorkerGateway(abortedConfig, {
        signal: aborted.signal,
        spawnImpl:
          spawnSpy as unknown as typeof import('node:child_process').spawn,
      }),
    ).rejects.toThrow(/startup aborted/);
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(
      existsSync(path.join(tempDir, 'aborted-run', 'worker-gateway')),
    ).toBe(false);

    // 2. Bounded /healthz body rejects oversized payloads
    const oversizedServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/plain');
      res.end('x'.repeat(MAX_WORKER_GATEWAY_HEALTH_BODY_BYTES + 1024));
    });
    await new Promise<void>((resolve) =>
      oversizedServer.listen(0, '127.0.0.1', () => resolve()),
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => oversizedServer.close(() => resolve())),
    );
    const overAddr = oversizedServer.address();
    const overPort =
      typeof overAddr === 'object' && overAddr ? overAddr.port : 0;
    const overHealth = await probeWorkerGatewayHealth(
      `http://127.0.0.1:${overPort}`,
    );
    expect(overHealth.ok).toBe(false);
    expect(overHealth.error).toContain('byte limit');

    // 2b. /healthz does not follow HTTP redirects (manual redirect policy)
    let redirectTargetHits = 0;
    const redirectServer = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        res.statusCode = 302;
        res.setHeader('Location', '/secret-internal');
        res.end();
        return;
      }
      redirectTargetHits += 1;
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) =>
      redirectServer.listen(0, '127.0.0.1', () => resolve()),
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => redirectServer.close(() => resolve())),
    );
    const redirAddr = redirectServer.address();
    const redirPort =
      typeof redirAddr === 'object' && redirAddr ? redirAddr.port : 0;
    const redirHealth = await probeWorkerGatewayHealth(
      `http://127.0.0.1:${redirPort}`,
    );
    expect(redirHealth.ok).toBe(false);
    expect(redirHealth.status).toBe(302);
    expect(redirectTargetHits).toBe(0);

    // 3. Real spawn creates dbPath parent dir and surfaces unexpected exit
    const publicPort = await allocateFreePort();
    const providerPort = await allocateFreePort();
    const proxyPort = await allocateFreePort();
    const nestedDataDir = path.join(tempDir, 'live-run');
    const exitScript = `
      const http = require('node:http');
      const net = require('node:net');
      const fs = require('node:fs');
      const path = require('node:path');
      const publicPort = Number(process.env.WORKER_GATEWAY_PUBLIC_PORT);
      const providerPort = Number(process.env.WORKER_GATEWAY_PROVIDER_PORT);
      const proxyPort = Number(process.env.WORKER_GATEWAY_PROXY_PORT);
      const dbDir = path.dirname(process.env.WORKER_GATEWAY_DB_PATH);
      const server = http.createServer((req, res) => {
        if (req.url === '/healthz') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: fs.existsSync(dbDir) }));
          return;
        }
        if (req.url === '/crash') {
          res.end('bye');
          setTimeout(() => process.exit(7), 20);
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      const providerServer = net.createServer();
      const proxyServer = net.createServer();
      let listening = 0;
      const onListening = () => {
        listening += 1;
        if (listening === 3) {
          process.stdout.write(
            '[worker-gateway] listening public=http://127.0.0.1:' + publicPort +
            ' provider=http://127.0.0.1:' + providerPort +
            ' proxy=http://127.0.0.1:' + proxyPort + '\\n',
          );
        }
      };
      server.listen(publicPort, '127.0.0.1', onListening);
      providerServer.listen(providerPort, '127.0.0.1', onListening);
      proxyServer.listen(proxyPort, '127.0.0.1', onListening);
    `;
    let unexpectedExitCode: number | null | undefined;
    let resolveExit!: () => void;
    const exitSeen = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const cfg = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      dataDirectory: nestedDataDir,
      command: process.execPath,
      args: ['-e', exitScript],
      publicPort,
      providerPort,
      proxyPort,
      providerToken: VALID_PROVIDER_TOKEN,
    });
    const handle = await startManagedLocalWorkerGateway(cfg, {
      readyTimeoutMs: 8_000,
      pollIntervalMs: 30,
      onUnexpectedExit: (code) => {
        unexpectedExitCode = code;
        resolveExit();
      },
    });
    cleanups.push(() => handle.stop());
    expect(existsSync(path.join(nestedDataDir, 'worker-gateway'))).toBe(true);
    expect(handle.getStatus().healthy).toBe(true);
    await fetch(`${handle.publicUrl}/crash`).catch(() => {});
    await exitSeen;
    expect(unexpectedExitCode).toBe(7);
    expect(handle.getStatus().healthy).toBe(false);
  });

  it('does not treat a pre-existing /healthz responder as spawn readiness (immediate and delayed response timings)', async () => {
    const createOccupiedServer = (delayMs: number) => {
      let healthHits = 0;
      const server = http.createServer((req, res) => {
        if (req.url === '/healthz') {
          healthHits += 1;
          const respond = () => {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ status: 'ok' }));
          };
          if (delayMs > 0) {
            setTimeout(respond, delayMs);
          } else {
            respond();
          }
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      return {
        server,
        getHealthHits: () => healthHits,
      };
    };

    const failingBindScript = `
      const http = require('node:http');
      const net = require('node:net');
      const publicPort = Number(process.env.WORKER_GATEWAY_PUBLIC_PORT);
      const providerPort = Number(process.env.WORKER_GATEWAY_PROVIDER_PORT);
      const proxyPort = Number(process.env.WORKER_GATEWAY_PROXY_PORT);
      const server = http.createServer((_req, res) => res.end('{}'));
      server.once('error', (err) => {
        process.stderr.write('bind failed: ' + err.code + '\\n');
        process.exit(1);
      });
      server.listen(publicPort, '127.0.0.1', () => {
        const providerServer = net.createServer();
        const proxyServer = net.createServer();
        let listening = 0;
        const ready = () => {
          listening += 1;
          if (listening === 2) {
            process.stdout.write(
              '[worker-gateway] listening public=http://127.0.0.1:' + publicPort +
              ' provider=http://127.0.0.1:' + providerPort +
              ' proxy=http://127.0.0.1:' + proxyPort + '\\n',
            );
          }
        };
        providerServer.listen(providerPort, '127.0.0.1', ready);
        proxyServer.listen(proxyPort, '127.0.0.1', ready);
      });
      process.on('SIGTERM', () => process.exit(0));
    `;

    for (const delayMs of [0, 150]) {
      const occupied = createOccupiedServer(delayMs);
      await new Promise<void>((resolve) =>
        occupied.server.listen(0, '127.0.0.1', () => resolve()),
      );
      cleanups.push(
        () =>
          new Promise<void>((resolve) =>
            occupied.server.close(() => resolve()),
          ),
      );
      const addr = occupied.server.address();
      const occupiedPort = typeof addr === 'object' && addr ? addr.port : 0;
      const providerPort = await allocateFreePort();
      const proxyPort = await allocateFreePort();

      const config = resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        command: process.execPath,
        args: ['-e', failingBindScript],
        publicPort: occupiedPort,
        providerPort,
        proxyPort,
        providerToken: VALID_PROVIDER_TOKEN,
      });

      await expect(
        startManagedLocalWorkerGateway(config, {
          readyTimeoutMs: 3_000,
          pollIntervalMs: 20,
        }),
      ).rejects.toThrow(
        /exited prematurely \(exit code 1\): bind failed: EADDRINUSE/,
      );
      expect(occupied.getHealthHits()).toBe(0);
    }
  });

  it('accepts the gateway listening announcement for wildcard bind hosts normalized to 127.0.0.1', async () => {
    const publicPort = await allocateFreePort();
    const providerPort = await allocateFreePort();
    const proxyPort = await allocateFreePort();
    const config = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      publicHost: '0.0.0.0',
      publicPort,
      providerHost: '::',
      providerPort,
      proxyHost: '::',
      proxyPort,
      entryPath: process.execPath,
      managementToken: VALID_PROVIDER_TOKEN,
      providerToken: VALID_PROVIDER_TOKEN,
    });
    const child =
      new EventEmitter() as unknown as import('node:child_process').ChildProcess;
    Object.assign(child, {
      pid: 12345,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    child.kill = vi.fn(() => {
      child.emit('exit', 0, 'SIGTERM');
      return true;
    });
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    const spawnImpl = (() => {
      setImmediate(() => {
        (child.stdout as PassThrough).write(
          `[worker-gateway] listening public=http://127.0.0.1:${publicPort} provider=http://127.0.0.1:${providerPort} proxy=http://127.0.0.1:${proxyPort}\n`,
        );
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;
    const handle = await startManagedLocalWorkerGateway(config, {
      spawnImpl,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      readyTimeoutMs: 1_000,
      pollIntervalMs: 10,
    });
    expect(handle.getStatus().healthy).toBe(true);
    await handle.stop();
  });

  it('fails when a spawned child announces listening and then exits before health readiness completes', async () => {
    const publicPort = await allocateFreePort();
    const providerPort = await allocateFreePort();
    const proxyPort = await allocateFreePort();

    const announceThenExitScript = `
      const http = require('node:http');
      const net = require('node:net');
      const publicPort = Number(process.env.WORKER_GATEWAY_PUBLIC_PORT);
      const providerPort = Number(process.env.WORKER_GATEWAY_PROVIDER_PORT);
      const proxyPort = Number(process.env.WORKER_GATEWAY_PROXY_PORT);
      const server = http.createServer((_req, res) => {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.end(JSON.stringify({ ok: true }));
          }
        }, 500);
      });
      const providerServer = net.createServer();
      const proxyServer = net.createServer();
      let listening = 0;
      const onListening = () => {
        listening += 1;
        if (listening === 3) {
          process.stdout.write(
            '[worker-gateway] listening public=http://127.0.0.1:' + publicPort +
            ' provider=http://127.0.0.1:' + providerPort +
            ' proxy=http://127.0.0.1:' + proxyPort + '\\n',
          );
          setTimeout(() => {
            process.stderr.write('late crash after listen\\n');
            process.exit(3);
          }, 30);
        }
      };
      server.listen(publicPort, '127.0.0.1', onListening);
      providerServer.listen(providerPort, '127.0.0.1', onListening);
      proxyServer.listen(proxyPort, '127.0.0.1', onListening);
    `;

    const config = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      command: process.execPath,
      args: ['-e', announceThenExitScript],
      publicPort,
      providerPort,
      proxyPort,
      providerToken: VALID_PROVIDER_TOKEN,
    });

    await expect(
      startManagedLocalWorkerGateway(config, {
        readyTimeoutMs: 3_000,
        pollIntervalMs: 20,
        healthTimeoutMs: 1_000,
      }),
    ).rejects.toThrow(
      /exited prematurely \(exit code 3\): late crash after listen/,
    );
  });

  it('emits workerGateway status in collectManagedLocalOpsStatus only when opted in', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wg-ops-status-'));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));

    const baseOpts = {
      javaUrl: 'http://127.0.0.1:19999',
      signingKey: 'test-signing-key-1234',
      tenantId: 'tenant-1',
      actorId: 'actor-1',
      productScope: 'local:test',
      agentId: 'qwen-code',
      dataDirectory: tempDir,
      localOps: {
        startedAt: '2026-12-23T00:00:00.000Z',
      },
    };
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ status: 'UP' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const withoutGw = await collectManagedLocalOpsStatus(baseOpts, {
      fetchImpl: mockFetch,
    });
    expect('workerGateway' in withoutGw).toBe(false);

    const withGw = await collectManagedLocalOpsStatus(
      {
        ...baseOpts,
        localOps: {
          ...baseOpts.localOps,
          probeWorkerGatewayStatus: async () => ({
            enabled: true,
            mode: 'external',
            healthy: true,
            publicUrl: 'http://127.0.0.1:8780',
          }),
        },
      },
      { fetchImpl: mockFetch },
    );
    expect(withGw.workerGateway).toEqual({
      enabled: true,
      mode: 'external',
      healthy: true,
      publicUrl: 'http://127.0.0.1:8780',
    });
  });
});
