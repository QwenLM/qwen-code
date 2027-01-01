/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHmac, createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runManagedWebServe } from './managed-web-serve.js';

const browserToken = 'browser-token';
const signingKey = 'operator-signing-key-with-thirty-two-bytes\n ';

describe('dedicated Managed Web gateway', () => {
  let directory: string;
  let configFile: string;
  let keyFile: string;
  let apiUrl: string;
  let peer: ReturnType<typeof createServer>;
  let gateway: Awaited<ReturnType<typeof runManagedWebServe>> | undefined;
  let handler: (req: IncomingMessage, res: ServerResponse) => void;
  const calls: Array<{
    url?: string;
    headers: IncomingMessage['headers'];
    body: Buffer;
  }> = [];

  beforeEach(async () => {
    vi.stubEnv('QWEN_SERVER_TOKEN', undefined);
    calls.length = 0;
    directory = await mkdtemp(join(tmpdir(), 'qwen-managed-gateway-'));
    await mkdir(join(directory, 'assets'));
    await writeFile(
      join(directory, 'index.html'),
      '<html><head></head><body>WebShell</body></html>',
    );
    await writeFile(join(directory, 'assets', 'app-12345678.js'), 'app;');
    keyFile = join(directory, 'operator-signing-key');
    await writeFile(keyFile, signingKey, { mode: 0o600 });
    handler = (_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
    };
    peer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      calls.push({
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      handler(req, res);
    });
    await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve));
    const address = peer.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing peer port');
    apiUrl = `http://127.0.0.1:${address.port}`;
    configFile = join(directory, 'gateway.json');
    await saveConfig();
  });

  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
    peer.closeAllConnections();
    await new Promise<void>((resolve) => peer.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function saveConfig(extra: Record<string, unknown> = {}) {
    return writeFile(
      configFile,
      JSON.stringify({
        apiUrl,
        tenantId: 'tenant-a',
        actorId: 'operator-a',
        signingKeyFile: keyFile,
        ...extra,
      }),
    );
  }

  async function start(
    options: Partial<Parameters<typeof runManagedWebServe>[0]> = {},
  ) {
    gateway = await runManagedWebServe(
      {
        configFile,
        hostname: '127.0.0.1',
        port: 0,
        token: browserToken,
        ...options,
      },
      { webShellDir: directory, installSignalHandlers: false },
    );
    return gateway;
  }

  function get(path: string, options: RequestInit = {}) {
    return fetch(`${gateway!.url}${path}`, {
      ...options,
      headers: { Authorization: `Bearer ${browserToken}`, ...options.headers },
    });
  }

  it('serves public assets and authenticated Managed-only boot with a short browser token', async () => {
    await start();
    const html = await (await fetch(`${gateway!.url}/`)).text();
    expect(html).toContain('<meta name="qwen-managed-app" content="true">');
    expect(html).not.toContain(browserToken);
    expect(html).not.toContain(signingKey);
    expect(
      await (await fetch(`${gateway!.url}/assets/app-12345678.js`)).text(),
    ).toBe('app;');
    for (const path of ['/managed/boot', '/capabilities', '/health']) {
      expect((await fetch(`${gateway!.url}${path}`)).status).toBe(401);
      expect(
        (await get(path, { headers: { Authorization: 'Bearer wrong' } }))
          .status,
      ).toBe(401);
    }
    const boot = await (await get('/managed/boot')).json();
    expect(boot).toMatchObject({
      mode: 'managed',
      managedOnly: true,
      agentId: 'qwen-code',
      enableWorkspaceBinding: true,
    });
    expect(JSON.stringify(boot)).not.toContain(keyFile);
    expect(JSON.stringify(boot)).not.toContain(signingKey);
    expect(await (await get('/capabilities')).json()).toEqual({
      mode: 'managed',
    });
    expect((await get('/health')).ok).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('rejects daemon routes even with a valid browser token and HTML Accept', async () => {
    await start();
    for (const accept of ['application/json', 'text/html']) {
      for (const [method, path] of [
        ['GET', '/file?path=operator-signing-key'],
        ['GET', '/file/bytes?path=operator-signing-key'],
        ['POST', '/workspaces'],
        ['POST', '/workspaces/key-dir/trust/grant'],
        ['GET', '/workspaces/key-dir/file?path=operator-signing-key'],
        ['POST', '/session'],
        ['GET', '/session/id'],
        ['POST', '/session/id/shell'],
        ['POST', '/workspace/settings'],
        ['POST', '/workspace/mcp/initialize'],
        ['POST', '/workspace/mcp/server/restart'],
        ['POST', '/desktop-relay/credential'],
        ['GET', '/acp/extra'],
        ['PUT', '/acp'],
        ['GET', '/internal/managed-session-store/v1/read'],
        ['GET', '/v1/agents/sessions'],
      ]) {
        const response = await get(path!, {
          method,
          headers: { Accept: accept },
        });
        expect(response.status, `${method} ${path} ${accept}`).toBe(404);
        expect(response.headers.get('Content-Type')).toContain(
          'application/json',
        );
      }
    }
    expect(calls).toHaveLength(0);
  });

  it('signs exact bytes with the fixed principal and preserves artifact range', async () => {
    await start();
    const path = '/api/agent/web-shell/v1/sessions/create?q=a%2Fb+c';
    const body = ' {"input":"汉字"}\n';
    const response = await get(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'one-command',
        'X-Qwen-Tenant-Id': 'attacker',
        'X-Qwen-Actor-Id': 'administrator',
        'X-Qwen-Writer-Token': 'private-value',
        Origin: gateway!.url,
      },
      body,
    });
    expect(response.status).toBe(200);
    const call = calls[0]!;
    expect(call.body.toString()).toBe(body);
    expect(call.headers['x-qwen-tenant-id']).toBe('tenant-a');
    expect(call.headers['x-qwen-actor-id']).toBe('operator-a');
    expect(call.headers.authorization).toBeUndefined();
    expect(call.headers['x-qwen-writer-token']).toBeUndefined();
    const canonical = `qwen-broker-auth-v1\nPOST\n/api/agent/web-shell/v1/sessions/create\nq=a%2Fb+c\ntenant-a\noperator-a\n${call.headers['x-qwen-signature-timestamp']}\n${createHash('sha256').update(body).digest('hex')}\none-command`;
    expect(call.headers['x-qwen-signature']).toBe(
      `v1=${createHmac('sha256', signingKey).update(canonical).digest('hex')}`,
    );
    expect(
      (
        await get('/v1/agents/sessions/s1/artifacts/a1/content', {
          headers: { Range: 'bytes=0-2', 'If-Match': '"revision"' },
        })
      ).status,
    ).toBe(200);
    expect(calls[1]?.headers.range).toBe('bytes=0-2');
    expect(calls[1]?.headers['if-match']).toBe('"revision"');
    const hookCatalog =
      '/v1/agents/sessions/6f1c7d7e-3a4b-4c2d-9e8f-0123456789ab/hook-catalog';
    expect((await get(hookCatalog)).status).toBe(200);
    expect(calls[2]).toMatchObject({
      url: hookCatalog,
      headers: {
        'x-qwen-tenant-id': 'tenant-a',
        'x-qwen-actor-id': 'operator-a',
      },
    });
    expect((await get(hookCatalog, { method: 'POST' })).status).toBe(404);
    expect(calls).toHaveLength(3);
  });

  it('signs and proxies /acp POST, SSE GET with resume headers, DELETE, and CORS preflight', async () => {
    let sseDisconnected = false;
    handler = (req, res) => {
      if (req.method === 'POST') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Acp-Connection-Id', 'conn-42');
        res.end('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}');
        return;
      }
      if (req.method === 'GET') {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('X-Accel-Buffering', 'no');
        res.write('id: 2\ndata: {"jsonrpc":"2.0","id":2,"result":{}}\n\n');
        res.once('close', () => {
          sseDisconnected = true;
        });
        return;
      }
      res.statusCode = 202;
      res.end();
    };
    await start({ allowOrigins: ['https://managed.example'] });

    // Unauthenticated /acp stays refused.
    expect(
      (await fetch(`${gateway!.url}/acp`, { method: 'POST' })).status,
    ).toBe(401);

    // Cross-origin preflight advertises ACP headers.
    const preflight = await fetch(`${gateway!.url}/acp`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://managed.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers':
          'Authorization, Content-Type, Acp-Connection-Id, Acp-Session-Id, Last-Event-ID',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain(
      'Acp-Connection-Id',
    );
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain(
      'Acp-Session-Id',
    );
    expect(preflight.headers.get('Access-Control-Expose-Headers')).toContain(
      'Acp-Connection-Id',
    );

    // POST /acp initialize signs exact bytes and forwards Acp-Connection-Id back.
    const initBody =
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}';
    const init = await get('/acp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Qwen-Tenant-Id': 'attacker',
        'X-Qwen-Actor-Id': 'admin',
      },
      body: initBody,
    });
    expect(init.status).toBe(200);
    expect(init.headers.get('Acp-Connection-Id')).toBe('conn-42');
    expect(calls[0]?.url).toBe('/acp');
    expect(calls[0]?.headers['x-qwen-tenant-id']).toBe('tenant-a');
    expect(calls[0]?.headers['x-qwen-actor-id']).toBe('operator-a');
    expect(calls[0]?.body.toString()).toBe(initBody);

    // GET /acp forwards ACP headers + Last-Event-ID and streams SSE without buffering.
    const controller = new AbortController();
    const sse = await get('/acp', {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'Acp-Connection-Id': 'conn-42',
        'Acp-Session-Id': 'sess-1',
        'Last-Event-ID': '1',
      },
      signal: controller.signal,
    });
    expect(sse.status).toBe(200);
    expect(calls[1]?.headers['acp-connection-id']).toBe('conn-42');
    expect(calls[1]?.headers['acp-session-id']).toBe('sess-1');
    expect(calls[1]?.headers['last-event-id']).toBe('1');
    const reader = sse.body!.getReader();
    const chunk = new TextDecoder().decode((await reader.read()).value);
    expect(chunk).toContain('id: 2');
    controller.abort();
    await reader.cancel().catch(() => {});
    await vi.waitFor(() => expect(sseDisconnected).toBe(true));

    // DELETE /acp forwards connection ID and signs empty body.
    const closed = await get('/acp', {
      method: 'DELETE',
      headers: { 'Acp-Connection-Id': 'conn-42' },
    });
    expect(closed.status).toBe(202);
    expect(calls[2]?.url).toBe('/acp');
    expect(calls[2]?.headers['acp-connection-id']).toBe('conn-42');
  });

  it('streams SSE without buffering and closes upstream on browser disconnect', async () => {
    let disconnected = false;
    handler = (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write('data: {"ready":true}\n\n');
      res.once('close', () => {
        disconnected = true;
      });
    };
    await start();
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
    await reader.cancel().catch(() => {});
    await vi.waitFor(() => expect(disconnected).toBe(true));
  });

  it('supports authenticated non-loopback HTTP and an explicit TLS ingress origin', async () => {
    await start({
      hostname: '0.0.0.0',
      allowOrigins: ['https://managed.example'],
    });
    const url = gateway!.url.replace('0.0.0.0', '127.0.0.1');
    for (const origin of [url, 'https://managed.example']) {
      const response = await fetch(`${url}/managed/boot`, {
        headers: { Authorization: `Bearer ${browserToken}`, Origin: origin },
      });
      expect(response.status).toBe(200);
    }
    expect(
      (
        await fetch(`${url}/managed/boot`, {
          headers: {
            Authorization: `Bearer ${browserToken}`,
            Origin: 'https://attacker.example',
          },
        })
      ).status,
    ).toBe(403);
    await new Promise<void>((resolve, reject) => {
      const upgrade = request(`${url}/acp`, {
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          Authorization: `Bearer ${browserToken}`,
        },
      });
      upgrade.on('upgrade', () =>
        reject(new Error('Gateway accepted a WebSocket upgrade')),
      );
      upgrade.on('error', () => resolve());
      upgrade.end();
    });
  });

  it('forwards the terminal upgrade to the control plane with its ticket subprotocol', async () => {
    let peerPath: string | undefined;
    let peerProtocol: string | undefined;
    let peerAuthorization: string | undefined;
    let peerSocket: import('node:stream').Duplex | undefined;
    peer.on('upgrade', (req, socket) => {
      peerSocket = socket;
      peerPath = req.url;
      peerProtocol = req.headers['sec-websocket-protocol'];
      peerAuthorization = req.headers['authorization'];
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
      socket.on('data', (chunk) => socket.write(chunk));
    });
    await start();
    const result = await new Promise<{
      status: number;
      protocol?: string;
    }>((resolve, reject) => {
      const upgrade = request(
        `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
        {
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
            Authorization: `Bearer ${browserToken}`,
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
      upgrade.on('response', (res) => resolve({ status: res.statusCode ?? 0 }));
      upgrade.on('error', reject);
      upgrade.end();
    });
    expect(result.status).toBe(101);
    expect(result.protocol).toBe('qwen-ws');
    expect(peerPath).toBe(
      '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1',
    );
    expect(peerProtocol).toBe('qwen-ws, qwen-bearer.ticket-abc');
    // The gateway bearer must not leak to the control-plane upgrade.
    expect(peerAuthorization).toBeUndefined();
    peerSocket?.destroy();
  });

  it('forwards ticket-authenticated /acp WebSocket upgrades and rejects non-ticket or query-bearing /acp upgrades', async () => {
    let peerPath: string | undefined;
    let peerProtocol: string | undefined;
    let peerAuthorization: string | undefined;
    let peerSocket: import('node:stream').Duplex | undefined;
    peer.on('upgrade', (req, socket) => {
      peerSocket = socket;
      peerPath = req.url;
      peerProtocol = req.headers['sec-websocket-protocol'];
      peerAuthorization = req.headers['authorization'];
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
    });
    await start();
    const upgraded = await new Promise<{ status: number; protocol?: string }>(
      (resolve, reject) => {
        const upgrade = request(`${gateway!.url}/acp`, {
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.acp-ticket-xyz',
            Authorization: `Bearer ${browserToken}`,
          },
        });
        upgrade.on('upgrade', (res, socket) => {
          socket.destroy();
          resolve({
            status: res.statusCode ?? 0,
            protocol: res.headers['sec-websocket-protocol'],
          });
        });
        upgrade.on('response', (res) =>
          resolve({ status: res.statusCode ?? 0 }),
        );
        upgrade.on('error', reject);
        upgrade.end();
      },
    );
    expect(upgraded).toEqual({ status: 101, protocol: 'qwen-ws' });
    expect(peerPath).toBe('/acp');
    expect(peerProtocol).toBe('qwen-ws, qwen-bearer.acp-ticket-xyz');
    expect(peerAuthorization).toBeUndefined();
    peerSocket?.destroy();

    for (const bad of [
      {
        url: `${gateway!.url}/acp?extra=1`,
        protocol: 'qwen-ws, qwen-bearer.acp-ticket-xyz',
      },
      {
        url: `${gateway!.url}/acp`,
        protocol: 'qwen-ws',
      },
    ]) {
      await new Promise<void>((resolve, reject) => {
        const upgrade = request(bad.url, {
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Protocol': bad.protocol,
          },
        });
        upgrade.on('upgrade', () =>
          reject(new Error(`Unexpectedly upgraded ${bad.url}`)),
        );
        upgrade.on('error', () => resolve());
        upgrade.end();
      });
    }
  });

  it('rejects dot-only selectors at the standalone gateway while preserving ordinary dotted ids', async () => {
    const peerPaths: string[] = [];
    const peerSockets = new Set<import('node:stream').Duplex>();
    peer.on('upgrade', (_req, socket) => {
      peerSockets.add(socket);
      peerPaths.push(_req.url ?? '');
      socket.resume();
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
    });
    await start();
    try {
      const statuses: number[] = [];
      for (const selector of ['.', '..', 'tenant.v1']) {
        statuses.push(
          await new Promise<number>((resolve, reject) => {
            const upgrade = request(
              {
                host: new URL(gateway!.url).hostname,
                port: Number(new URL(gateway!.url).port),
                path: `/api/agent/web-shell/v1/sessions/${selector}/terminal?terminalId=t1`,
                headers: {
                  Connection: 'Upgrade',
                  Upgrade: 'websocket',
                  'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                  'Sec-WebSocket-Version': '13',
                  'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
                  Authorization: `Bearer ${browserToken}`,
                },
              },
              (res) => {
                res.resume();
                res.once('end', () => resolve(res.statusCode ?? 0));
              },
            );
            upgrade.on('upgrade', (res, socket) => {
              socket.destroy();
              resolve(res.statusCode ?? 0);
            });
            upgrade.on('error', (error: Error) => {
              if (error.message === 'selector probe timed out') reject(error);
              else resolve(0);
            });
            upgrade.on('close', () => resolve(0));
            upgrade.setTimeout(5_000, () =>
              upgrade.destroy(new Error('selector probe timed out')),
            );
            upgrade.end();
          }),
        );
      }
      expect(statuses).toEqual([0, 0, 101]);
      expect(peerPaths).toEqual([
        '/api/agent/web-shell/v1/sessions/tenant.v1/terminal?terminalId=t1',
      ]);
    } finally {
      for (const socket of peerSockets) socket.destroy();
    }
  });

  it('relays distinct post-upgrade payloads in both directions', async () => {
    let peerSocket: import('node:stream').Duplex | undefined;
    let browserSocket: import('node:stream').Duplex | undefined;
    peer.on('upgrade', (_req, socket) => {
      peerSocket = socket;
      socket.resume();
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
      socket.on('data', (chunk) => {
        if (chunk.toString().includes('browser-to-java'))
          socket.write('java-to-browser');
      });
    });
    await start();
    try {
      const echoed = await new Promise<string>((resolve, reject) => {
        const upgrade = request(
          `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
          {
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
              Authorization: `Bearer ${browserToken}`,
            },
          },
        );
        upgrade.on('upgrade', (_res, socket) => {
          browserSocket = socket;
          socket.on('data', (chunk) => {
            if (chunk.toString().includes('java-to-browser'))
              resolve('java-to-browser');
          });
          socket.write('browser-to-java');
        });
        upgrade.on('response', (res) => {
          res.resume();
          reject(new Error(`upgrade refused: ${res.statusCode}`));
        });
        upgrade.on('error', reject);
        upgrade.end();
      });
      expect(echoed).toBe('java-to-browser');
    } finally {
      browserSocket?.destroy();
      peerSocket?.destroy();
    }
  });

  it('forwards the control-plane refusal status instead of completing a 101 relay', async () => {
    handler = (_req, res) => {
      res.writeHead(401);
      res.end();
    };
    await start();
    const status = await new Promise<number>((resolve, reject) => {
      const upgrade = request(
        `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
        {
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
            Authorization: `Bearer ${browserToken}`,
          },
        },
      );
      upgrade.on('upgrade', () =>
        reject(new Error('refused ticket was upgraded')),
      );
      upgrade.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      upgrade.on('error', reject);
      upgrade.end();
    });
    expect(status).toBe(401);
  });

  it('tears down the upstream tunnel when the browser drops abruptly after the 101', async () => {
    let peerSocket: import('node:stream').Duplex | undefined;
    peer.on('upgrade', (_req, socket) => {
      peerSocket = socket;
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
      socket.on('data', (chunk) => socket.write(chunk));
    });
    await start();
    const clientSocket = await new Promise<import('node:net').Socket>(
      (resolve, reject) => {
        const upgrade = request(
          `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
          {
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
              Authorization: `Bearer ${browserToken}`,
            },
          },
        );
        upgrade.on('upgrade', (_res, socket) => resolve(socket));
        upgrade.on('response', (res) =>
          reject(new Error(`upgrade refused: ${res.statusCode}`)),
        );
        upgrade.on('error', reject);
        upgrade.end();
      },
    );
    expect(peerSocket).toBeDefined();
    // The control-plane relay reads EOF on its browser leg as 'end' (a full
    // 'close' needs the peer's writable side closed too); either proves the
    // tunnel was torn down rather than left half-open.
    const peerClosed = new Promise<void>((resolve) => {
      peerSocket!.once('close', () => resolve());
      peerSocket!.once('end', () => resolve());
    });
    const timeout = (message: string) =>
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(message)), 5_000).unref(),
      );
    // An abrupt browser teardown (RST) emits 'close' without 'end'; after the
    // 101 Node has detached the socket from the ClientRequest, so the tunnel
    // must be destroyed explicitly or the control-plane relay never sees EOF
    // and the PTY plus its durable hold leak.
    clientSocket.resetAndDestroy();
    await Promise.race([
      peerClosed,
      timeout('upstream tunnel survived an abrupt browser teardown'),
    ]);
    peerSocket?.destroy();
  });

  it('shutdown destroys an attached terminal instead of hanging', async () => {
    let peerSocket: import('node:stream').Duplex | undefined;
    peer.on('upgrade', (_req, socket) => {
      peerSocket = socket;
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
      socket.on('data', (chunk) => socket.write(chunk));
    });
    await start();
    const clientSocket = await new Promise<import('node:stream').Duplex>(
      (resolve, reject) => {
        const upgrade = request(
          `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
          {
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
              Authorization: `Bearer ${browserToken}`,
            },
          },
        );
        upgrade.on('upgrade', (_res, socket) => resolve(socket));
        upgrade.on('response', (res) =>
          reject(new Error(`upgrade refused: ${res.statusCode}`)),
        );
        upgrade.on('error', reject);
        upgrade.end();
      },
    );
    const clientClosed = new Promise<void>((resolve) =>
      clientSocket.once('close', () => resolve()),
    );
    const timeout = (message: string) =>
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(message)), 5_000).unref(),
      );
    // An attached, idle terminal is an upgraded socket closeAllConnections()
    // does not reach; shutdown must destroy it rather than wait on it.
    await Promise.race([
      gateway!.close(),
      timeout('gateway close hung with a terminal attached'),
    ]);
    await Promise.race([
      clientClosed,
      timeout('terminal socket survived gateway shutdown'),
    ]);
    peerSocket?.destroy();
  });

  it('shutdown tears down an in-flight upgrade whose 101 is withheld', async () => {
    let peerSocket: import('node:stream').Duplex | undefined;
    const peerReceived = new Promise<void>((resolve) => {
      peer.on('upgrade', (_req, socket) => {
        peerSocket = socket;
        socket.resume();
        // Withhold the 101 so the upgrade stays in flight at shutdown.
        resolve();
      });
    });
    await start();
    const clientSocket = await new Promise<import('node:stream').Duplex>(
      (resolve, reject) => {
        const upgrade = request(
          `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
          {
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
              Authorization: `Bearer ${browserToken}`,
            },
          },
        );
        upgrade.on('socket', (socket) => resolve(socket));
        upgrade.on('error', reject);
        upgrade.end();
      },
    );
    let relayed101 = false;
    clientSocket.on('data', (chunk) => {
      if (chunk.toString().includes('101')) relayed101 = true;
    });
    const clientClosed = new Promise<void>((resolve) =>
      clientSocket.once('close', () => resolve()),
    );
    const timeout = (message: string) =>
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(message)), 5_000).unref(),
      );
    // Ensure the control-plane leg is actually established before shutdown.
    await Promise.race([
      peerReceived,
      timeout('peer never received the upgrade'),
    ]);
    await Promise.race([
      gateway!.close(),
      timeout('gateway close hung with an in-flight upgrade'),
    ]);
    // Shutdown must tear the browser end down rather than wait on the in-flight
    // upgrade, and no late 101 may be relayed to a client that no longer exists.
    await Promise.race([
      clientClosed,
      timeout('client socket survived gateway shutdown'),
    ]);
    expect(relayed101).toBe(false);
    // The control-plane leg is destroyed by shutdown; drop our reference so the
    // peer server can close cleanly.
    peerSocket?.destroy();
  });

  it('fails before listening for invalid configuration or missing, weak, shared credentials', async () => {
    for (const token of [
      undefined,
      '',
      ' \t ',
      signingKey,
      signingKey.trim(),
    ]) {
      await expect(start({ token })).rejects.toThrow(
        'non-empty browser token and an independent signing key',
      );
    }
    for (const values of [
      { apiUrl: 'http://remote.example' },
      { apiUrl: `${apiUrl}/internal` },
      { apiUrl: `${apiUrl}?secret=x` },
      { tenantId: 'bad tenant' },
      { actorId: '' },
      { signingKeyFile: 'relative-key' },
      { signingKey: 'must-not-be-in-config' },
    ]) {
      await saveConfig(values);
      await expect(start()).rejects.toThrow(/Managed Web/u);
    }
    await saveConfig();
    await writeFile(keyFile, 'weak');
    await expect(start()).rejects.toThrow(
      'non-empty browser token and an independent signing key',
    );
    await writeFile(keyFile, signingKey);
    vi.stubEnv('QWEN_SERVER_TOKEN', browserToken);
    await start({ token: undefined });
    expect((await get('/health')).ok).toBe(true);
  });

  it('mounts the authenticated image-proxy route between bearerAuth and the 404 catch-all', async () => {
    await start();
    const probe = `/image-proxy?url=${encodeURIComponent('http://127.0.0.1/x.png')}`;
    // Unauthenticated and wrong-bearer probes must die at bearerAuth, not at
    // the route (400) or the catch-all (404).
    expect((await fetch(`${gateway!.url}${probe}`)).status).toBe(401);
    expect(
      (await get(probe, { headers: { Authorization: 'Bearer wrong' } })).status,
    ).toBe(401);
    // With the browser token the route validates and refuses the private
    // target without touching the control plane.
    expect((await get(probe)).status).toBe(400);
    expect(
      (await get(probe, { headers: { 'Sec-Fetch-Site': 'cross-site' } }))
        .status,
    ).toBe(403);
    expect(calls).toHaveLength(0);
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
    await start();
    const response = await get(
      `/image-proxy?url=${encodeURIComponent('https://93.184.216.34/shot.png')}`,
    );
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect(upstreamDispatcher).toBeDefined();
    const destroySpy = vi.spyOn(upstreamDispatcher!, 'destroy');
    await gateway!.close();
    expect(destroySpy).toHaveBeenCalled();
  });
});
