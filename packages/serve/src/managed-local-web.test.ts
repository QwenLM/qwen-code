/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { createServeApp } from './server.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';
import {
  forwardManagedAcpUpgrade,
  forwardManagedTerminalUpgrade,
  isManagedAcpUpgradePath,
  isManagedAcpUpgradeRequest,
  signedManagedHeaders,
  mountManagedLocalWeb,
} from './managed-local-web.js';

const SIGNING_KEY = '0123456789abcdef0123456789abcdef';

describe('signedManagedHeaders', () => {
  afterEach(() => vi.restoreAllMocks());

  it('matches the Java signature over raw UTF-8, encoded query and idempotency key', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    expect(
      signedManagedHeaders({
        method: 'POST',
        path: '/api/agent/web-shell/v1/sessions/create?a=1%2F2&b=hello+world',
        body: Buffer.from('{"message":"汉字\\n"}'),
        signingKey: SIGNING_KEY,
        tenantId: 'local',
        actorId: 'owner',
        idempotencyKey: 'request-1',
      }),
    ).toEqual({
      'X-Qwen-Tenant-Id': 'local',
      'X-Qwen-Actor-Id': 'owner',
      'X-Qwen-Signature-Timestamp': '1700000000',
      'X-Qwen-Signature':
        'v1=245591f2cf83a9019a7c039cff1ec31a3142597761b4d1a9d54de509a8e0f02e',
      'Idempotency-Key': 'request-1',
    });
  });
});

