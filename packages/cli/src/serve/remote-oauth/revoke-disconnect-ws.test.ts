/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { mountAcpHttp } from '../acp-http/index.js';
import { bearerAuth } from '../auth.js';
import { CredentialStore } from '../local-control/credentials.js';
import { resolveRemoteOAuthConfig } from './config.js';
import {
  createRemoteOAuthRuntime,
  registerRemoteOAuthSessionRoutes,
} from './routes.js';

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

function withTimeout<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Timed out waiting for WS close')),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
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

async function mountFixture() {
  const app = express();
  app.use(express.json());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;

  const config = resolveRemoteOAuthConfig({
    enabled: true,
    publicOrigin: origin,
    allowBearer: true,
    persistSessions: false,
    providers: [
      {
        id: 'github',
        type: 'github',
        clientId: 'cid',
        clientSecret: 'csec',
        allowedSubjects: ['42'],
      },
    ],
  })!;
  const runtime = createRemoteOAuthRuntime({ config });
  const credentials = new CredentialStore(
    'static-bearer',
    runtime.authenticator,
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

  const createSession = () =>
    runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: '@alice',
    });

  return {
    origin,
    wsUrl: `ws://127.0.0.1:${port}/acp`,
    runtime,
    createSession,
  };
}

function cookieOf(cookieValue: string): string {
  return `qwen_session=${cookieValue}`;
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
});
