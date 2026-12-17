/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { bearerAuth } from '../auth.js';
import { CredentialStore } from '../local-control/credentials.js';
import { resolveRemoteOAuthConfig } from './config.js';
import {
  createRemoteOAuthRuntime,
  registerRemoteOAuthSessionRoutes,
} from './routes.js';

const activeServers: http.Server[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

interface SseStream {
  closed: Promise<void>;
  isClosed(): boolean;
  close(): void;
}

function withTimeout<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Timed out waiting for event')),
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

function openSse(
  origin: string,
  headers: Record<string, string>,
): Promise<SseStream> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${origin}/events`, { headers }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`SSE status ${res.statusCode}`));
        return;
      }
      let closed = false;
      let resolveClosed!: () => void;
      const closedPromise = new Promise<void>((r) => {
        resolveClosed = r;
      });
      const markClosed = () => {
        if (closed) return;
        closed = true;
        resolveClosed();
      };
      res.once('close', markClosed);
      res.once('end', markClosed);
      res.once('aborted', markClosed);
      res.once('error', markClosed);
      res.once('data', () => {
        resolve({
          closed: closedPromise,
          isClosed: () => closed,
          close: () => req.destroy(),
        });
      });
    });
    req.once('error', reject);
  });
}

async function expectStillOpen(stream: SseStream): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(stream.isClosed()).toBe(false);
}

async function mountFixture() {
  const app = express();
  app.use(express.json());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  activeServers.push(server);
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
  const credentials = new CredentialStore('bearer-tok', runtime.authenticator);

  app.use(bearerAuth(credentials));
  registerRemoteOAuthSessionRoutes(app, runtime, {
    strictMutationGate: (_req, _res, next) => next(),
  });
  app.get('/events', (_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('data: ready\n\n');
  });
  app.get('/protected', (_req, res) => {
    res.json({ ok: true });
  });

  const createSession = () =>
    runtime.sessionStore.createSession({
      providerId: 'github',
      providerType: 'github',
      subject: '42',
      displayName: '@alice',
    });

  return { origin, credentials, runtime, createSession };
}

function cookieOf(cookieValue: string): string {
  return `qwen_session=${cookieValue}`;
}

describe('OAuth session revocation disconnects HTTP/SSE connections', () => {
  it('DELETE /auth/oauth/sessions/:id closes only the target OAuth session streams', async () => {
    const fixture = await mountFixture();
    const s1 = fixture.createSession();
    const s2 = fixture.createSession();
    const s1Sse = await openSse(fixture.origin, {
      Cookie: cookieOf(s1.cookieValue),
    });
    const s2Sse = await openSse(fixture.origin, {
      Cookie: cookieOf(s2.cookieValue),
    });
    const bearerSse = await openSse(fixture.origin, {
      Authorization: 'Bearer bearer-tok',
    });

    const res = await fetch(
      `${fixture.origin}/auth/oauth/sessions/${s1.session.id}`,
      {
        method: 'DELETE',
        headers: {
          Cookie: cookieOf(s2.cookieValue),
          Origin: fixture.origin,
        },
      },
    );
    expect(res.status).toBe(204);

    await withTimeout(s1Sse.closed);
    await expectStillOpen(s2Sse);
    await expectStillOpen(bearerSse);

    expect(
      (
        await fetch(`${fixture.origin}/protected`, {
          headers: { Cookie: cookieOf(s1.cookieValue) },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${fixture.origin}/protected`, {
          headers: { Cookie: cookieOf(s2.cookieValue) },
        })
      ).status,
    ).toBe(200);

    s2Sse.close();
    bearerSse.close();
  });

  it('POST /auth/oauth/logout responds and disconnects the current session streams', async () => {
    const fixture = await mountFixture();
    const s1 = fixture.createSession();
    const sse = await openSse(fixture.origin, {
      Cookie: cookieOf(s1.cookieValue),
    });

    const res = await fetch(`${fixture.origin}/auth/oauth/logout`, {
      method: 'POST',
      headers: {
        Cookie: cookieOf(s1.cookieValue),
        Origin: fixture.origin,
      },
    });
    expect(res.status).toBe(204);
    await withTimeout(sse.closed);

    expect(
      (
        await fetch(`${fixture.origin}/protected`, {
          headers: { Cookie: cookieOf(s1.cookieValue) },
        })
      ).status,
    ).toBe(401);
  });

  it('POST /auth/oauth/sessions/revoke-all disconnects exactly the selected sessions', async () => {
    const fixture = await mountFixture();
    const s1 = fixture.createSession();
    const s2 = fixture.createSession();
    const s3 = fixture.createSession();
    const s1Sse = await openSse(fixture.origin, {
      Cookie: cookieOf(s1.cookieValue),
    });
    const s2Sse = await openSse(fixture.origin, {
      Cookie: cookieOf(s2.cookieValue),
    });
    const s3Sse = await openSse(fixture.origin, {
      Cookie: cookieOf(s3.cookieValue),
    });
    const bearerSse = await openSse(fixture.origin, {
      Authorization: 'Bearer bearer-tok',
    });

    const revokeOthers = await fetch(
      `${fixture.origin}/auth/oauth/sessions/revoke-all`,
      {
        method: 'POST',
        headers: {
          Cookie: cookieOf(s1.cookieValue),
          Origin: fixture.origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ includeCurrent: false }),
      },
    );
    expect(revokeOthers.status).toBe(200);
    expect(await revokeOthers.json()).toEqual({ revoked: 2 });
    await withTimeout(s2Sse.closed);
    await withTimeout(s3Sse.closed);
    await expectStillOpen(s1Sse);
    await expectStillOpen(bearerSse);

    const revokeAll = await fetch(
      `${fixture.origin}/auth/oauth/sessions/revoke-all`,
      {
        method: 'POST',
        headers: {
          Cookie: cookieOf(s1.cookieValue),
          Origin: fixture.origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ includeCurrent: true }),
      },
    );
    expect(revokeAll.status).toBe(200);
    expect(await revokeAll.json()).toEqual({ revoked: 1 });
    await withTimeout(s1Sse.closed);
    await expectStillOpen(bearerSse);
    bearerSse.close();
  });

  it('unregisters the connection hook when an SSE stream closes naturally', async () => {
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

    const sse = await openSse(fixture.origin, {
      Cookie: cookieOf(s1.cookieValue),
    });
    sse.close();
    await withTimeout(sse.closed);
    await withTimeout(unregistered);
    expect(sse.isClosed()).toBe(true);
  });
});
