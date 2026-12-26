/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { mountAcpHttp } from '../acp-http/index.js';
import { bearerAuth } from '../auth.js';
import { registerRemoteOAuthSessionRoutes } from './routes.js';
import {
  cookieOf,
  createOAuthTestFixture,
  withTimeout,
} from './revoke-disconnect.test-helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface WsHandle {
  ws: WebSocket;
  closed: Promise<{ code: number; reason: string }>;
  isClosed(): boolean;
}

function openWs(
  url: string,
  headers: Record<string, string>,
): Promise<WsHandle> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let closed = false;
    let resolveClosed!: (value: { code: number; reason: string }) => void;
    const closedPromise = new Promise<{ code: number; reason: string }>((r) => {
      resolveClosed = r;
    });
    ws.on('close', (code, reason) => {
      closed = true;
      resolveClosed({ code, reason: reason.toString() });
    });
    ws.once('open', () => {
      resolve({ ws, closed: closedPromise, isClosed: () => closed });
    });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(new Error(`Unexpected WS status ${res.statusCode}`));
    });
    ws.once('error', reject);
  });
}

async function expectWsStillOpen(handle: WsHandle): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(handle.isClosed()).toBe(false);
  expect(handle.ws.readyState).toBe(WebSocket.OPEN);
}

/**
 * A raw WebSocket client that completes the upgrade handshake but then never
 * parses or answers any server frame — in particular it never replies to the
 * server's Close frame. Used to prove the server force-tears-down a revoked
 * connection instead of waiting for the peer's Close handshake.
 */
