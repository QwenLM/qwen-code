/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { createTeamAuth, type TeamAuth } from './managed-team-auth.js';
import { ManagedLocalPersonalWorker } from './managed-local-personal-worker.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  startManagedLocalGateway,
  type ManagedLocalGatewayHandle,
} from './managed-local-gateway.js';

describe('managed local team gateway', () => {
  const owner = {
    username: 'admin',
    actorId: 'owner',
    role: 'ADMIN',
    enabled: true,
  } as const;
  const sessions = new Map<
    string,
    NonNullable<ReturnType<TeamAuth['resolve']>>
  >();
  const upstream: IncomingMessage[] = [];
  const java = createServer((req, res) => {
    upstream.push(req);
    if (req.method === 'POST' && req.url?.endsWith('ticket')) {
      res.setHeader('Content-Type', 'application/json');
      res.write('{"ticket":"ticket",');
      res.end('"expiresInSeconds":30}');
      return;
    }
    res.end('ok');
  });
  let root: string;
  let gateway: ManagedLocalGatewayHandle;
  const closeChat = vi.fn(async () => {});

  beforeEach(async () => {
    closeChat.mockReset();
    closeChat.mockResolvedValue(undefined);
    sessions.clear();
    sessions.set('admin', owner);
    sessions.set('member', { ...owner, role: 'MEMBER' });
    sessions.set('disabled', { ...owner, enabled: false });
    sessions.set('other', { ...owner, actorId: 'other' });
    upstream.length = 0;
    await new Promise<void>((resolve) => java.listen(0, '127.0.0.1', resolve));
    const address = java.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing port');
    root = await mkdtemp(path.join(tmpdir(), 'team-gateway-'));
    await writeFile(
      path.join(root, 'index.html'),
      '<html><head></head><body>login</body></html>',
    );
    const router = express.Router();
    router.post('/login', express.json({ limit: '8kb' }), (req, res) => {
      res.json(req.body);
    });
    router.get('/me', (req, res) => {
      const user = sessions.get(req.headers.authorization?.slice(7) ?? '');
      res.status(user ? 200 : 401).json(user);
    });
    const auth = createTeamAuth(
      {
        needsSetup: () => false,
        authenticate: async () => owner,
        get: () => owner,
        list: vi.fn(),
        setup: vi.fn(),
        create: vi.fn(),
        setEnabled: vi.fn(),
        changePassword: vi.fn(),
        resetPassword: vi.fn(),
      },
      'initial',
    );
    router.use(auth.router);
    gateway = await startManagedLocalGateway({
      hostname: '127.0.0.1',
      port: 0,
      token: 'fixed',
      dataDirectory: root,
      webShellDir: root,
      discoveryDir: root,
      qwenCodeVersion: 'test',
      allowOrigins: ['https://other.example'],
      teamAuth: {
        router,
        resolve: (token) => sessions.get(token) ?? auth.resolve(token),
        trackSocket: (token, socket) =>
          sessions.has(token) || auth.trackSocket(token, socket),
        closeChat,
      },
      managedLocalWeb: {
        personalWorker: {
          controller: new ManagedLocalPersonalWorker(root, 'test', {}),
          authorized: () => false,
        },
        workerManagement: {
          publicUrl: `http://127.0.0.1:${address.port}`,
          tenantId: 'tenant',
          actorId: owner.actorId,
          authorized: () => false,
          java: {
            url: `http://127.0.0.1:${address.port}`,
            internalUrl: `http://127.0.0.1:${address.port}`,
            signingKey: '0123456789abcdef0123456789abcdef',
            operatorToken: 'operator-token',
          },
        },
        javaUrl: `http://127.0.0.1:${address.port}`,
        signingKey: '0123456789abcdef0123456789abcdef',
        tenantId: 'tenant',
        actorId: owner.actorId,
        productScope: 'local:test',
        agentId: 'qwen-code',
        approvalMode: 'auto-edit',
        dataDirectory: root,
      },
    });
  });

  afterEach(async () => {
    await gateway?.close();
    java.closeAllConnections();
    await new Promise<void>((resolve) => java.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  it('awaits team chat close before completing gateway shutdown', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    closeChat.mockReturnValueOnce(pending);
    let closed = false;
    const closing = gateway.close().then(() => {
      closed = true;
    });
    await vi.waitFor(() => expect(closeChat).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(closed).toBe(false);
    release();
    await closing;
    expect(closed).toBe(true);
  });

  it('serves anonymous login assets and same-origin account JSON only after Host validation', async () => {
    const client = request(gateway.url);
    const index = await client.get('/index.html').expect(200, /login/);
    expect(index.text).toContain(
      '<meta name="qwen-local-team" content="true">',
    );
    await client
      .post('/team/login')
      .set('Origin', gateway.url)
      .send({ username: 'alice' })
      .expect(200, { username: 'alice' });
    await client
      .get('/team/me')
      .set('Authorization', 'Bearer member')
      .expect(200, sessions.get('member')!);
    await client
      .get('/team/me')
      .set('Authorization', 'Bearer fixed')
      .expect(401);
    await client
      .post('/team/login')
      .set('Host', 'other.example')
      .send({})
      .expect(403);
    for (const origin of [
      'https://other.example',
      `http://localhost:${gateway.port}`,
      'null',
    ]) {
      await client
        .post('/team/login')
        .set('Origin', origin)
        .send({})
        .expect(403);
      await client
        .get('/health')
        .set('Origin', origin)
        .set('Authorization', 'Bearer admin')
        .expect(403);
    }
  });

  it('requires the active signing owner on every request, including process-global routes', async () => {
    const client = request(gateway.url);
    sessions.set('fixed', owner);
    for (const credential of [
      'fixed',
      'member',
      'disabled',
      'other',
      'unknown',
    ]) {
      const auth = `Bearer ${credential}`;
      for (const route of [
        '/health',
        '/managed/boot',
        '/daemon/update',
        '/image-proxy',
        '/managed/local/ops/status',
      ]) {
        await client.get(route).set('Authorization', auth).expect(401);
      }
      await client.post('/acp').set('Authorization', auth).send({}).expect(401);
    }
    await client.get('/health?token=admin').expect(401);
    for (const route of ['/managed/boot', '/capabilities']) {
      const { body } = await client
        .get(route)
        .set('Authorization', 'Bearer admin')
        .expect(200);
      expect(body.managedOnly).toBe(true);
      expect(body).not.toHaveProperty('managedSubSessionBinding');
      expect(body.features ?? []).not.toContain(
        'session_sub_session_send_managed',
      );
    }
    await client
      .get('/managed/local/worker')
      .set('Authorization', 'Bearer member')
      .expect(401);
    await client
      .get('/managed/local/worker')
      .set('Authorization', 'Bearer admin')
      .expect(200);
    await client
      .get('/daemon/update')
      .set('Authorization', 'Bearer admin')
      .expect(200);
    expect(upstream).toHaveLength(0);
    await client
      .post('/acp')
      .set('Origin', gateway.url)
      .set('Authorization', 'Bearer admin')
      .send({})
      .expect(200);
    expect(upstream[0].headers['x-qwen-actor-id']).toBe('owner');
    expect(upstream[0].headers.authorization).toBeUndefined();
    const sandbox = await client
      .get(`/mcp-app-sandbox?hostOrigin=${encodeURIComponent(gateway.url)}`)
      .redirects(0)
      .expect(302);
    expect(sandbox.headers['location']).toMatch(
      /^http:\/\/[0-9a-f-]+\.localhost:\d+\/mcp-app-sandbox$/u,
    );
    await client
      .get(
        `/mcp-app-sandbox?hostOrigin=${encodeURIComponent('https://evil.example')}`,
      )
      .expect(400);
    sessions.delete('admin');
    await client
      .post('/acp')
      .set('Authorization', 'Bearer admin')
      .send({})
      .expect(401);
    expect(upstream).toHaveLength(1);
  });

  it('applies the team session gate to worker management routes', async () => {
    const client = request(gateway.url);
    await client
      .get('/v1/personal-workers/nodes')
      .set('Authorization', 'Bearer member')
      .expect(401);
    expect(
      (
        await client
          .get('/v1/personal-workers/nodes')
          .set('Authorization', 'Bearer admin')
      ).status,
    ).not.toBe(403);
    await client.get('/v1/personal-workers/nodes').expect(401);
  });

  it('closes both ends of a browser upgrade when the issuing session logs out', async () => {
    const api = request(gateway.url);
    const login = await api
      .post('/team/auth/login')
      .send({ username: 'admin', password: 'example-password' })
      .expect(200);
    const token: string = login.body.token;
    await api
      .post('/api/agent/web-shell/v1/acp/ticket')
      .auth(token, { type: 'bearer' })
      .send({})
      .expect(200);
    const server = new WebSocketServer({ server: java });
    const connected = once(server, 'connection');
    const ws = new WebSocket(
      `${gateway.url.replace('http:', 'ws:')}/acp`,
      ['qwen-ws', 'qwen-bearer.ticket'],
      { origin: gateway.url },
    );
    try {
      await once(ws, 'open');
      const [peer, req] = await connected;
      expect(req.headers.authorization).toBeUndefined();
      expect(ws.protocol).toBe('qwen-ws');
      const closed = Promise.all([once(ws, 'close'), once(peer, 'close')]);
      await api
        .post('/team/auth/logout')
        .auth(token, { type: 'bearer' })
        .expect(204);
      await closed;
    } finally {
      ws.terminate();
      server.close();
    }
  });

  it.each(['/acp', '/api/agent/web-shell/v1/sessions/sess-1/terminal'])(
    'checks the team session independently of the Java ticket for %s',
    async (route) => {
      const upgrade = (
        credential: string,
        origin = gateway.url,
        target = route,
      ) =>
        request(gateway.url)
          .get(target)
          .set({
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            Origin: origin,
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket',
            ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
          });
      for (const credential of [
        '',
        'fixed',
        'member',
        'disabled',
        'other',
        'admin',
      ]) {
        await upgrade(credential).expect(401);
      }
      await upgrade('admin', 'https://other.example').expect(403);
      expect(upstream).toHaveLength(0);
      const mint = () =>
        request(gateway.url)
          .post(
            `/api/agent/web-shell/v1/${route === '/acp' ? 'acp/ticket' : 'sessions/terminal-ticket'}`,
          )
          .set('Authorization', 'Bearer admin')
          .send({})
          .expect(200, { ticket: 'ticket', expiresInSeconds: 30 });
      await mint();
      const otherRoute =
        route === '/acp'
          ? '/api/agent/web-shell/v1/sessions/sess-1/terminal'
          : '/acp';
      await upgrade('', gateway.url, otherRoute).expect(401);
      sessions.set('second', owner);
      await upgrade('second').expect(401);
      await upgrade('', 'https://other.example').expect(403);
      await upgrade('')
        .set(
          'Sec-WebSocket-Protocol',
          'qwen-ws, qwen-bearer.ticket, qwen-bearer.other',
        )
        .expect(401);
      await upgrade('').expect(200);
      expect(upstream).toHaveLength(2);
      for (const req of upstream)
        expect(req.headers.authorization).toBeUndefined();
      expect(upstream[1].headers['sec-websocket-protocol']).toBe(
        'qwen-ws, qwen-bearer.ticket',
      );
      await upgrade('').expect(401);
      await mint();
      sessions.delete('admin');
      await upgrade('').expect(401);
      sessions.set('admin', owner);
      await mint();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_000);
      try {
        await upgrade('').expect(401);
      } finally {
        clock.mockRestore();
      }
      expect(upstream).toHaveLength(4);
    },
  );
});
