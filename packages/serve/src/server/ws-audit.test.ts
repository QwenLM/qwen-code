/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter, once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import express from 'express';
import WebSocket, { WebSocketServer } from 'ws';
import { expect, it, vi, onTestFinished } from 'vitest';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { mountAcpHttp, type MountAcpHttpOptions } from '../acp-http/index.js';
import { CredentialStore } from '../local-control/credentials.js';
import { forwardManagedAcpUpgrade } from '../managed-local-web.js';
import { WorkspaceRememberTaskLane } from '../workspace-remember.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import { SessionArchiveCoordinator } from './session-archive.js';
import type { AccessAuditRecord } from './access-audit.js';
import { startWsAudit } from './ws-audit.js';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  onTestFinished(() => {
    server.close();
  });
  await once(server, 'listening');
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function mount(
  managedTerminalUpgrade?: MountAcpHttpOptions['managedTerminalUpgrade'],
  extra: Partial<MountAcpHttpOptions> = {},
) {
  const records: AccessAuditRecord[] = [];
  const app = express();
  const bridge = { detachClient: vi.fn() } as unknown as HttpAcpBridge;
  const archiveCoordinator = new SessionArchiveCoordinator();
  const handle = mountAcpHttp(app, bridge, {
    boundWorkspace: '/ws',
    workspace: {} as MountAcpHttpOptions['workspace'],
    enabled: true,
    workspaceRememberLane: new WorkspaceRememberTaskLane(bridge),
    archiveCoordinator,
    requestedSessionIdAdmission: createRequestedSessionIdAdmission({
      archiveCoordinator,
      getBridges: () => [bridge],
      getPersistenceTargets: () => [],
    }),
    token: 'secret',
    managedTerminalUpgrade,
    accessAudit: {
      getPath: () => 'audit.log',
      write: (record) => records.push(record),
    },
    ...extra,
  });
  const server = createServer(app);
  handle?.attachServer(server);
  const host = await listen(server);
  return { records, url: `ws://${host}` };
}

it('pairs an authenticated upgrade with its close, not with a rejected attempt', async () => {
  const { records, url } = await mount();
  const denied = new WebSocket(`${url}/acp?secret`);
  await once(denied, 'error');
  const traceId = '3'.repeat(32);
  const client = new WebSocket(`${url}/acp?secret`, {
    headers: {
      authorization: 'Bearer secret',
      'x-request-id': 'secret',
      'x-forwarded-for': 'secret',
      traceparent: `00-${traceId}-${'4'.repeat(16)}-01`,
    },
  });
  await once(client, 'open');
  client.close(1000, 'secret');
  await vi.waitFor(() => expect(records).toHaveLength(3));
  expect(records).toMatchObject([
    { outcome: 'rejected', status: 401, auth: 'rejected' },
    {
      outcome: 'opened',
      status: 101,
      auth: 'bearer',
      sourceIp: '127.0.0.1',
      traceId,
      route: '/acp',
    },
    { outcome: 'closed', auth: 'bearer', requestId: records[1].requestId },
  ]);
  expect(records[0].requestId).not.toEqual(records[1].requestId);
  expect(JSON.stringify(records)).not.toContain('secret');
});

it('skips WebSocket auditing when file logging is off', async () => {
  const write = vi.fn();
  const { url } = await mount(undefined, {
    accessAudit: { getPath: () => '', write },
  });
  const client = new WebSocket(`${url}/acp`, {
    headers: { authorization: 'Bearer secret' },
  });
  await once(client, 'open');
  client.close();
  await once(client, 'close');
  expect(write).not.toHaveBeenCalled();
});