function openRawWsIgnoringClose(
  wsUrl: string,
  headers: Record<string, string>,
): Promise<{ socket: net.Socket; closed: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString('base64');
    let resolveClosed!: () => void;
    const closed = new Promise<void>((r) => {
      resolveClosed = r;
    });
    const socket = net.connect(Number(url.port), url.hostname, () => {
      socket.write(
        [
          `GET ${url.pathname} HTTP/1.1`,
          `Host: ${url.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          '',
          '',
        ].join('\r\n'),
      );
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    socket.on('data', (chunk: Buffer) => {
      if (upgraded) return; // deliberately ignore all post-upgrade frames
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const statusLine = buf.subarray(0, idx).toString().split('\r\n')[0];
      if (!statusLine.includes('101')) {
        reject(new Error(`WS handshake failed: ${statusLine}`));
        socket.destroy();
        return;
      }
      upgraded = true;
      resolve({ socket, closed });
    });
    socket.once('close', () => resolveClosed());
    socket.once('error', (err) => {
      if (!upgraded) reject(err);
    });
  });
}

async function mountFixture() {
  const app = express();
  app.use(express.json());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;

  const { runtime, credentials, createSession } = createOAuthTestFixture(
    origin,
    'static-bearer',
  );

  app.use(bearerAuth(credentials));
  registerRemoteOAuthSessionRoutes(app, runtime, {
    strictMutationGate: (_req, _res, next) => next(),
  });

  const handle = mountAcpHttp(
    app,
    {
      getSession: () => undefined,
      listSessions: () => [],
    } as never,
    {
      hostname: '127.0.0.1',
      boundWorkspace: '/tmp/ws-revoke',
      token: 'static-bearer',
      credentials,
      workspace: {} as never,
      requestedSessionIdAdmission: {} as never,
      workspaceRememberLane: { dispose: () => {} } as never,
    },
  );
  expect(handle).toBeDefined();
  handle!.attachServer(server);
  cleanups.push(async () => {
    handle!.dispose();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return {
    origin,
    wsUrl: `ws://127.0.0.1:${port}/acp`,
    runtime,
    createSession,
  };
}

describe('OAuth session revocation disconnects WebSocket connections', () => {
  it('closes target OAuth WS with 4401 on DELETE, logout, and revoke-all while keeping other sessions and bearer alive', async () => {
    const fixture = await mountFixture();
    const s1 = fixture.createSession();
    const s2 = fixture.createSession();
    const ws1 = await openWs(fixture.wsUrl, {
      Origin: fixture.origin,
      Cookie: cookieOf(s1.cookieValue),
    });
    const ws2 = await openWs(fixture.wsUrl, {
      Origin: fixture.origin,
      Cookie: cookieOf(s2.cookieValue),
    });
    const bearerWs = await openWs(fixture.wsUrl, {
      Origin: fixture.origin,
      Authorization: 'Bearer static-bearer',
    });

    const del = await fetch(
      `${fixture.origin}/auth/oauth/sessions/${s1.session.id}`,
      {
        method: 'DELETE',
        headers: {
          Cookie: cookieOf(s2.cookieValue),
          Origin: fixture.origin,
        },
      },
    );
    expect(del.status).toBe(204);
    expect(await withTimeout(ws1.closed)).toEqual({
      code: 4401,
      reason: 'Session revoked',
    });
    await expectWsStillOpen(ws2);
    await expectWsStillOpen(bearerWs);

    const logout = await fetch(`${fixture.origin}/auth/oauth/logout`, {
      method: 'POST',
      headers: {
        Cookie: cookieOf(s2.cookieValue),
        Origin: fixture.origin,
      },
    });
    expect(logout.status).toBe(204);
    expect(await withTimeout(ws2.closed)).toEqual({
      code: 4401,
      reason: 'Session revoked',
    });
    await expectWsStillOpen(bearerWs);

    const s3 = fixture.createSession();
    const s4 = fixture.createSession();
    const ws3 = await openWs(fixture.wsUrl, {
      Origin: fixture.origin,
      Cookie: cookieOf(s3.cookieValue),
    });
    const ws4 = await openWs(fixture.wsUrl, {
      Origin: fixture.origin,
      Cookie: cookieOf(s4.cookieValue),
    });

    const revokeOthers = await fetch(
      `${fixture.origin}/auth/oauth/sessions/revoke-all`,
      {
        method: 'POST',
        headers: {
          Cookie: cookieOf(s3.cookieValue),
          Origin: fixture.origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ includeCurrent: false }),
      },
    );
    expect(revokeOthers.status).toBe(200);
    expect(await revokeOthers.json()).toEqual({ revoked: 1 });
    expect(await withTimeout(ws4.closed)).toEqual({
      code: 4401,
      reason: 'Session revoked',
    });
    await expectWsStillOpen(ws3);

    const revokeAll = await fetch(
      `${fixture.origin}/auth/oauth/sessions/revoke-all`,
      {
        method: 'POST',
        headers: {
          Cookie: cookieOf(s3.cookieValue),
          Origin: fixture.origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ includeCurrent: true }),
      },
    );
    expect(revokeAll.status).toBe(200);
    expect(await revokeAll.json()).toEqual({ revoked: 1 });
    expect(await withTimeout(ws3.closed)).toEqual({
      code: 4401,
      reason: 'Session revoked',
    });
    await expectWsStillOpen(bearerWs);
    bearerWs.ws.close();
  });

  it('unregisters the connection hook when a WebSocket closes naturally', async () => {
    const fixture = await mountFixture();
    const s1 = fixture.createSession();
    const original = fixture.runtime.authenticator.registerSessionConnection;
    if (!original) throw new Error('Missing registerSessionConnection');
    let resolveUnregistered!: () => void;
    const unregistered = new Promise<void>((resolve) => {
      resolveUnregistered = resolve;
    });
    fixture.runtime.authenticator.registerSessionConnection = (
      sessionId,
      onRevoke,
    ) => {
      const unregister = original(sessionId, onRevoke);
      return () => {
        unregister?.();
        resolveUnregistered();
      };
    };

    const ws = await openWs(fixture.wsUrl, {
      Origin: fixture.origin,
      Cookie: cookieOf(s1.cookieValue),
    });
    ws.ws.close();
    await withTimeout(ws.closed);
    await withTimeout(unregistered);

    expect(fixture.runtime.sessionStore.revokeById(s1.session.id)).toBe(true);
  });

  it('force-tears-down a revoked WS whose peer never answers the Close frame', async () => {
    const fixture = await mountFixture();
    const s1 = fixture.createSession();
    const s2 = fixture.createSession();
    const raw = await openRawWsIgnoringClose(fixture.wsUrl, {
      Origin: fixture.origin,
      Cookie: cookieOf(s1.cookieValue),
    });
    cleanups.push(async () => {
      raw.socket.destroy();
    });

    const del = await fetch(
      `${fixture.origin}/auth/oauth/sessions/${s1.session.id}`,
      {
        method: 'DELETE',
        headers: {
          Cookie: cookieOf(s2.cookieValue),
          Origin: fixture.origin,
        },
      },
    );
    expect(del.status).toBe(204);

    // The peer never replies to the 4401 Close frame, so the server must
    // force-tear-down the socket promptly instead of waiting out ws's 30s
    // close timeout (during which a revoked session could keep driving ACP).
    await withTimeout(raw.closed, 1_500);
    expect(raw.socket.destroyed).toBe(true);
  });
});