describe('Managed local front door', () => {
  let directory: string;
  let java: ReturnType<typeof createServer>;
  let web: { url: string; close(): Promise<void> } | undefined;
  let handler: (request: IncomingMessage, response: ServerResponse) => void;
  const calls: Array<{
    method?: string;
    url?: string;
    headers: IncomingMessage['headers'];
    body: Buffer;
  }> = [];
  let javaUrl: string;

  beforeEach(async () => {
    calls.length = 0;
    directory = await mkdtemp(path.join(tmpdir(), 'qwen-managed-web-'));
    await mkdir(path.join(directory, 'assets'));
    await writeFile(
      path.join(directory, 'index.html'),
      '<html><head><title>Qwen</title></head><body>app</body></html>',
    );
    await writeFile(path.join(directory, 'assets', 'app-12345678.js'), 'app;');
    handler = (_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end('{"ok":true}');
    };
    java = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      calls.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks),
      });
      handler(request, response);
    });
    await new Promise<void>((resolve) => java.listen(0, '127.0.0.1', resolve));
    const address = java.address();
    if (typeof address !== 'object' || !address)
      throw new Error('Missing port');
    javaUrl = `http://127.0.0.1:${address.port}`;
    let port = 0;
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        port,
        workspace: directory,
        token: 'browser-token',
        requireAuth: true,
      },
      () => port,
      { webShellDir: directory, managedLocalWeb: options() },
    );
    const server = createServer(app);
    (
      app.locals as {
        acpHandle?: {
          attachServer(target: ReturnType<typeof createServer>): void;
        };
      }
    ).acpHandle?.attachServer(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const publicAddress = server.address();
    if (!publicAddress || typeof publicAddress === 'string')
      throw new Error('Missing public port');
    port = publicAddress.port;
    web = {
      url: `http://127.0.0.1:${port}`,
      async close() {
        await getServeAppLifecycle(app)?.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  });

  function options() {
    return {
      javaUrl,
      signingKey: SIGNING_KEY,
      tenantId: 'local',
      actorId: 'owner',
      productScope: 'local:installation-1',
      agentId: 'qwen-code',
      dataDirectory: directory,
      modelPresets: [{ agentId: 'agent_local', label: 'Local model' }],
    };
  }

  function get(url: string, init?: RequestInit) {
    return fetch(`${web!.url}${url}`, {
      ...init,
      headers: { Authorization: 'Bearer browser-token', ...init?.headers },
    });
  }

  afterEach(async () => {
    await web?.close();
    web = undefined;
    java.closeAllConnections();
    await new Promise<void>((resolve) => java.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  it('serves public compiled assets with only a Managed marker and same-origin CSP', async () => {
    const response = await fetch(
      `${web!.url}/?daemon=https://attacker.example&fanout=https://other.example`,
    );
    const html = await response.text();
    expect(html).toContain('<meta name="qwen-managed-app" content="true">');
    expect(html).not.toContain('browser-token');
    expect(html).not.toContain(SIGNING_KEY);
    expect(response.headers.get('content-security-policy')).not.toContain(
      'attacker',
    );
    expect(response.headers.get('content-security-policy')).not.toContain(
      'other.example',
    );
    const asset = await fetch(`${web!.url}/assets/app-12345678.js`);
    expect(await asset.text()).toBe('app;');
    expect(calls).toHaveLength(0);
  });

  it('requires the front-door bearer for capabilities and public boot options', async () => {
    for (const url of ['/managed/boot', '/capabilities']) {
      const unauthenticated = await fetch(`${web!.url}${url}`);
      expect(unauthenticated.status).toBe(401);
    }
    const response = await get('/managed/boot');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      mode: 'managed',
      productScope: 'local:installation-1',
      agentId: 'qwen-code',
      enableWorkspaceBinding: true,
      modelPresets: [{ agentId: 'agent_local', label: 'Local model' }],
    });
    const capabilities = await (await get('/capabilities')).json();
    expect(capabilities).toHaveProperty('workspaces');
    expect(capabilities).toHaveProperty('features');
    expect(calls).toHaveLength(0);
  });

  it('refuses an ACP-disabled configuration instead of advertising an unreachable terminal', () => {
    vi.stubEnv('QWEN_SERVE_ACP_HTTP', '0');
    try {
      expect(() =>
        createServeApp(
          {
            hostname: '127.0.0.1',
            mode: 'http-bridge',
            port: 0,
            workspace: directory,
            token: 'browser-token',
            requireAuth: true,
          },
          () => 0,
          { webShellDir: directory, managedLocalWeb: options() },
        ),
      ).toThrow(/requires the ACP WebSocket dispatcher/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('preserves exact raw bytes and query while replacing browser identity and private headers', async () => {
    handler = (_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.setHeader('set-cookie', 'private=value');
      response.setHeader('x-qwen-runtime-broker-token', 'private-secret');
      response.end('{"ok":true}');
    };
    const body = Buffer.from(' { "message" : "汉字\\n" }\n');
    const target = '/api/agent/web-shell/v1/sessions/create?opaque=a%2Fb+c';
    const response = await get(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Qwen-Tenant-Id': 'attacker',
        'X-Qwen-Actor-Id': 'administrator',
        'X-Qwen-Signature': 'forged',
        'X-Qwen-Writer-Token': 'private-secret',
        Cookie: 'secret=value',
        'Idempotency-Key': 'command-1',
        Origin: web!.url,
      },
      body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-qwen-runtime-broker-token')).toBeNull();
    const call = calls[0]!;
    expect(call.url).toBe(target);
    expect(call.body.equals(body)).toBe(true);
    expect(call.headers['x-qwen-tenant-id']).toBe('local');
    expect(call.headers['x-qwen-actor-id']).toBe('owner');
    for (const name of [
      'authorization',
      'cookie',
      'origin',
      'x-qwen-writer-token',
    ]) {
      expect(call.headers[name]).toBeUndefined();
    }
    const canonical = `qwen-broker-auth-v1\nPOST\n/api/agent/web-shell/v1/sessions/create\nopaque=a%2Fb+c\nlocal\nowner\n${call.headers['x-qwen-signature-timestamp']}\n${createHash('sha256').update(body).digest('hex')}\ncommand-1`;
    expect(call.headers['x-qwen-signature']).toBe(
      `v1=${createHmac('sha256', SIGNING_KEY).update(canonical).digest('hex')}`,
    );
  });

  it('keeps ordinary health reads and JSON request handling in the daemon', async () => {
    const response = await get('/health');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const malformed = await get('/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });
    expect(malformed.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('allows only exact artifact content reads and preserves range validators', async () => {
    const target =
      '/v1/agents/sessions/session-1/artifacts/artifact-1/content?revision=abc';
    const response = await get(target, {
      headers: { 'If-Match': '"abc"', Range: 'bytes=0-2' },
    });
    expect(response.status).toBe(200);
    expect(calls[0]?.url).toBe(target);
    expect(calls[0]?.headers['if-match']).toBe('"abc"');
    expect(calls[0]?.headers.range).toBe('bytes=0-2');
    expect((await get(target, { method: 'HEAD' })).status).toBe(200);
    expect(calls[1]?.method).toBe('HEAD');
    for (const [method, url] of [
      ['POST', target],
      [
        'GET',
        '/v1/agents/sessions/session-1/artifacts/artifact-1/content/extra',
      ],
      ['GET', '/v1/agents/sessions/session-1/artifacts'],
      ['GET', '/internal/managed-session-store/v1/write'],
      ['GET', '/internal/runtime-broker/v1/runtimes'],
      ['GET', '/internal/managed-channels/v1/channels/feishu/inbound'],
      ['GET', '/v1/agents'],
      ['GET', '/api/agent/web-shell/v10/sessions/query'],
    ]) {
      const denied = await get(url!, {
        method,
        headers: { Accept: 'text/html' },
      });
      expect(denied.status).toBe(404);
      expect(denied.headers.get('content-type')).toContain('application/json');
    }
    expect(calls).toHaveLength(2);
  });

  it('forwards the read-only Session Hook catalog with the front-door identity', async () => {
    const target =
      '/v1/agents/sessions/6f1c7d7e-3a4b-4c2d-9e8f-0123456789ab/hook-catalog';
    handler = (_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({ object: 'agent.hook_catalog', catalogs: [] }),
      );
    };
    const response = await get(target);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      object: 'agent.hook_catalog',
      catalogs: [],
    });
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: target,
      headers: { 'x-qwen-tenant-id': 'local', 'x-qwen-actor-id': 'owner' },
    });
    expect((await get(target, { method: 'POST' })).status).toBe(404);
    expect((await get(target, { method: 'HEAD' })).status).toBe(404);
    expect((await get(`${target}/extra`)).status).toBe(404);
    expect(calls).toHaveLength(1);
  });

  it('forwards Session Deliverable content GET and HEAD with the front-door identity', async () => {
    const target =
      '/v1/agents/sessions/6f1c7d7e-3a4b-4c2d-9e8f-0123456789ab/deliverables/dlv_1/content';
    handler = (request, response) => {
      response.setHeader('content-type', 'text/plain');
      response.end(request.method === 'HEAD' ? '' : 'deliverable-body');
    };
    const response = await get(`${target}?revision=1`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('deliverable-body');
    expect((await get(target, { method: 'HEAD' })).status).toBe(200);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: `${target}?revision=1`,
      headers: { 'x-qwen-tenant-id': 'local', 'x-qwen-actor-id': 'owner' },
    });
    expect(calls[1]).toMatchObject({ method: 'HEAD', url: target });
    expect((await get(target, { method: 'POST' })).status).toBe(404);
    expect((await get(`${target}/extra`)).status).toBe(404);
    expect(
      (await get('/v1/agents/sessions/%2e%2e/deliverables/dlv_1/content'))
        .status,
    ).toBe(404);
    expect(
      (
        await get(
          '/v1/agents/sessions/6f1c7d7e-3a4b-4c2d-9e8f-0123456789ab/deliverables/%2e%2e/content',
        )
      ).status,
    ).toBe(404);
    expect(calls).toHaveLength(2);
  });

  it('rejects foreign browser origins and DNS-rebinding Host values', async () => {
    expect(
      (
        await get('/managed/boot', {
          headers: { Origin: 'https://attacker.example' },
        })
      ).status,
    ).toBe(403);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        `${web!.url}/managed/boot`,
        {
          headers: {
            Host: 'attacker.example',
            Authorization: 'Bearer browser-token',
          },
        },
        (response) => {
          response.resume();
          response.once('end', () => resolve(response.statusCode));
        },
      );
      request.once('error', reject);
      request.end();
    });
    expect(status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('bounds signed bodies and refuses repeated idempotency headers before Java', async () => {
    const target = '/api/agent/web-shell/v1/sessions/create';
    const oversized = await get(target, {
      method: 'POST',
      body: Buffer.alloc(10 * 1024 * 1024 + 1),
    });
    expect(oversized.status).toBe(413);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        `${web!.url}${target}`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer browser-token',
            'Idempotency-Key': ['one', 'two'],
          },
        },
        (response) => {
          response.resume();
          response.once('end', () => resolve(response.statusCode));
        },
      );
      request.once('error', reject);
      request.end();
    });
    expect(status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('proxies /managed/acp to Java /acp with ACP headers while preserving daemon /acp', async () => {
    handler = (request, response) => {
      if (request.method === 'POST') {
        response.setHeader('content-type', 'application/json');
        response.setHeader('acp-connection-id', 'conn-local');
        response.end('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}');
        return;
      }
      if (request.method === 'GET') {
        response.setHeader('content-type', 'text/event-stream');
        response.write('id: 1\ndata: {"jsonrpc":"2.0","id":2,"result":{}}\n\n');
        response.end();
        return;
      }
      response.statusCode = 202;
      response.end();
    };
    const initBody =
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}';
    const init = await get('/managed/acp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: initBody,
    });
    expect(init.status).toBe(200);
    expect(init.headers.get('acp-connection-id')).toBe('conn-local');
    expect(calls[0]?.url).toBe('/acp');
    const canonical = `qwen-broker-auth-v1\nPOST\n/acp\n\nlocal\nowner\n${calls[0]!.headers['x-qwen-signature-timestamp']}\n${createHash('sha256').update(initBody).digest('hex')}\n`;
    expect(calls[0]?.headers['x-qwen-signature']).toBe(
      `v1=${createHmac('sha256', SIGNING_KEY).update(canonical).digest('hex')}`,
    );

    const stream = await get('/managed/acp', {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'Acp-Connection-Id': 'conn-local',
        'Acp-Session-Id': 's1',
        'Last-Event-ID': '0',
      },
    });
    expect(stream.status).toBe(200);
    expect(await stream.text()).toContain('id: 1');
    expect(calls[1]?.url).toBe('/acp');
    expect(calls[1]?.headers['acp-connection-id']).toBe('conn-local');
    expect(calls[1]?.headers['acp-session-id']).toBe('s1');
    expect(calls[1]?.headers['last-event-id']).toBe('0');

    expect((await get('/managed/acp/extra')).status).toBe(404);
    expect((await get('/managed/acp', { method: 'PUT' })).status).toBe(404);

    // Local daemon /acp stays routed to the daemon, never forwarded to Java.
    const callCountBefore = calls.length;
    const daemonAcp = await get('/acp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: initBody,
    });
    expect(daemonAcp.status).toBe(200);
    expect(daemonAcp.headers.get('acp-connection-id')).not.toBe('conn-local');
    expect(calls).toHaveLength(callCountBefore);
  });

  it('wires /managed/acp WebSocket upgrades through createServeApp while isolating daemon /acp', async () => {
    const javaUpgrades: Array<{
      url?: string;
      protocol?: string;
      authorization?: string;
      cookie?: string;
    }> = [];
    const upstreamSockets = new Set<import('node:stream').Duplex>();
    const onUpgrade = (
      req: IncomingMessage,
      socket: import('node:stream').Duplex,
    ) => {
      javaUpgrades.push({
        url: req.url,
        protocol: req.headers['sec-websocket-protocol'],
        authorization: req.headers['authorization'],
        cookie: req.headers['cookie'],
      });
      upstreamSockets.add(socket);
      socket.once('close', () => upstreamSockets.delete(socket));
      socket.on('end', () => socket.end());
      socket.resume();
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
    };
    java.on('upgrade', onUpgrade);
    try {
      const attemptUpgrade = (
        targetPath: string,
        headers: Record<string, string>,
      ) =>
        new Promise<{
          kind: 'upgrade' | 'response' | 'closed';
          status?: number;
          protocol?: string;
        }>((resolve) => {
          const req = httpRequest(`${web!.url}${targetPath}`, {
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version': '13',
              ...headers,
            },
          });
          let settled = false;
          const done = (result: {
            kind: 'upgrade' | 'response' | 'closed';
            status?: number;
            protocol?: string;
          }) => {
            if (settled) return;
            settled = true;
            resolve(result);
          };
          req.on('upgrade', (res, socket) => {
            socket.destroy();
            done({
              kind: 'upgrade',
              status: res.statusCode ?? 0,
              protocol: res.headers['sec-websocket-protocol'],
            });
          });
          req.on('response', (res) => {
            res.resume();
            done({ kind: 'response', status: res.statusCode ?? 0 });
          });
          req.on('error', () => done({ kind: 'closed' }));
          req.end();
        });

      // Valid ticket-authenticated upgrade on /managed/acp reaches Java as /acp without browser secrets.
      const allowed = await attemptUpgrade('/managed/acp', {
        Origin: web!.url,
        'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.create-serve-ticket-1',
        Authorization: 'Bearer browser-token',
        Cookie: 'session=browser-secret',
      });
      expect(allowed).toEqual({
        kind: 'upgrade',
        status: 101,
        protocol: 'qwen-ws',
      });
      expect(javaUpgrades).toEqual([
        {
          url: '/acp',
          protocol: 'qwen-ws, qwen-bearer.create-serve-ticket-1',
          authorization: undefined,
          cookie: undefined,
        },
      ]);

      // Missing bearer ticket, query string smuggling, and foreign Origin are rejected before Java.
      const missingTicket = await attemptUpgrade('/managed/acp', {
        Origin: web!.url,
        'Sec-WebSocket-Protocol': 'qwen-ws',
        Authorization: 'Bearer browser-token',
      });
      expect(missingTicket.kind).not.toBe('upgrade');

      const withQuery = await attemptUpgrade('/managed/acp?extra=1', {
        Origin: web!.url,
        'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.create-serve-ticket-2',
      });
      expect(withQuery.kind).not.toBe('upgrade');

      const foreignOrigin = await attemptUpgrade('/managed/acp', {
        Origin: 'https://attacker.example',
        'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.create-serve-ticket-3',
      });
      expect(foreignOrigin).toEqual({ kind: 'response', status: 403 });

      // Local Daemon /acp WebSocket stays routed to the Daemon (never forwarded to Java).
      const daemonWs = await attemptUpgrade('/acp', {
        Origin: web!.url,
        Authorization: 'Bearer browser-token',
      });
      expect(daemonWs.kind).toBe('upgrade');
      expect(daemonWs.status).toBe(101);
      expect(javaUpgrades).toHaveLength(1);
    } finally {
      java.off('upgrade', onUpgrade);
      for (const socket of upstreamSockets) socket.destroy();
    }
  });

  it('streams SSE before completion and cancels Java when the browser disconnects', async () => {
    let disconnected = false;
    handler = (_request, response) => {
      response.setHeader('content-type', 'text/event-stream');
      response.write('data: {"ready":true}\n\n');
      response.once('close', () => {
        disconnected = true;
      });
    };
    const controller = new AbortController();
    const response = await get('/api/agent/web-shell/v1/events/stream', {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      'ready',
    );
    controller.abort();
    await reader.cancel().catch(() => undefined);
    await vi.waitFor(() => expect(disconnected).toBe(true));
  });

  it('closes repeated keep-alive 401 responses without leaking upstream listeners', async () => {
    handler = (_request, response) => {
      response.setHeader('Connection', 'keep-alive');
      response.setHeader('Content-Length', '0');
      response.writeHead(401);
      response.end();
    };
    const tracked = new Set<import('node:stream').Duplex>();
    const front = createServer();
    front.on('upgrade', (request, socket, head) =>
      forwardManagedTerminalUpgrade(
        new URL(javaUrl),
        request,
        socket,
        head,
        tracked,
      ),
    );
    await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
    const address = front.address();
    if (!address || typeof address === 'string')
      throw new Error('missing front port');
    const warnings: string[] = [];
    const onWarning = (warning: Error) => {
      if (warning.name === 'MaxListenersExceededWarning')
        warnings.push(warning.message);
    };
    process.on('warning', onWarning);
    try {
      for (let index = 0; index < 12; index++) {
        const status = await new Promise<number>((resolve, reject) => {
          const upgrade = httpRequest(
            `http://127.0.0.1:${address.port}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=ticket-${index}`,
            {
              headers: {
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                'Sec-WebSocket-Version': '13',
                'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.invalid-ticket',
              },
            },
          );
          upgrade.on('upgrade', () =>
            reject(new Error('rejected ticket was upgraded')),
          );
          upgrade.on('response', (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          });
          upgrade.on('error', reject);
          upgrade.end();
        });
        expect(status).toBe(401);
      }
      await vi.waitFor(() => expect(tracked.size).toBe(0));
      expect(warnings).toEqual([]);
    } finally {
      process.off('warning', onWarning);
      front.closeAllConnections();
      for (const socket of tracked) socket.destroy();
      await new Promise<void>((resolve) => front.close(() => resolve()));
    }
  });

  it('refuses non-loopback Java targets', () => {
    expect(() =>
      mountManagedLocalWeb(express(), {
        ...options(),
        javaUrl: 'http://attacker.example',
      }),
    ).toThrow('loopback');
  });

  it('matches and forwards ticket-authenticated Managed /acp WebSocket upgrades cleanly', async () => {
    expect(isManagedAcpUpgradePath('/acp', true)).toBe(true);
    expect(isManagedAcpUpgradePath('/managed/acp', true)).toBe(false);
    expect(isManagedAcpUpgradePath('/managed/acp', false)).toBe(true);
    expect(isManagedAcpUpgradePath('/acp', false)).toBe(false);

    const reqWith = (
      url: string,
      headers: Record<string, string>,
    ): IncomingMessage => ({ url, headers }) as unknown as IncomingMessage;
    expect(
      isManagedAcpUpgradeRequest(
        reqWith('/managed/acp', {
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-protocol': 'qwen-ws, qwen-bearer.ticket-123',
        }),
        false,
      ),
    ).toBe(true);
    expect(
      isManagedAcpUpgradeRequest(
        reqWith('/managed/acp?extra=1', {
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-protocol': 'qwen-ws, qwen-bearer.ticket-123',
        }),
        false,
      ),
    ).toBe(false);
    expect(
      isManagedAcpUpgradeRequest(
        reqWith('/managed/acp', {
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-protocol': 'qwen-ws, qwen-bearer.',
        }),
        false,
      ),
    ).toBe(false);
    expect(
      isManagedAcpUpgradeRequest(
        reqWith('/managed/acp', {
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-protocol': 'qwen-ws',
        }),
        false,
      ),
    ).toBe(false);

    let upstreamUrl: string | undefined;
    let upstreamProtocol: string | undefined;
    let upstreamAuthorization: string | undefined;
    let upstreamCookie: string | undefined;
    let upstreamSocket: import('node:stream').Duplex | undefined;
    const onUpgrade = (
      req: IncomingMessage,
      socket: import('node:stream').Duplex,
    ) => {
      upstreamUrl = req.url;
      upstreamProtocol = req.headers['sec-websocket-protocol'];
      upstreamAuthorization = req.headers['authorization'];
      upstreamCookie = req.headers['cookie'];
      upstreamSocket = socket;
      socket.on('end', () => socket.end());
      socket.resume();
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
    };
    java.on('upgrade', onUpgrade);

    const tracked = new Set<import('node:stream').Duplex>();
    const front = createServer();
    front.on('upgrade', (request, socket, head) => {
      if (isManagedAcpUpgradeRequest(request, false)) {
        forwardManagedAcpUpgrade(
          new URL(javaUrl),
          request,
          socket,
          head,
          tracked,
        );
      } else {
        socket.destroy();
      }
    });
    await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
    const address = front.address();
    if (!address || typeof address === 'string') {
      throw new Error('missing front port');
    }
    try {
      const upgraded = await new Promise<{ status: number; protocol?: string }>(
        (resolve, reject) => {
          const upgrade = httpRequest(
            `http://127.0.0.1:${address.port}/managed/acp`,
            {
              headers: {
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                'Sec-WebSocket-Version': '13',
                'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.acp-ticket-1',
                Authorization: 'Bearer secret-gateway-token',
                Cookie: 'session=secret-cookie',
              },
            },
          );
          upgrade.on('upgrade', (res, socket) => {
            socket.destroy();
            resolve({
              status: res.statusCode ?? 0,
              protocol: res.headers['sec-websocket-protocol'],
            });
          });
          upgrade.on('response', (res) => {
            res.resume();
            resolve({ status: res.statusCode ?? 0 });
          });
          upgrade.on('error', reject);
          upgrade.end();
        },
      );
      expect(upgraded).toEqual({ status: 101, protocol: 'qwen-ws' });
      expect(upstreamUrl).toBe('/acp');
      expect(upstreamProtocol).toBe('qwen-ws, qwen-bearer.acp-ticket-1');
      expect(upstreamAuthorization).toBeUndefined();
      expect(upstreamCookie).toBeUndefined();
      await vi.waitFor(() => expect(tracked.size).toBe(0));

      // Upstream-initiated teardown must also close the browser leg cleanly.
      const browserClosed = await new Promise<boolean>((resolve, reject) => {
        const upgrade = httpRequest(
          `http://127.0.0.1:${address.port}/managed/acp`,
          {
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.acp-ticket-2',
            },
          },
        );
        upgrade.on('upgrade', (_res, socket) => {
          socket.resume();
          socket.once('close', () => resolve(true));
          upstreamSocket?.destroy();
        });
        upgrade.on('error', reject);
        upgrade.end();
      });
      expect(browserClosed).toBe(true);
      await vi.waitFor(() => expect(tracked.size).toBe(0));
    } finally {
      java.off('upgrade', onUpgrade);
      upstreamSocket?.destroy();
      front.closeAllConnections();
      for (const socket of tracked) socket.destroy();
      await new Promise<void>((resolve) => front.close(() => resolve()));
    }
  });

  it('gates managed local-assets routes behind the front-door bearer', async () => {
    const priorQwenHome = process.env['QWEN_HOME'];
    const priorHome = process.env['HOME'];
    process.env['QWEN_HOME'] = directory;
    process.env['HOME'] = directory;
    try {
      const unauthenticated = await fetch(
        `${web!.url}/managed/local-assets?workspaceId=ws-1`,
      );
      expect(unauthenticated.status).toBe(401);
      const authenticated = await get('/managed/local-assets?workspaceId=ws-1');
      expect(authenticated.status).toBe(200);
      expect(authenticated.headers.get('cache-control')).toBe('no-store');
      const body = (await authenticated.json()) as {
        v: number;
        workspaceId: string;
        skills: unknown[];
        mcpServers: unknown[];
        hooks: unknown[];
      };
      expect(body).toMatchObject({
        v: 1,
        workspaceId: 'ws-1',
        skills: [],
        mcpServers: [],
        hooks: [],
      });
    } finally {
      if (priorQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = priorQwenHome;
      if (priorHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = priorHome;
    }
  });

  it('forwards W3C trace headers and request ID to Java and echoes X-Trace-Id back', async () => {
    const traceparent =
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'vendor=webshell';
    let forwardedHeaders: Record<string, string | string[] | undefined> = {};
    handler = (request, response) => {
      forwardedHeaders = request.headers;
      response.setHeader('content-type', 'application/json');
      response.setHeader('x-request-id', 'req-echo-1');
      response.setHeader('x-trace-id', '4bf92f3577b34da6a3ce929d0e0e4736');
      response.end(JSON.stringify({ ok: true }));
    };

    const res = await get('/api/agent/web-shell/v1/sessions/list', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        traceparent,
        tracestate,
        'x-request-id': 'req-in-1',
      },
      body: '{}',
    });

    expect(res.status).toBe(200);
    expect(forwardedHeaders['traceparent']).toBe(traceparent);
    expect(forwardedHeaders['tracestate']).toBe(tracestate);
    expect(forwardedHeaders['x-request-id']).toBe('req-in-1');
    expect(res.headers.get('x-request-id')).toBe('req-echo-1');
    expect(res.headers.get('x-trace-id')).toBe(
      '4bf92f3577b34da6a3ce929d0e0e4736',
    );
  });

  it('exposes localOpsAvailable on /managed/boot only when both localOps and dataDirectory are configured', async () => {
    const startBootOnly = async (
      overrides: Partial<Parameters<typeof mountManagedLocalWeb>[1]>,
    ) => {
      const app = express();
      mountManagedLocalWeb(app, { ...options(), ...overrides });
      const srv = createServer(app);
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const addr = srv.address();
      if (!addr || typeof addr === 'string') throw new Error('Missing port');
      try {
        return await (
          await fetch(`http://127.0.0.1:${addr.port}/managed/boot`)
        ).json();
      } finally {
        srv.closeAllConnections();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    };

    const externalBoot = await startBootOnly({ managedOnly: true });
    expect(externalBoot.managedOnly).toBe(true);
    expect('localOpsAvailable' in externalBoot).toBe(false);
    expect('localTelemetryAvailable' in externalBoot).toBe(false);

    const localBoot = await startBootOnly({
      managedOnly: true,
      dataDirectory: directory,
      localOps: { startedAt: new Date().toISOString() },
    });
    expect(localBoot.managedOnly).toBe(true);
    expect(localBoot.localOpsAvailable).toBe(true);
    expect(localBoot.localTelemetryAvailable).toBe(true);
  });
});