it('keeps non-dotted IPv4-mapped peer addresses and strips dotted form', () => {
  const records: AccessAuditRecord[] = [];
  const sink = {
    getPath: () => 'audit.log',
    write: (record: AccessAuditRecord) => records.push(record),
  };
  const makeReq = (remoteAddress: string) =>
    ({
      method: 'GET',
      headers: {},
      socket: Object.assign(new EventEmitter(), { remoteAddress }),
    }) as unknown as IncomingMessage;
  const hex = startWsAudit(sink, makeReq('::ffff:7f00:1'), '/acp')!;
  hex.opened();
  hex.close();
  const dotted = startWsAudit(sink, makeReq('::ffff:10.0.0.2'), '/acp')!;
  dotted.opened();
  dotted.close();
  expect(records).toMatchObject([
    { sourceIp: '::ffff:7f00:1', outcome: 'opened' },
    { sourceIp: '::ffff:7f00:1', outcome: 'closed' },
    { sourceIp: '10.0.0.2', outcome: 'opened' },
    { sourceIp: '10.0.0.2', outcome: 'closed' },
  ]);
});

it('waits for the managed upstream decision before recording an open', async () => {
  const upstream = createServer();
  const wss = new WebSocketServer({ noServer: true });
  upstream.on('upgrade', (req, socket, head) => {
    if (req.headers['sec-websocket-protocol'] !== 'qwen-bearer.secret') {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => ws.close());
  });
  const java = new URL(`http://${await listen(upstream)}`);
  const { records, url } = await mount({
    matches: (path) => path === '/managed/acp',
    forward: (...args) => forwardManagedAcpUpgrade(java, ...args),
  });
  const denied = new WebSocket(`${url}/managed/acp`);
  await once(denied, 'error');
  const client = new WebSocket(`${url}/managed/acp`, 'qwen-bearer.secret');
  await once(client, 'close');
  await vi.waitFor(() => expect(records).toHaveLength(3));
  expect(records).toMatchObject([
    { outcome: 'rejected', status: 403, auth: 'rejected' },
    { outcome: 'opened', status: 101, auth: 'managed-ticket' },
    {
      outcome: 'closed',
      auth: 'managed-ticket',
      closeReason: 'ws_1005',
      requestId: records[1].requestId,
    },
  ]);
  expect(JSON.stringify(records)).not.toContain('secret');
});

it('logs only the sanitized unknown upgrade path', async () => {
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const { url } = await mount();
  const denied = new WebSocket(`${url}/junk?secret=private`);
  denied.on('error', () => {});
  await new Promise<void>((resolve) => denied.once('close', () => resolve()));
  const logged = write.mock.calls.map(([chunk]) => String(chunk)).join('');
  expect(logged).toContain('unknown-path /junk');
  expect(logged).not.toContain('private');
  write.mockRestore();
});

it('marks desktop-relay WebSocket authentication', async () => {
  const credentials = new CredentialStore('secret');
  const relay = credentials.createDesktopRelayCredential({
    acpPath: '/acp',
    sessionId: 'session-1',
  });
  expect(relay).toBeDefined();
  const { records, url } = await mount(undefined, { credentials });
  const client = new WebSocket(`${url}/acp`, {
    headers: { authorization: `Bearer ${relay}` },
  });
  await once(client, 'open');
  client.close();
  await vi.waitFor(() => expect(records).toHaveLength(2));
  expect(records).toMatchObject([
    { outcome: 'opened', status: 101, auth: 'desktop-relay' },
    { outcome: 'closed', auth: 'desktop-relay' },
  ]);
});

it('records cookie auth and the server WebSocket close code on revocation', async () => {
  let revoke: (() => void) | undefined;
  const credentials = new CredentialStore('secret', {
    allowBearer: true,
    trustedBrowserOrigin: 'http://localhost:4170',
    verifyCookieHeader: (cookie) =>
      cookie?.includes('qwen_session=ok')
        ? {
            id: 'session-1',
            providerId: 'provider-1',
            providerType: 'oidc',
            subject: 'user-1',
            displayName: 'User',
            createdAt: 1,
            lastSeenAt: 1,
            expiresAt: Number.MAX_SAFE_INTEGER,
            idleExpiresAt: Number.MAX_SAFE_INTEGER,
          }
        : undefined,
    registerSessionConnection: (_id, onRevoke) => {
      revoke = onRevoke;
      return () => {
        revoke = undefined;
      };
    },
  });
  const { records, url } = await mount(undefined, { credentials });
  const client = new WebSocket(`${url}/acp`, {
    headers: {
      cookie: 'qwen_session=ok',
      origin: 'http://localhost:4170',
    },
  });
  await once(client, 'open');
  await vi.waitFor(() => expect(revoke).toBeDefined());
  revoke?.();
  await once(client, 'close');
  await vi.waitFor(() => expect(records).toHaveLength(2));
  expect(records).toMatchObject([
    { outcome: 'opened', status: 101, auth: 'oauth-cookie' },
    { outcome: 'closed', auth: 'oauth-cookie', closeReason: 'ws_4401' },
  ]);
});

