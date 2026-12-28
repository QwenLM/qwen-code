/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runQwenServe } from './run-qwen-serve.js';
import { createServeApp } from './server.js';
import { TEST_TLS_CERT, TEST_TLS_KEY } from './test-tls-cert.js';

interface RecordedJavaRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

function sendHttpsRequest(
  port: number,
  targetPath: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{
  status: number;
  headers: IncomingMessage['headers'];
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        path: targetPath,
        method: options.method ?? 'GET',
        headers: options.headers,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function sendHttpsUpgrade(
  port: number,
  targetPath: string,
  headers: Record<string, string>,
): Promise<{
  status: number;
  protocol?: string;
  echoed?: string;
}> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: '127.0.0.1',
      port,
      path: targetPath,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
      rejectUnauthorized: false,
    });
    req.on('upgrade', (res, socket) => {
      let received = '';
      socket.on('data', (chunk: Buffer) => {
        received += chunk.toString('utf8');
        if (received.includes('echo:ping')) {
          socket.destroy();
          resolve({
            status: res.statusCode ?? 0,
            protocol: res.headers['sec-websocket-protocol'],
            echoed: received,
          });
        }
      });
      socket.write('ping');
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Managed local front-door HTTPS, non-loopback, multi-workspace, and WSS compatibility', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('still enforces requireAuth, token, and non-hosted-harness profile even with non-loopback hostname', () => {
    const managedLocalWeb = {
      javaUrl: 'http://127.0.0.1:5011',
      signingKey: 'private-signing-key',
      tenantId: 'local-inst',
      actorId: 'local-user',
      productScope: 'local:inst',
      agentId: 'qwen-code',
    };
    expect(() =>
      createServeApp(
        {
          hostname: '0.0.0.0',
          mode: 'http-bridge',
          port: 0,
          workspace: process.cwd(),
          token: 'browser-token',
          requireAuth: false,
        },
        () => 0,
        { managedLocalWeb },
      ),
    ).toThrow(/Managed local WebShell requires an authenticated daemon/u);

    expect(() =>
      createServeApp(
        {
          hostname: '0.0.0.0',
          mode: 'http-bridge',
          port: 0,
          workspace: process.cwd(),
          requireAuth: true,
        },
        () => 0,
        { managedLocalWeb },
      ),
    ).toThrow(/requireAuth requires a non-empty bearer token/u);

    expect(() =>
      createServeApp(
        {
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          port: 0,
          profile: 'hosted-harness',
          hostedHarnessCapabilityDigest: `sha256:${'a'.repeat(64)}`,
          serveWebShell: false,
          workspace: process.cwd(),
          token: 'browser-token',
          requireAuth: true,
        },
        () => 0,
        { managedLocalWeb },
      ),
    ).toThrow(/Managed local WebShell requires an authenticated daemon/u);

    expect(() =>
      createServeApp(
        {
          hostname: '0.0.0.0',
          mode: 'http-bridge',
          port: 0,
          workspace: process.cwd(),
          token: 'browser-token',
          requireAuth: true,
        },
        () => 0,
        { managedLocalWeb, remoteOAuth: {} as never },
      ),
    ).toThrow(/does not support remote OAuth/u);

    expect(() =>
      createServeApp(
        {
          hostname: '0.0.0.0',
          mode: 'http-bridge',
          port: 0,
          workspace: process.cwd(),
          token: 'browser-token',
          requireAuth: true,
        },
        () => 0,
        {
          managedLocalWeb: {
            ...managedLocalWeb,
            javaUrl: 'http://10.0.0.2:5011',
          },
        },
      ),
    ).toThrow(/loopback HTTP origin/u);

    // A non-hosted-harness managed front door with QWEN_SERVE_ACP_HTTP=0 still
    // hits the dispatcher rejection; the hosted-harness profile above is
    // rejected earlier with the authenticated-daemon message.
    vi.stubEnv('QWEN_SERVE_ACP_HTTP', '0');
    expect(() =>
      createServeApp(
        {
          hostname: '0.0.0.0',
          mode: 'http-bridge',
          port: 0,
          workspace: process.cwd(),
          token: 'browser-token',
          requireAuth: true,
        },
        () => 0,
        { managedLocalWeb },
      ),
    ).toThrow(/requires the ACP WebSocket dispatcher/u);
  });

  it('serves HTTPS non-loopback Managed boot/REST/SSE/WSS and multi-workspace Local Daemon with strict auth and Origin checks', async () => {
    vi.stubEnv('QWEN_SERVER_TOKEN', '');
    const tmpDir = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'managed-https-fd-')),
    );
    vi.stubEnv(
      'QWEN_SERVE_OAUTH_CONFIG',
      path.join(tmpDir, 'absent-oauth-config.json'),
    );
    const wsPrimary = path.join(tmpDir, 'ws-primary');
    const wsSecondary = path.join(tmpDir, 'ws-secondary');
    const certPath = path.join(tmpDir, 'cert.pem');
    const keyPath = path.join(tmpDir, 'key.pem');
    const debugDir = path.join(tmpDir, 'debug');
    await Promise.all([
      mkdir(wsPrimary, { recursive: true }),
      mkdir(wsSecondary, { recursive: true }),
      mkdir(debugDir, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(certPath, TEST_TLS_CERT),
      writeFile(keyPath, TEST_TLS_KEY),
    ]);

    const recordedRequests: RecordedJavaRequest[] = [];
    const recordedUpgrades: Array<{
      url: string;
      protocol?: string;
      authorization?: string;
      cookie?: string;
    }> = [];
    const javaServer: HttpServer = createHttpServer(
      (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          recordedRequests.push({
            method: req.method ?? 'GET',
            url: req.url ?? '',
            headers: req.headers,
            body,
          });
          if (
            req.method === 'GET' &&
            (req.url === '/acp' ||
              req.url === '/api/agent/web-shell/v1/sessions/sess-1/events')
          ) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Acp-Connection-Id': 'conn-1',
            });
            res.write('data: {"ok":true}\n\n');
            res.end();
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Acp-Connection-Id': 'conn-post',
          });
          res.end(JSON.stringify({ proxied: req.url }));
        });
      },
    );
    const javaSockets = new Set<Duplex>();
    javaServer.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
      javaSockets.add(socket);
      socket.once('close', () => javaSockets.delete(socket));
      recordedUpgrades.push({
        url: req.url ?? '',
        protocol: req.headers['sec-websocket-protocol'],
        authorization: req.headers['authorization'],
        cookie: req.headers['cookie'],
      });
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: fake-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
      socket.on('data', (chunk: Buffer) => {
        socket.write(`echo:${chunk.toString('utf8')}`);
      });
      socket.on('error', () => socket.destroy());
    });

    await new Promise<void>((resolve) =>
      javaServer.listen(0, '127.0.0.1', resolve),
    );
    const javaAddr = javaServer.address();
    if (!javaAddr || typeof javaAddr === 'string') {
      throw new Error('Java mock failed to bind');
    }

    const frontDoorToken = 'frontdoor-https-secret-token';
    const signingKey = 'super-secret-java-signing-key';
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '0.0.0.0',
        mode: 'http-bridge',
        token: frontDoorToken,
        requireAuth: true,
        tlsCert: certPath,
        tlsKey: keyPath,
        allowOrigins: ['https://app.example'],
        workspace: [wsPrimary, wsSecondary],
        serveWebShell: true,
        requireWebShell: true,
      },
      {
        installSignalHandlers: false,
        preheatBridge: false,
        daemonLogBaseDir: debugDir,
        managedLocalWeb: {
          javaUrl: `http://127.0.0.1:${javaAddr.port}`,
          signingKey,
          tenantId: 'local-test-inst',
          actorId: 'local-user',
          productScope: 'local:test-inst',
          agentId: 'qwen-code',
          modelPresets: [{ agentId: 'qwen-code', label: 'Default' }],
        },
      },
    );

    try {
      const parsedUrl = new URL(handle.url);
      expect(parsedUrl.protocol).toBe('https:');
      const port = Number(parsedUrl.port);
      const authHeader = { Authorization: `Bearer ${frontDoorToken}` };

      // 1. Auth enforcement: unauthenticated and wrong token rejected with 401.
      const unauth = await sendHttpsRequest(port, '/managed/boot');
      expect(unauth.status).toBe(401);
      const wrongToken = await sendHttpsRequest(port, '/managed/boot', {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      expect(wrongToken.status).toBe(401);

      const audit = await sendHttpsRequest(port, '/daemon/audit', {
        headers: { ...authHeader, Host: `127.0.0.1:${port}` },
      });
      expect(audit.status).toBe(200);
      expect(JSON.parse(audit.body).records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: 401,
            auth: 'rejected',
            remote: false,
          }),
        ]),
      );
      expect(audit.body).not.toContain('wrong-token');
      expect(audit.body).not.toContain(frontDoorToken);

      // 2. Authenticated /managed/boot works over HTTPS and never leaks signingKey / javaUrl.
      const boot = await sendHttpsRequest(port, '/managed/boot', {
        headers: {
          ...authHeader,
          Host: `devbox.example:${port}`,
          Origin: `https://devbox.example:${port}`,
        },
      });
      expect(boot.status).toBe(200);
      expect(boot.body).not.toContain(signingKey);
      expect(boot.body).not.toContain(String(javaAddr.port));
      expect(JSON.parse(boot.body)).toMatchObject({
        mode: 'managed',
        productScope: 'local:test-inst',
        agentId: 'qwen-code',
      });

      // 3. Multi-workspace registered on Local Daemon front door (primary + secondary).
      const capsRes = await sendHttpsRequest(port, '/capabilities', {
        headers: authHeader,
      });
      expect(capsRes.status).toBe(200);
      const capsJson = JSON.parse(capsRes.body) as {
        workspaces: Array<{ cwd: string; primary?: boolean }>;
      };
      expect(
        capsJson.workspaces.find((w) => w.cwd === wsPrimary)?.primary,
      ).toBe(true);
      expect(
        capsJson.workspaces.find((w) => w.cwd === wsSecondary)?.primary,
      ).toBe(false);

      // 4. Managed HTTP POST (/managed/acp), SSE GET (/managed/acp), and REST API proxy over HTTPS.
      const acpPost = await sendHttpsRequest(port, '/managed/acp', {
        method: 'POST',
        headers: {
          ...authHeader,
          Host: `devbox.example:${port}`,
          Origin: `https://devbox.example:${port}`,
          'Content-Type': 'application/json',
          'X-Qwen-Signature': 'forged',
          Cookie: 'browser=secret',
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize' }),
      });
      expect(acpPost.status).toBe(200);
      expect(acpPost.headers['acp-connection-id']).toBe('conn-post');
      const lastAcpReq = recordedRequests.at(-1)!;
      expect(lastAcpReq.url).toBe('/acp');
      expect(lastAcpReq.headers['x-qwen-tenant-id']).toBe('local-test-inst');
      expect(lastAcpReq.headers['x-qwen-signature']).toMatch(/^v1=[0-9a-f]+$/u);
      expect(lastAcpReq.headers['authorization']).toBeUndefined();
      expect(lastAcpReq.headers['cookie']).toBeUndefined();

      const acpSse = await sendHttpsRequest(port, '/managed/acp', {
        method: 'GET',
        headers: {
          ...authHeader,
          Host: `devbox.example:${port}`,
          Origin: `https://devbox.example:${port}`,
          Accept: 'text/event-stream',
        },
      });
      expect(acpSse.status).toBe(200);
      expect(acpSse.body).toContain('data: {"ok":true}');

      // 4b. Authenticated REST + streaming SSE under /api/agent/web-shell/v1
      // exercise the fused front door's REST proxy branch over HTTPS; the
      // OPTIONS preflight below only hits CORS, never the proxy.
      const restList = await sendHttpsRequest(
        port,
        '/api/agent/web-shell/v1/workspaces/list',
        {
          method: 'POST',
          headers: {
            ...authHeader,
            Host: `devbox.example:${port}`,
            Origin: `https://devbox.example:${port}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      expect(restList.status).toBe(200);
      const lastRestReq = recordedRequests.at(-1)!;
      expect(lastRestReq.url).toBe('/api/agent/web-shell/v1/workspaces/list');
      expect(lastRestReq.headers['x-qwen-tenant-id']).toBe('local-test-inst');
      expect(lastRestReq.headers['x-qwen-signature']).toMatch(
        /^v1=[0-9a-f]+$/u,
      );
      expect(lastRestReq.headers['authorization']).toBeUndefined();
      expect(lastRestReq.headers['cookie']).toBeUndefined();
      expect(JSON.parse(restList.body)).toEqual({
        proxied: '/api/agent/web-shell/v1/workspaces/list',
      });

      const restSse = await sendHttpsRequest(
        port,
        '/api/agent/web-shell/v1/sessions/sess-1/events',
        {
          method: 'GET',
          headers: {
            ...authHeader,
            Host: `devbox.example:${port}`,
            Origin: `https://devbox.example:${port}`,
            Accept: 'text/event-stream',
          },
        },
      );
      expect(restSse.status).toBe(200);
      expect(restSse.body).toContain('data: {"ok":true}');

      // 5. CORS preflight & foreign Origin rejection over HTTPS.
      const allowedPreflight = await sendHttpsRequest(
        port,
        '/api/agent/web-shell/v1/workspaces/list',
        {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://app.example',
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers':
              'Authorization, Acp-Connection-Id, Acp-Session-Id',
          },
        },
      );
      expect(allowedPreflight.status).toBe(204);
      expect(allowedPreflight.headers['access-control-allow-origin']).toBe(
        'https://app.example',
      );
      expect(
        allowedPreflight.headers['access-control-allow-headers'],
      ).toContain('Acp-Connection-Id');

      const foreignOrigin = await sendHttpsRequest(port, '/managed/boot', {
        headers: {
          ...authHeader,
          Origin: 'https://evil.example',
        },
      });
      expect(foreignOrigin.status).toBe(403);

      // 6. Real WSS upgrades over TLS on non-loopback 0.0.0.0 bind for BOTH /managed/acp and terminal.
      const acpWss = await sendHttpsUpgrade(port, '/managed/acp', {
        Host: `devbox.example:${port}`,
        Origin: `https://devbox.example:${port}`,
        'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.acp-ticket-1',
        Authorization: 'Bearer should-be-stripped',
        Cookie: 'session=should-be-stripped',
      });
      expect(acpWss).toEqual({
        status: 101,
        protocol: 'qwen-ws',
        echoed: 'echo:ping',
      });
      expect(recordedUpgrades.at(-1)).toEqual({
        url: '/acp',
        protocol: 'qwen-ws, qwen-bearer.acp-ticket-1',
        authorization: undefined,
        cookie: undefined,
      });

      const terminalWss = await sendHttpsUpgrade(
        port,
        '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1',
        {
          Host: `devbox.example:${port}`,
          Origin: `https://devbox.example:${port}`,
          'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.term-ticket-1',
        },
      );
      expect(terminalWss).toEqual({
        status: 101,
        protocol: 'qwen-ws',
        echoed: 'echo:ping',
      });
      expect(recordedUpgrades.at(-1)?.url).toBe(
        '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1',
      );

      // Explicit --allow-origin passes WSS upgrade too.
      const allowlistedWss = await sendHttpsUpgrade(port, '/managed/acp', {
        Host: `devbox.example:${port}`,
        Origin: 'https://app.example',
        'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.acp-ticket-2',
      });
      expect(allowlistedWss.status).toBe(101);

      // Scheme-downgrade Origin (http:// against HTTPS listener) is rejected 403.
      const downgradedWss = await sendHttpsUpgrade(port, '/managed/acp', {
        Host: `devbox.example:${port}`,
        Origin: `http://devbox.example:${port}`,
        'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.acp-ticket-3',
      });
      expect(downgradedWss.status).toBe(403);

      // Foreign Origin on terminal WSS is rejected 403.
      const foreignWss = await sendHttpsUpgrade(
        port,
        '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t2',
        {
          Host: `devbox.example:${port}`,
          Origin: 'https://evil.example',
          'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.term-ticket-2',
        },
      );
      expect(foreignWss.status).toBe(403);
    } finally {
      await handle.close();
      for (const socket of javaSockets) socket.destroy();
      javaServer.closeAllConnections();
      await new Promise<void>((resolve) => javaServer.close(() => resolve()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('forwards non-loopback peer WSS upgrades only on authenticated remote binds and still refuses them on loopback binds', async () => {
    const javaSockets = new Set<Duplex>();
    const javaServer: HttpServer = createHttpServer((_req, res) => {
      res.writeHead(200).end('{}');
    });
    javaServer.on('upgrade', (_req, socket: Duplex) => {
      javaSockets.add(socket);
      socket.once('close', () => javaSockets.delete(socket));
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: fake-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
      socket.on('data', (chunk: Buffer) => {
        socket.write(`echo:${chunk.toString('utf8')}`);
      });
      socket.on('error', () => socket.destroy());
    });
    await new Promise<void>((resolve) =>
      javaServer.listen(0, '127.0.0.1', resolve),
    );
    const javaAddr = javaServer.address();
    if (!javaAddr || typeof javaAddr === 'string') {
      throw new Error('Java mock failed to bind');
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'managed-remote-wss-'));
    const certPath = path.join(tmpDir, 'cert.pem');
    const keyPath = path.join(tmpDir, 'key.pem');
    const debugDir = path.join(tmpDir, 'debug');
    await mkdir(debugDir, { recursive: true });
    await Promise.all([
      writeFile(certPath, TEST_TLS_CERT),
      writeFile(keyPath, TEST_TLS_KEY),
    ]);

    const runWithHostname = async (hostname: string) => {
      const handle = await runQwenServe(
        {
          hostname,
          mode: 'http-bridge',
          port: 0,
          workspace: tmpDir,
          token: 'frontdoor-remote-token',
          requireAuth: true,
          tlsCert: certPath,
          tlsKey: keyPath,
          serveWebShell: false,
        },
        {
          installSignalHandlers: false,
          preheatBridge: false,
          daemonLogBaseDir: debugDir,
          managedLocalWeb: {
            javaUrl: `http://127.0.0.1:${javaAddr.port}`,
            signingKey: 'private-signing-key',
            tenantId: 'local-inst',
            actorId: 'local-user',
            productScope: 'local:inst',
            agentId: 'qwen-code',
          },
        },
      );
      // Stamp a non-loopback peer address on the real TLSSocket so the
      // `!fromLoopback && authenticatedRemoteBind` branch is exercised directly.
      handle.server.on('secureConnection', (tlsSocket: Duplex) => {
        Object.defineProperty(tlsSocket, 'remoteAddress', {
          value: '203.0.113.10',
          configurable: true,
        });
      });
      return {
        port: Number(new URL(handle.url).port),
        close: () => handle.close(),
      };
    };

    try {
      const remote = await runWithHostname('0.0.0.0');
      try {
        const acpOk = await sendHttpsUpgrade(remote.port, '/managed/acp', {
          Host: `remote.example:${remote.port}`,
          Origin: `https://remote.example:${remote.port}`,
          'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.remote-ticket-1',
        });
        expect(acpOk).toEqual({
          status: 101,
          protocol: 'qwen-ws',
          echoed: 'echo:ping',
        });

        const termOk = await sendHttpsUpgrade(
          remote.port,
          '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1',
          {
            Host: `remote.example:${remote.port}`,
            Origin: `https://remote.example:${remote.port}`,
            'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.term-ticket-1',
          },
        );
        expect(termOk).toEqual({
          status: 101,
          protocol: 'qwen-ws',
          echoed: 'echo:ping',
        });

        const downgraded = await sendHttpsUpgrade(remote.port, '/managed/acp', {
          Host: `remote.example:${remote.port}`,
          Origin: `http://remote.example:${remote.port}`,
          'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.remote-ticket-2',
        });
        expect(downgraded.status).toBe(403);
      } finally {
        await remote.close();
      }

      const loopback = await runWithHostname('127.0.0.1');
      try {
        const refused = await sendHttpsUpgrade(loopback.port, '/managed/acp', {
          Host: `127.0.0.1:${loopback.port}`,
          Origin: `https://127.0.0.1:${loopback.port}`,
          'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.loopback-ticket',
        });
        expect(refused.status).toBe(403);
      } finally {
        await loopback.close();
      }
    } finally {
      for (const socket of javaSockets) socket.destroy();
      javaServer.closeAllConnections();
      await new Promise<void>((resolve) => javaServer.close(() => resolve()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
