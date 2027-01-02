/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readDaemonDiscoveries } from './daemon-discovery.js';
import {
  isAllowedLoopbackHost,
  startManagedLocalGateway,
  type ManagedLocalGatewayHandle,
} from './managed-local-gateway.js';
import { loadServingTlsFiles } from './serving-tls-options.js';
import { TEST_TLS_CERT, TEST_TLS_KEY } from './test-tls-cert.js';

const BROWSER_TOKEN = 'managed-only-browser-token-123456';
const SIGNING_KEY = '0123456789abcdef0123456789abcdef';
const INTERNAL_SECRET = 'internal-secret-must-never-leak-9999';

function sendRawUpgrade(input: {
  protocol: 'http' | 'https';
  port: number;
  targetPath: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; protocol?: string; echoed?: string }> {
  return new Promise((resolve, reject) => {
    const requestFn = input.protocol === 'https' ? httpsRequest : httpRequest;
    const req = requestFn({
      host: '127.0.0.1',
      port: input.port,
      path: input.targetPath,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        ...input.headers,
      },
      ...(input.protocol === 'https' ? { rejectUnauthorized: false } : {}),
    });
    req.on('upgrade', (res, socket) => {
      let received = '';
      socket.once('data', (chunk: Buffer) => {
        received = chunk.toString('utf8');
        socket.destroy();
        resolve({
          status: res.statusCode ?? 101,
          protocol: res.headers['sec-websocket-protocol'],
          echoed: received,
        });
      });
      socket.write('ping-managed-only');
    });
    req.on('response', (res) => {
      res.resume();
      res.socket?.destroy();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on('error', reject);
    req.end();
  });
}

function sendHttpsGet(
  port: number,
  targetPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        path: targetPath,
        method: 'GET',
        headers,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('managed-local pure gateway', () => {
  let rootDir: string;
  let webShellDir: string;
  let dataDir: string;
  let discoveryDir: string;
  let javaServer: HttpServer;
  let javaUrl: string;
  let gateway: ManagedLocalGatewayHandle | undefined;
  let blockers: HttpServer[] = [];
  const javaUpgradeSockets = new Set<Duplex>();
  const javaCalls: Array<{
    method?: string;
    url?: string;
    headers: IncomingMessage['headers'];
    body: string;
  }> = [];
  const javaUpgrades: Array<{
    url?: string;
    headers: IncomingMessage['headers'];
  }> = [];

  beforeEach(async () => {
    javaCalls.length = 0;
    javaUpgrades.length = 0;
    blockers = [];
    rootDir = await mkdtemp(path.join(tmpdir(), 'qwen-managed-only-gw-'));
    webShellDir = path.join(rootDir, 'web-shell');
    dataDir = path.join(rootDir, 'managed-local');
    discoveryDir = path.join(rootDir, 'daemon-discovery');
    await mkdir(path.join(webShellDir, 'assets'), { recursive: true });
    await mkdir(path.join(dataDir, 'logs'), { recursive: true });
    await mkdir(path.join(dataDir, 'database'), { recursive: true });
    await mkdir(path.join(dataDir, 'harness'), { recursive: true });
    await mkdir(path.join(dataDir, 'runtime'), { recursive: true });
    await writeFile(
      path.join(webShellDir, 'index.html'),
      '<html><head><title>Qwen</title></head><body>WebShell</body></html>',
    );
    await writeFile(
      path.join(webShellDir, 'assets', 'app-12345678.js'),
      'console.log("app");',
    );
    await writeFile(
      path.join(dataDir, 'logs', 'server.log'),
      `booted with secret=${INTERNAL_SECRET} token=${BROWSER_TOKEN}\nready\n`,
    );

    javaServer = createHttpServer(
      async (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        javaCalls.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        if (req.url === '/actuator/health/readiness') {
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              status: 'UP',
              components: { readinessState: { status: 'UP' } },
            }),
          );
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ echoedPath: req.url, ok: true }));
      },
    );
    javaServer.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
      javaUpgradeSockets.add(socket);
      socket.once('close', () => javaUpgradeSockets.delete(socket));
      javaUpgrades.push({ url: req.url, headers: req.headers });
      const offered = (req.headers['sec-websocket-protocol'] ?? '')
        .split(',')[0]
        ?.trim();
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
          ...(offered ? [`Sec-WebSocket-Protocol: ${offered}`] : []),
          '',
          '',
        ].join('\r\n'),
      );
      socket.once('data', (chunk: Buffer) => {
        socket.write(`java:${req.url}:${chunk.toString('utf8')}`);
      });
    });
    await new Promise<void>((resolve) =>
      javaServer.listen(0, '127.0.0.1', resolve),
    );
    const addr = javaServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing java port');
    javaUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
    for (const blocker of blockers) {
      blocker.closeAllConnections();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
    blockers = [];
    for (const socket of javaUpgradeSockets) {
      socket.destroy();
    }
    javaUpgradeSockets.clear();
    javaServer.closeAllConnections();
    await new Promise<void>((resolve) => javaServer.close(() => resolve()));
    await rm(rootDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function startGateway(
    overrides: Partial<Parameters<typeof startManagedLocalGateway>[0]> = {},
  ) {
    return startManagedLocalGateway({
      port: 0,
      hostname: '127.0.0.1',
      token: BROWSER_TOKEN,
      dataDirectory: dataDir,
      webShellDir,
      discoveryDir,
      qwenCodeVersion: '0.30.6-test',
      managedLocalWeb: {
        javaUrl,
        signingKey: SIGNING_KEY,
        tenantId: 'tenant-local',
        actorId: 'owner',
        productScope: 'local:test-install',
        agentId: 'qwen-code',
        approvalMode: 'auto-edit',
        dataDirectory: dataDir,
        localOps: {
          startedAt: new Date(Date.now() - 5_000).toISOString(),
          javaPid: process.pid,
          harnessPid: process.pid,
          redactedSecrets: [BROWSER_TOKEN, INTERNAL_SECRET, SIGNING_KEY],
        },
      },
      ...overrides,
    });
  }

  function authedFetch(targetPath: string, init: RequestInit = {}) {
    return fetch(`${gateway!.url}${targetPath}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${BROWSER_TOKEN}`,
        ...init.headers,
      },
    });
  }

  it('returns JSON for release parser errors without forwarding the body', async () => {
    gateway = await startGateway();
    for (const [body, status] of [
      ['{"ids":', 400],
      [JSON.stringify({ ids: ['a'.repeat(128 * 1024)] }), 413],
    ] as const) {
      const response = await authedFetch('/managed/local/resources/release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      expect(response.status).toBe(status);
      expect(response.headers.get('content-type')).toContain(
        'application/json',
      );
      expect(await response.json()).toEqual({ error: 'invalid_resources' });
    }
    expect(javaCalls).toEqual([]);
  });

  it('serves static WebShell, enforces bearer auth, exposes process-global routes, blocks legacy daemon routes, and manages discovery lifecycle', async () => {
    gateway = await startGateway({ managedOnlyWorkspaces: [rootDir] });

    // Public static assets work without auth and inject the managed-app marker.
    const indexHtml = await (await fetch(`${gateway.url}/`)).text();
    expect(indexHtml).toContain(
      '<meta name="qwen-managed-app" content="true">',
    );
    expect(indexHtml).not.toContain(BROWSER_TOKEN);
    expect(indexHtml).not.toContain(SIGNING_KEY);
    expect(
      await (await fetch(`${gateway.url}/assets/app-12345678.js`)).text(),
    ).toBe('console.log("app");');

    // Every API route requires a valid bearer token.
    for (const route of [
      '/health',
      '/capabilities',
      '/daemon/status',
      '/daemon/audit',
      '/managed/boot',
      '/managed/local/ops/status',
      '/managed/local/ops/logs?source=server',
    ]) {
      expect({
        route,
        status: (await fetch(`${gateway.url}${route}`)).status,
      }).toEqual({ route, status: 401 });
      expect({
        route,
        status: (
          await fetch(`${gateway.url}${route}`, {
            headers: { Authorization: 'Bearer wrong-token' },
          })
        ).status,
      }).toEqual({ route, status: 401 });
    }

    // Core daemon-compatible & Managed boot endpoints.
    expect(await (await authedFetch('/health')).json()).toEqual({
      status: 'ok',
    });
    expect(await (await authedFetch('/capabilities')).json()).toEqual({
      mode: 'managed',
      managedOnly: true,
    });
    const daemonStatus = await (await authedFetch('/daemon/status')).json();
    expect(daemonStatus).toMatchObject({
      v: 1,
      status: 'ok',
      daemon: {
        qwenCodeVersion: '0.30.6-test',
      },
      issues: [],
    });
    expect(typeof daemonStatus.daemon.uptimeMs).toBe('number');
    expect(daemonStatus.daemon.uptimeMs).toBeGreaterThanOrEqual(0);

    const boot = await (await authedFetch('/managed/boot')).json();
    expect(boot).toMatchObject({
      mode: 'managed',
      managedOnly: true,
      localOpsAvailable: true,
      agentId: 'qwen-code',
      productScope: 'local:test-install',
      enableWorkspaceBinding: true,
    });
    expect(boot).not.toHaveProperty('managedSubSessionBinding');
    expect(JSON.stringify(boot)).not.toContain(SIGNING_KEY);

    // Local diagnostics endpoints work with redacted logs.
    const opsStatusRes = await authedFetch('/managed/local/ops/status');
    expect(opsStatusRes.status).toBe(200);
    const opsStatus = await opsStatusRes.json();
    expect(opsStatus.java.status).toBe('up');
    expect(opsStatus.dataDirectory).toBe(dataDir);

    const opsLogsRes = await authedFetch(
      '/managed/local/ops/logs?source=server',
    );
    expect(opsLogsRes.status).toBe(200);
    const opsLogs = await opsLogsRes.json();
    const joinedLogs = opsLogs.lines.join('\n');
    expect(joinedLogs).toContain('ready');
    expect(joinedLogs).not.toContain(INTERNAL_SECRET);
    expect(joinedLogs).not.toContain(BROWSER_TOKEN);

    // Managed ACP HTTP proxy is mounted directly at /acp and sanitizes headers.
    const acpRes = await authedFetch('/acp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Qwen-Tenant-Id': 'spoofed-tenant',
        'X-Qwen-Actor-Id': 'spoofed-actor',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(acpRes.status).toBe(200);
    const acpCall = javaCalls.find((call) => call.url === '/acp');
    expect(acpCall).toBeDefined();
    expect(acpCall!.headers['x-qwen-tenant-id']).toBe('tenant-local');
    expect(acpCall!.headers['x-qwen-actor-id']).toBe('owner');
    expect(acpCall!.headers.authorization).toBeUndefined();
    expect(acpCall!.headers['x-qwen-signature']).toMatch(/^v1=[0-9a-f]{64}$/u);

    // Legacy Local Daemon routes are absent and never reach Java.
    const callsBeforeLegacy = javaCalls.length;
    for (const [method, legacyPath] of [
      ['POST', '/session'],
      ['GET', '/workspaces'],
      ['GET', '/file?path=secret'],
      ['POST', '/workspace/settings'],
      ['GET', '/managed/acp'],
    ] as const) {
      const res = await authedFetch(legacyPath, {
        method,
        headers: { Accept: 'text/html' },
      });
      expect({ method, legacyPath, status: res.status }).toEqual({
        method,
        legacyPath,
        status: 404,
      });
      expect(res.headers.get('Content-Type')).toContain('application/json');
      expect(await res.json()).toEqual({ error: 'not_found' });
    }
    expect(javaCalls.length).toBe(callsBeforeLegacy);

    // Discovery record was written with managedOnly: true and is cleaned on close().
    const discoveries = readDaemonDiscoveries(discoveryDir);
    expect(discoveries.invalid).toEqual([]);
    expect(discoveries.entries).toHaveLength(1);
    const expectedWorkspacesRoot = path.join(dataDir, 'workspaces');
    expect(discoveries.entries[0]!.record).toMatchObject({
      v: 1,
      pid: process.pid,
      port: gateway.port,
      hostname: '127.0.0.1',
      url: gateway.url,
      workspaces: [expectedWorkspacesRoot],
      startupWorkspaces: [expectedWorkspacesRoot],
      managedOnlyWorkspaces: [rootDir],
      primaryWorkspace: expectedWorkspacesRoot,
      auth: 'bearer',
      web: true,
      requireAuth: true,
      logPath: path.join(dataDir, 'logs', 'server.log'),
      auditLogPath: path.join(dataDir, 'logs', 'audit.log'),
      managedLocal: {
        enabled: true,
        dataDirectory: dataDir,
        approvalMode: 'auto-edit',
        managedOnly: true,
      },
    });

    await gateway.close();
    gateway = undefined;
    expect(readDaemonDiscoveries(discoveryDir).entries).toEqual([]);
  });

  it('persists the team restart marker in discovery', async () => {
    gateway = await startGateway({ team: true });
    expect(
      readDaemonDiscoveries(discoveryDir).entries[0]?.record.managedLocal,
    ).toMatchObject({ team: true, managedOnly: true, dataDirectory: dataDir });
  });

  it('honors QWEN_DAEMON_LOG_FILE=off in managed-only mode', async () => {
    vi.stubEnv('QWEN_DAEMON_LOG_FILE', 'off');
    gateway = await startGateway();
    expect((await authedFetch('/capabilities')).status).toBe(200);
    const discovery = readDaemonDiscoveries(discoveryDir).entries.find(
      (entry) => entry.record.port === gateway!.port,
    )?.record;
    expect(discovery?.logPath).toBe(path.join(dataDir, 'logs', 'server.log'));
    expect(discovery?.auditLogPath).toBeUndefined();
    for (const targetPath of ['/daemon/audit', '/daemon/audit?alerts=1']) {
      const res = await authedFetch(targetPath);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'audit_disabled' });
    }
    await gateway.close();
    gateway = undefined;
    await expect(
      stat(path.join(dataDir, 'logs', 'audit.log')),
    ).rejects.toThrow();
    await expect(
      stat(path.join(dataDir, 'logs', 'server.log')),
    ).resolves.toBeDefined();
  });

  it('records access history and WebSocket decisions for the managed-only gateway', async () => {
    gateway = await startGateway({
      allowOrigins: ['https://allowed.example'],
    });
    const auditPath = path.join(dataDir, 'logs', 'audit.log');

    expect((await fetch(`${gateway.url}/capabilities`)).status).toBe(401);
    expect((await authedFetch('/capabilities')).status).toBe(200);

    const acpUpgrade = await sendRawUpgrade({
      protocol: 'http',
      port: gateway.port,
      targetPath: '/acp',
      headers: {
        Host: `127.0.0.1:${gateway.port}`,
        Origin: `http://127.0.0.1:${gateway.port}`,
        'Sec-WebSocket-Protocol': 'qwen-bearer.ticket-audit',
      },
    });
    expect(acpUpgrade.status).toBe(101);

    const unknownUpgrade = await sendRawUpgrade({
      protocol: 'http',
      port: gateway.port,
      targetPath: '/managed/acp',
      headers: {
        Host: `127.0.0.1:${gateway.port}`,
        'Sec-WebSocket-Protocol': 'qwen-bearer.ticket-unknown',
      },
    });
    expect(unknownUpgrade.status).toBe(404);

    const noTicketUpgrade = await sendRawUpgrade({
      protocol: 'http',
      port: gateway.port,
      targetPath: '/acp',
      headers: { Host: `127.0.0.1:${gateway.port}` },
    });
    expect(noTicketUpgrade.status).toBe(404);

    const proxiedCreate = await authedFetch(
      '/api/agent/web-shell/v1/sessions/create',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    expect(proxiedCreate.status).toBeGreaterThanOrEqual(200);
    expect(proxiedCreate.status).toBeLessThan(500);

    const badOriginUpgrade = await sendRawUpgrade({
      protocol: 'http',
      port: gateway.port,
      targetPath: '/acp',
      headers: {
        Host: `127.0.0.1:${gateway.port}`,
        Origin: 'https://evil.example',
        'Sec-WebSocket-Protocol': 'qwen-bearer.ticket-origin',
      },
    });
    expect(badOriginUpgrade.status).toBe(403);
    for (const socket of javaUpgradeSockets) socket.destroy();

    await vi.waitFor(async () => {
      const snapshotRes = await authedFetch('/daemon/audit');
      expect(snapshotRes.status).toBe(200);
      const snapshot = await snapshotRes.json();
      expect(snapshot.active).toEqual([]);
      expect(snapshot.records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            route: '/capabilities',
            auth: 'bearer',
            status: 200,
            outcome: 'allowed',
          }),
          expect.objectContaining({
            route: '/capabilities',
            auth: 'rejected',
            status: 401,
            outcome: 'rejected',
          }),
          expect.objectContaining({
            transport: 'websocket',
            route: '/acp',
            auth: 'managed-ticket',
            status: 101,
            outcome: 'opened',
          }),
          expect.objectContaining({
            transport: 'websocket',
            route: '/acp',
            auth: 'managed-ticket',
            outcome: 'closed',
          }),
          expect.objectContaining({
            transport: 'websocket',
            route: '/managed/acp',
            status: 404,
            outcome: 'rejected',
          }),
          expect.objectContaining({
            transport: 'websocket',
            route: '/acp',
            status: 404,
            outcome: 'rejected',
          }),
          expect.objectContaining({
            transport: 'websocket',
            route: '/acp',
            status: 403,
            outcome: 'rejected',
          }),
          expect.objectContaining({
            route: '/api/agent/*',
            auth: 'bearer',
          }),
        ]),
      );
      expect(JSON.stringify(snapshot)).not.toContain(BROWSER_TOKEN);
    });

    await gateway.close();
    gateway = undefined;
    const file = await readFile(auditPath, 'utf8');
    expect(file).toContain('"route":"/capabilities"');
    expect(file).not.toContain(BROWSER_TOKEN);
    expect(file).not.toContain('ticket-audit');
  });

  it('forwards /acp and terminal WebSocket upgrades while enforcing Host and CSWSH Origin checks', async () => {
    gateway = await startGateway({
      allowOrigins: ['https://allowed.example'],
    });

    // /acp upgrade succeeds with ticket subprotocol and same-origin header.
    const acpUpgrade = await sendRawUpgrade({
      protocol: 'http',
      port: gateway.port,
      targetPath: '/acp',
      headers: {
        Host: `127.0.0.1:${gateway.port}`,
        Origin: `http://127.0.0.1:${gateway.port}`,
        'Sec-WebSocket-Protocol': 'qwen-bearer.ticket-acp-1',
      },
    });
    expect(acpUpgrade.status).toBe(101);
    expect(acpUpgrade.echoed).toBe('java:/acp:ping-managed-only');

    // Terminal upgrade succeeds with explicitly allowlisted origin.
    const termUpgrade = await sendRawUpgrade({
      protocol: 'http',
      port: gateway.port,
      targetPath: '/api/agent/web-shell/v1/sessions/sess-1/terminal',
      headers: {
        Host: `127.0.0.1:${gateway.port}`,
        Origin: 'https://allowed.example',
        'Sec-WebSocket-Protocol': 'qwen-bearer.ticket-term-1',
      },
    });
    expect(termUpgrade.status).toBe(101);
    expect(termUpgrade.echoed).toBe(
      'java:/api/agent/web-shell/v1/sessions/sess-1/terminal:ping-managed-only',
    );
    expect(javaUpgrades).toHaveLength(2);

    // Unknown WS upgrade path returns 404 without hitting Java.
    const unknownUpgrade = await sendRawUpgrade({
      protocol: 'http',
      port: gateway.port,
      targetPath: '/managed/acp',
      headers: {
        Host: `127.0.0.1:${gateway.port}`,
        'Sec-WebSocket-Protocol': 'qwen-bearer.ticket-wrong-path',
      },
    });
    expect(unknownUpgrade.status).toBe(404);

    // DNS-rebinding Host rejection on loopback (including userinfo authority spoofing).
    for (const badHostHeader of [
      `evil.example:${gateway.port}`,
      `user@127.0.0.1:${gateway.port}`,
    ]) {
      const badHost = await sendRawUpgrade({
        protocol: 'http',
        port: gateway.port,
        targetPath: '/acp',
        headers: {
          Host: badHostHeader,
          Origin: `http://127.0.0.1:${gateway.port}`,
          'Sec-WebSocket-Protocol': 'qwen-bearer.ticket-bad-host',
        },
      });
      expect({ badHostHeader, status: badHost.status }).toEqual({
        badHostHeader,
        status: 403,
      });
    }

    // Cross-site Origin and null Origin rejections.
    for (const badOrigin of ['https://evil.example', 'null']) {
      const rejected = await sendRawUpgrade({
        protocol: 'http',
        port: gateway.port,
        targetPath: '/acp',
        headers: {
          Host: `127.0.0.1:${gateway.port}`,
          Origin: badOrigin,
          'Sec-WebSocket-Protocol': 'qwen-bearer.ticket-bad-origin',
        },
      });
      expect({ badOrigin, status: rejected.status }).toEqual({
        badOrigin,
        status: 403,
      });
    }
    expect(javaUpgrades).toHaveLength(2);
  });

  it('retries nearby ports when the requested port is occupied', async () => {
    const blocker = createHttpServer((_req, res) => res.end('busy'));
    await new Promise<void>((resolve) =>
      blocker.listen(0, '127.0.0.1', resolve),
    );
    blockers.push(blocker);
    const addr = blocker.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing port');

    gateway = await startGateway({ port: addr.port });
    expect(gateway.port).toBeGreaterThan(addr.port);
    expect(gateway.port).toBeLessThanOrEqual(addr.port + 19);
    const health = await authedFetch('/health');
    expect(health.status).toBe(200);
  });

  it('serves HTTPS with TLS cert/key and enforces scheme-matched WSS Origin checks', async () => {
    const certPath = path.join(rootDir, 'cert.pem');
    const keyPath = path.join(rootDir, 'key.pem');
    await writeFile(certPath, TEST_TLS_CERT);
    await writeFile(keyPath, TEST_TLS_KEY);

    gateway = await startGateway({
      tlsFiles: loadServingTlsFiles(certPath, keyPath),
    });
    expect(gateway.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/u);

    const unauth = await sendHttpsGet(gateway.port, '/health');
    expect(unauth.status).toBe(401);

    const bootRes = await sendHttpsGet(gateway.port, '/managed/boot', {
      Authorization: `Bearer ${BROWSER_TOKEN}`,
    });
    expect(bootRes.status).toBe(200);
    expect(JSON.parse(bootRes.body)).toMatchObject({
      mode: 'managed',
      managedOnly: true,
      localOpsAvailable: true,
    });

    const opsRes = await sendHttpsGet(
      gateway.port,
      '/managed/local/ops/status',
      { Authorization: `Bearer ${BROWSER_TOKEN}` },
    );
    expect(opsRes.status).toBe(200);
    expect(JSON.parse(opsRes.body).java.status).toBe('up');

    // Scheme-matched HTTPS origin is allowed on WSS upgrade.
    const wssOk = await sendRawUpgrade({
      protocol: 'https',
      port: gateway.port,
      targetPath: '/acp',
      headers: {
        Host: `127.0.0.1:${gateway.port}`,
        Origin: `https://127.0.0.1:${gateway.port}`,
        'Sec-WebSocket-Protocol': 'qwen-bearer.ticket-wss-ok',
      },
    });
    expect(wssOk.status).toBe(101);
    expect(wssOk.echoed).toBe('java:/acp:ping-managed-only');

    // Downgraded HTTP origin on HTTPS/WSS socket is rejected.
    const wssBadScheme = await sendRawUpgrade({
      protocol: 'https',
      port: gateway.port,
      targetPath: '/acp',
      headers: {
        Host: `127.0.0.1:${gateway.port}`,
        Origin: `http://127.0.0.1:${gateway.port}`,
        'Sec-WebSocket-Protocol': 'qwen-bearer.ticket-wss-bad',
      },
    });
    expect(wssBadScheme.status).toBe(403);
  });

  it('serves pre-auth WebShell document navigations, /index.html, and /mcp-app-sandbox while leaving JSON/POST/unknown routes token-gated', async () => {
    gateway = await startGateway();

    // Direct /index.html shell load works pre-auth with managed marker.
    const indexHtmlRes = await fetch(`${gateway.url}/index.html`);
    expect(indexHtmlRes.status).toBe(200);
    expect(indexHtmlRes.headers.get('Content-Type')).toContain('text/html');
    expect(await indexHtmlRes.text()).toContain(
      '<meta name="qwen-managed-app" content="true">',
    );

    // Pre-auth document navigations for page paths & session deep links return HTML.
    for (const docPath of ['/settings', '/plugins', '/session/sess-123']) {
      const navRes = await fetch(`${gateway.url}${docPath}`, {
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Dest': 'document',
        },
      });
      expect(
        { docPath, status: navRes.status },
        `document nav ${docPath}`,
      ).toEqual({ docPath, status: 200 });
      expect(navRes.headers.get('Content-Type')).toContain('text/html');
      expect(await navRes.text()).toContain(
        '<meta name="qwen-managed-app" content="true">',
      );

      // Programmatic JSON fetches and writes on the same path stay 401.
      const jsonRes = await fetch(`${gateway.url}${docPath}`, {
        headers: { Accept: 'application/json' },
      });
      expect({ docPath, status: jsonRes.status }).toEqual({
        docPath,
        status: 401,
      });

      const postRes = await fetch(`${gateway.url}${docPath}`, {
        method: 'POST',
        headers: { Accept: 'text/html' },
      });
      expect({ docPath, status: postRes.status }).toEqual({
        docPath,
        status: 401,
      });
    }

    // Unknown document navigation and writes to /assets/* stay behind bearerAuth.
    const unknownNav = await fetch(`${gateway.url}/unknown-deep-link`, {
      headers: {
        Accept: 'text/html',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      },
    });
    expect(unknownNav.status).toBe(401);

    const postAsset = await fetch(`${gateway.url}/assets/app.js`, {
      method: 'POST',
    });
    expect(postAsset.status).toBe(401);

    // Pre-auth /mcp-app-sandbox returns 302 redirect to an isolated localhost origin.
    const sandboxRes = await fetch(
      `${gateway.url}/mcp-app-sandbox?hostOrigin=${encodeURIComponent(gateway.url)}`,
      { redirect: 'manual' },
    );
    expect(sandboxRes.status).toBe(302);
    expect(sandboxRes.headers.get('Location')).toMatch(
      /^http:\/\/[0-9a-f-]+\.localhost:\d+\/mcp-app-sandbox$/u,
    );

    // Cross-origin hostOrigin is rejected when not in --allow-origin.
    const sandboxEvil = await fetch(
      `${gateway.url}/mcp-app-sandbox?hostOrigin=${encodeURIComponent('https://evil.example')}`,
      { redirect: 'manual' },
    );
    expect(sandboxEvil.status).toBe(400);

    const sandboxDataEvil = await fetch(
      `${gateway.url}/mcp-app-sandbox?mode=data&hostOrigin=${encodeURIComponent('https://evil.example')}`,
    );
    expect(sandboxDataEvil.status).toBe(400);
  });

  it('matches dual-track /mcp-app-sandbox wildcard allow-origin, extension frame-ancestors, and case-insensitive boundHost', async () => {
    // Pins lowercased boundHost for non-builtin mixed-case loopback aliases.
    expect(
      isAllowedLoopbackHost(
        'custom-loop.local:4170',
        'Custom-Loop.Local',
        4170,
      ),
    ).toBe(true);
    expect(
      isAllowedLoopbackHost('evil.local:4170', 'Custom-Loop.Local', 4170),
    ).toBe(false);

    // 1. Extension allow-origins forward only extension origins into WebShell frame-ancestors.
    gateway = await startGateway({
      allowOrigins: [
        'chrome-extension://abcdefghijklmnop',
        'https://other.example',
      ],
    });
    const extRootRes = await fetch(`${gateway.url}/`);
    expect(extRootRes.status).toBe(200);
    const csp = extRootRes.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain(
      'frame-ancestors chrome-extension://abcdefghijklmnop',
    );
    expect(csp).not.toContain('https://other.example');
    expect(extRootRes.headers.get('X-Frame-Options')).toBeNull();
    await gateway.close();
    gateway = undefined;

    // 2. Wildcard --allow-origin '*' matches dual-track createServeApp for /mcp-app-sandbox
    //    while keeping WebSocket CSRF origin checking strict (still 403 on cross-origin WS).
    gateway = await startGateway({ allowOrigins: ['*'] });
    const wildcardSandboxRes = await fetch(
      `${gateway.url}/mcp-app-sandbox?mode=data&hostOrigin=${encodeURIComponent('https://remote.example')}`,
    );
    expect(wildcardSandboxRes.status).toBe(200);
    expect(
      wildcardSandboxRes.headers.get('Content-Security-Policy') ?? '',
    ).toContain('sandbox allow-scripts');
    expect(await wildcardSandboxRes.text()).toContain('https://remote.example');

    const wildcardWsReject = await sendRawUpgrade({
      protocol: 'http',
      port: gateway.port,
      targetPath: '/acp',
      headers: {
        Host: `127.0.0.1:${gateway.port}`,
        Origin: 'https://remote.example',
        'Sec-WebSocket-Protocol': 'qwen-bearer.ticket-wildcard-ws',
      },
    });
    expect(wildcardWsReject.status).toBe(403);
  });

  it('normalizes bracketed IPv6 hostnames ([::1]) when binding and serves /health', async () => {
    try {
      gateway = await startGateway({ hostname: '[::1]' });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') {
        // Host kernel has IPv6 disabled; syntax normalization still must not throw ENOTFOUND.
        return;
      }
      throw error;
    }

    expect(gateway.url).toBe(`http://[::1]:${gateway.port}`);
    const unauth = await fetch(`${gateway.url}/health`);
    expect(unauth.status).toBe(401);
    const authed = await authedFetch('/health');
    expect(authed.status).toBe(200);
    expect(await authed.json()).toEqual({ status: 'ok' });

    const discoveries = readDaemonDiscoveries(discoveryDir);
    expect(discoveries.entries).toHaveLength(1);
    expect(discoveries.entries[0]!.record).toMatchObject({
      hostname: '[::1]',
      url: `http://[::1]:${gateway.port}`,
      managedLocal: {
        enabled: true,
        dataDirectory: dataDir,
        approvalMode: 'auto-edit',
        managedOnly: true,
      },
    });
  });

  it('rejects a mismatched expected bound address before publishing discovery', async () => {
    const stdoutWrites: string[] = [];
    const stderrWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutWrites.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    await expect(startGateway({ expectedBoundAddress: '::1' })).rejects.toThrow(
      'trusted-local could not confirm the bound loopback address.',
    );
    expect(readDaemonDiscoveries(discoveryDir).entries).toEqual([]);
    expect(stdoutWrites.join('')).not.toContain('WebShell:');
    expect(stderrWrites.join('')).not.toContain('WebShell:');
  });

  it('publishes sanitized MySQL metadata in daemon discovery without leaking secrets', async () => {
    gateway = await startGateway({
      managedLocalWeb: {
        javaUrl,
        signingKey: SIGNING_KEY,
        tenantId: 'tenant-local',
        actorId: 'owner',
        productScope: 'local:test-install',
        agentId: 'qwen-code',
        approvalMode: 'default',
        dataDirectory: dataDir,
        localOps: {
          startedAt: new Date(Date.now() - 5_000).toISOString(),
          javaPid: process.pid,
          harnessPid: process.pid,
          databaseEngine: 'mysql',
          databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
          databasePasswordProtected: true,
          redactedSecrets: [BROWSER_TOKEN, INTERNAL_SECRET, SIGNING_KEY],
        },
      },
    });

    const discoveries = readDaemonDiscoveries(discoveryDir);
    expect(discoveries.entries).toHaveLength(1);
    expect(discoveries.entries[0]!.record.managedLocal).toEqual({
      enabled: true,
      dataDirectory: dataDir,
      approvalMode: 'default',
      managedOnly: true,
      databaseEngine: 'mysql',
      databaseTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
      databasePasswordProtected: true,
    });
    const raw = JSON.stringify(discoveries.entries[0]!.record);
    expect(raw).not.toContain(BROWSER_TOKEN);
    expect(raw).not.toContain(INTERNAL_SECRET);
    expect(raw).not.toContain(SIGNING_KEY);
  });

  it('disposes a cached image-proxy agent when the gateway closes', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    vi.stubEnv('https_proxy', 'http://127.0.0.1:10809');
    vi.stubEnv('http_proxy', '');
    vi.stubEnv('no_proxy', '');
    vi.stubEnv('NO_PROXY', '');
    const realFetch = globalThis.fetch.bind(globalThis);
    let upstreamDispatcher: { destroy: () => Promise<void> } | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.startsWith('https://93.184.216.34/')) {
        upstreamDispatcher = (
          init as RequestInit & {
            dispatcher?: { destroy: () => Promise<void> };
          }
        ).dispatcher;
        return new Response(png, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return realFetch(input, init);
    });
    gateway = await startGateway();
    const response = await authedFetch(
      `/image-proxy?url=${encodeURIComponent('https://93.184.216.34/shot.png')}`,
    );
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect(upstreamDispatcher).toBeDefined();
    const destroySpy = vi.spyOn(upstreamDispatcher!, 'destroy');
    await gateway.close();
    expect(destroySpy).toHaveBeenCalled();
    gateway = undefined;
  });
});