it('records an upstream 5xx WebSocket upgrade as error', async () => {
  const upstream = createServer();
  upstream.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
  });
  const java = new URL(`http://${await listen(upstream)}`);
  const { records, url } = await mount({
    matches: (path) => path === '/managed/acp',
    forward: (...args) => forwardManagedAcpUpgrade(java, ...args),
  });
  const client = new WebSocket(`${url}/managed/acp`, 'qwen-bearer.secret');
  client.on('error', () => {});
  await new Promise<void>((resolve) => client.once('close', () => resolve()));
  await vi.waitFor(() => expect(records).toHaveLength(1));
  expect(records[0]).toMatchObject({ outcome: 'error', status: 503 });
});

it('records the client WebSocket close code on the managed path', async () => {
  const upstream = createServer();
  const wss = new WebSocketServer({ noServer: true });
  upstream.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => {});
    });
  });
  const java = new URL(`http://${await listen(upstream)}`);
  const { records, url } = await mount({
    matches: (path) => path === '/managed/acp',
    forward: (...args) => forwardManagedAcpUpgrade(java, ...args),
  });
  const client = new WebSocket(`${url}/managed/acp`, 'qwen-bearer.secret');
  await once(client, 'open');
  client.close(1000, 'bye');
  await vi.waitFor(() => expect(records).toHaveLength(2));
  expect(records[1]).toMatchObject({
    outcome: 'closed',
    auth: 'managed-ticket',
    closeReason: 'ws_1000',
  });
});

it('records an upstream failure after the managed 101 as upstream_error', async () => {
  const upstream = createServer();
  const wss = new WebSocketServer({ noServer: true });
  let upstreamWs: WebSocket | undefined;
  upstream.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      upstreamWs = ws;
    });
  });
  const java = new URL(`http://${await listen(upstream)}`);
  const { records, url } = await mount({
    matches: (path) => path === '/managed/acp',
    forward: (...args) => forwardManagedAcpUpgrade(java, ...args),
  });
  const client = new WebSocket(`${url}/managed/acp`, 'qwen-bearer.secret');
  client.on('error', () => {});
  await once(client, 'open');
  await vi.waitFor(() => expect(upstreamWs).toBeDefined());
  (
    upstreamWs as unknown as { _socket: import('node:net').Socket }
  )._socket.resetAndDestroy();
  await new Promise<void>((resolve) => client.once('close', () => resolve()));
  await vi.waitFor(() => expect(records).toHaveLength(2));
  expect(records[1]).toMatchObject({
    outcome: 'closed',
    auth: 'managed-ticket',
    closeReason: 'upstream_error',
  });
});

async function connectManagedClient(url: string) {
  const target = new URL(url);
  const client = connect(Number(target.port), target.hostname);
  onTestFinished(() => {
    client.destroy();
  });
  await once(client, 'connect');
  client.write(
    [
      'GET /managed/acp HTTP/1.1',
      `Host: ${target.host}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Protocol: qwen-bearer.secret',
      '',
      '',
    ].join('\r\n'),
  );
  return client;
}

it('retains a close code sent with the managed upgrade response', async () => {
  const upstream = createServer();
  const closeFrame = Buffer.from([0x88, 2, 0x11, 0x31]); // 4401
  upstream.on('upgrade', (_req, socket) => {
    const headers = Buffer.from(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n' +
        'Upgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n',
    );
    socket.write(Buffer.concat([headers, closeFrame]));
    socket.once('data', () => socket.end());
  });
  const java = new URL(`http://${await listen(upstream)}`);
  const { records, url } = await mount({
    matches: (path) => path === '/managed/acp',
    forward: (...args) => forwardManagedAcpUpgrade(java, ...args),
  });
  const client = await connectManagedClient(url);
  const chunks: Buffer[] = [];
  client.on('data', (chunk) => chunks.push(chunk));
  await vi.waitFor(() =>
    expect(Buffer.concat(chunks).subarray(-4)).toEqual(closeFrame),
  );
  // An empty Close reply must not replace the upstream's status.
  client.write(Buffer.from([0x88, 0x80, 1, 2, 3, 4]));
  await vi.waitFor(() => expect(records).toHaveLength(2));
  expect(records).toMatchObject([
    { outcome: 'opened', status: 101 },
    {
      outcome: 'closed',
      closeReason: 'ws_4401',
      requestId: records[0].requestId,
    },
  ]);
});

it('retains a client close code delivered in the managed upgrade head', async () => {
  const upstream = createServer();
  let upstreamSocket: import('node:stream').Duplex | undefined;
  upstream.on('upgrade', (_req, socket) => {
    upstreamSocket = socket;
    socket.on('error', () => {});
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n' +
        'Upgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n',
    );
  });
  const java = new URL(`http://${await listen(upstream)}`);
  const { records, url } = await mount({
    matches: (path) => path === '/managed/acp',
    forward: (...args) => forwardManagedAcpUpgrade(java, ...args),
  });
  const target = new URL(url);
  const client = connect(Number(target.port), target.hostname);
  onTestFinished(() => {
    client.destroy();
  });
  await once(client, 'connect');
  const closeFrame = Buffer.from([0x88, 0x82, 1, 2, 3, 4, 0x02, 0xea]);
  client.write(
    Buffer.concat([
      Buffer.from(
        [
          'GET /managed/acp HTTP/1.1',
          `Host: ${target.host}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Protocol: qwen-bearer.secret',
          '',
          '',
        ].join('\r\n'),
      ),
      closeFrame,
    ]),
  );
  await vi.waitFor(() => expect(upstreamSocket).toBeDefined());
  await vi.waitFor(() =>
    expect(records.some((r) => r.outcome === 'opened')).toBe(true),
  );
  client.destroy();
  await vi.waitFor(() => expect(records).toHaveLength(2));
  expect(records[1]).toMatchObject({
    outcome: 'closed',
    auth: 'managed-ticket',
    closeReason: 'ws_1000',
  });
});

async function pendingManagedUpgrade() {
  const upstream = createServer();
  let upstreamSocket: import('node:stream').Duplex | undefined;
  upstream.on('upgrade', (_req, socket) => {
    upstreamSocket = socket;
    socket.allowHalfOpen = false;
    socket.on('error', () => {});
    socket.resume();
  });
  const java = new URL(`http://${await listen(upstream)}`);
  const { records, url } = await mount({
    matches: (path) => path === '/managed/acp',
    forward: (...args) => forwardManagedAcpUpgrade(java, ...args),
  });
  const client = await connectManagedClient(url);
  await vi.waitFor(() => expect(upstreamSocket).toBeDefined());
  return {
    records,
    client,
    upstream: () => upstreamSocket,
  };
}

it('records a half-closed pending managed upgrade once as closed', async () => {
  const { records, client, upstream } = await pendingManagedUpgrade();
  client.end();
  await vi.waitFor(() => expect(records).toHaveLength(1));
  expect(records[0]).toMatchObject({
    outcome: 'closed',
    closeReason: 'client_half_close',
  });
  await vi.waitFor(() => expect(upstream()?.destroyed).toBe(true));
});

it('records a reset pending managed upgrade as closed, not error', async () => {
  const { records, client, upstream } = await pendingManagedUpgrade();
  client.resetAndDestroy();
  await vi.waitFor(() => expect(records).toHaveLength(1));
  expect(records[0]).toMatchObject({ outcome: 'closed' });
  expect(records[0].outcome).not.toBe('error');
  await vi.waitFor(() => expect(upstream()?.destroyed).toBe(true));
});
