/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'node:http';
import * as os from 'node:os';
import { RemoteAccessService } from './remote-access.js';
import { CredentialStore } from './local-control/credentials.js';
import {
  allowOriginCors,
  bearerAuth,
  hostAllowlist,
  MutableOriginAllowlist,
  parseAllowOriginPatterns,
} from './auth.js';
import { registerRemoteAccessRoutes } from './routes/remote-access.js';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  networkInterfaces: vi.fn(),
}));

let primary: Server;
let service: RemoteAccessService;
let local: string;
const session = { id: 'existing-session', progress: 0 };

beforeEach(async () => {
  vi.mocked(os.networkInterfaces).mockReturnValue({
    test: [
      {
        address: '127.0.0.1',
        family: 'IPv4',
        internal: false,
        netmask: '255.0.0.0',
        mac: '00:00:00:00:00:00',
        cidr: '127.0.0.1/8',
      },
    ],
  });
  const app = express();
  const credentials = new CredentialStore();
  primary = createServer(app);
  await new Promise<void>((resolve) => primary.listen(0, '127.0.0.1', resolve));
  const port = (primary.address() as { port: number }).port;
  local = `http://127.0.0.1:${port}`;
  app.use(hostAllowlist('127.0.0.1', () => port));
  app.use(
    allowOriginCors(new MutableOriginAllowlist(parseAllowOriginPatterns([]))),
  );
  app.use(bearerAuth(credentials));
  app.use(express.json());
  app.get('/session', (_req, res) => res.json(session));
  service = new RemoteAccessService({
    app,
    credentials,
    getPort: () => port,
    attachWebSocket: () => {},
    detachWebSocket: () => {},
  });
  registerRemoteAccessRoutes(app, {
    service,
    primaryHostname: '127.0.0.1',
    trustedLoopbackMode: true,
    mutate: () => (_req, _res, next) => next(),
  });
});

afterEach(async () => {
  await service.dispose();
  primary.closeAllConnections();
  await new Promise<void>((resolve) => primary.close(() => resolve()));
  vi.restoreAllMocks();
});

async function manage(action: string, body: object = {}) {
  return fetch(`${local}/remote-access/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

it('enables the same application through local management and revokes only remote access', async () => {
  expect(service.status().active).toBe(false);
  const enabled = await (await manage('enable', { port: 0 })).json();
  expect(enabled.active).toBe(true);
  expect(enabled.token).toBeUndefined();
  const { token } = await (await manage('reveal')).json();
  const origin = 'http://localhost:5273';
  const remote = (secret: string) =>
    fetch(`${enabled.url}/session`, {
      headers: { Origin: origin, Authorization: `Bearer ${secret}` },
    });
  expect((await remote('wrong')).status).toBe(401);
  const response = await remote(token);
  expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  expect(await response.json()).toEqual(session);
  const denied = await fetch(`${enabled.url}/remote-access/disable`, {
    method: 'POST',
    headers: { Origin: origin, Authorization: `Bearer ${token}` },
  });
  expect(denied.status).toBe(403);
  const reset = await (await manage('reset-token')).json();
  expect(reset.token).not.toBe(token);
  expect((await remote(token)).status).toBe(401);
  expect((await remote(reset.token)).status).toBe(200);
  await manage('disable');
  expect(service.status().active).toBe(false);
  session.progress += 1;
  expect(await (await fetch(`${local}/session`)).json()).toEqual(session);
  await expect(remote(reset.token)).rejects.toThrow();
});

it('refuses collisions without changing the local listener or selecting another port', async () => {
  const response = await manage('enable');
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('EADDRINUSE');
  expect(service.status().active).toBe(false);
  expect((await fetch(`${local}/session`)).status).toBe(200);
});

it('handles preflight and exact custom origins without allowing unrelated pages', async () => {
  const { url } = await (await manage('enable', { port: 0 })).json();
  const { token } = await (await manage('reveal')).json();
  const probe = (origin: string) =>
    fetch(`${url}/session`, {
      headers: { Origin: origin, Authorization: `Bearer ${token}` },
    });
  const preflight = await fetch(`${url}/session`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://127.0.0.1:54321',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers':
        'authorization, acp-connection-id, acp-session-id',
    },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toContain(
    'PUT',
  );
  expect(preflight.headers.get('access-control-allow-headers')).toContain(
    'Acp-Connection-Id',
  );
  expect(preflight.headers.get('access-control-allow-headers')).toContain(
    'Acp-Session-Id',
  );
  const preAllow = await probe('https://shell.example');
  expect(preAllow.status).toBe(403);
  expect(preAllow.headers.get('access-control-allow-origin')).toBe(
    'https://shell.example',
  );
  expect(await preAllow.json()).toEqual({
    error: 'Request denied by CORS policy',
    code: 'cors_origin_denied',
  });
  await manage('origins', { origins: ['https://shell.example'] });
  const listed = await probe('https://shell.example');
  expect(listed.status).toBe(200);
  expect(listed.headers.get('access-control-allow-origin')).toBe(
    'https://shell.example',
  );
  const unrelated = await probe('https://unrelated.example');
  expect(unrelated.status).toBe(403);
  expect(unrelated.headers.get('access-control-allow-origin')).toBe(
    'https://unrelated.example',
  );
  expect(unrelated.headers.get('vary')).toBe('Origin');
  expect(await unrelated.json()).toEqual({
    error: 'Request denied by CORS policy',
    code: 'cors_origin_denied',
  });
  const nullOrigin = await probe('null');
  expect(nullOrigin.status).toBe(403);
  expect(nullOrigin.headers.get('access-control-allow-origin')).toBeNull();
  const selfOrigin = await fetch(`${url}/session`, {
    headers: { Origin: url, Authorization: `Bearer ${token}` },
  });
  expect(selfOrigin.status).toBe(200);
  expect(selfOrigin.headers.get('access-control-allow-origin')).toBe(url);
  expect((await manage('origins', { origins: ['*'] })).status).toBe(409);
});

it('does not echo internal error detail to the client on an unexpected failure (R1-6)', async () => {
  const secretPath = '/etc/qwen/tls/server-key.pem';
  vi.spyOn(service, 'enable').mockRejectedValueOnce(
    new Error(`ENOENT: no such file or directory, open '${secretPath}'`),
  );
  const response = await manage('enable', { port: 0 });
  expect(response.status).toBe(500);
  const body = await response.json();
  expect(body.code).toBe('remote_access_failed');
  expect(body.error).toBe('Remote access operation failed.');
  expect(JSON.stringify(body)).not.toContain(secretPath);
});

it('records rejected remote-listener origins for local management and clears them once allowed or disabled', async () => {
  const enabled = await (await manage('enable', { port: 0 })).json();
  const { token } = await (await manage('reveal')).json();
  const remote = (origin: string) =>
    fetch(`${enabled.url}/session`, {
      headers: { Origin: origin, Authorization: `Bearer ${token}` },
    });
  const origin = 'https://shell.example';
  const other = 'https://other.example';
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await remote(origin);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'Request denied by CORS policy',
      code: 'cors_origin_denied',
    });
  }
  expect((await remote(other)).status).toBe(403);
  for (const invalid of [
    'null',
    'https://shell.example/',
    'https://shell.example/path',
    'ftp://shell.example',
    `https://${'a'.repeat(600)}.example`,
  ]) {
    expect((await remote(invalid)).status).toBe(403);
  }
  expect(
    (
      await fetch(`${local}/session`, {
        headers: { Origin: 'https://primary-rejected.example' },
      })
    ).status,
  ).toBe(403);

  const localStatus = await (await fetch(`${local}/remote-access`)).json();
  expect(localStatus.rejectedOrigins).toHaveLength(2);
  expect(localStatus.rejectedOrigins).toEqual(
    expect.arrayContaining([
      { origin, count: 2, lastSeenAt: expect.any(Number) },
      { origin: other, count: 1, lastSeenAt: expect.any(Number) },
    ]),
  );

  const remoteStatus = await fetch(`${enabled.url}/remote-access`, {
    headers: {
      Origin: 'http://localhost:5273',
      Authorization: `Bearer ${token}`,
    },
  });
  expect(remoteStatus.status).toBe(200);
  const remoteBody = await remoteStatus.json();
  expect(remoteBody).toEqual({
    active: true,
    canManage: false,
    externallyConfigured: false,
  });
  expect('rejectedOrigins' in remoteBody).toBe(false);

  const updated = await (await manage('origins', { origins: [origin] })).json();
  expect(updated.rejectedOrigins).toEqual([
    { origin: other, count: 1, lastSeenAt: expect.any(Number) },
  ]);
  expect(service.status().rejectedOrigins).toEqual([
    { origin: other, count: 1, lastSeenAt: expect.any(Number) },
  ]);
  expect((await remote(origin)).status).toBe(200);
  const afterUpdate = 'https://after-update.example';
  expect((await remote(afterUpdate)).status).toBe(403);
  expect(service.status().rejectedOrigins).toHaveLength(2);
  expect(service.status().rejectedOrigins).toEqual(
    expect.arrayContaining([
      { origin: other, count: 1, lastSeenAt: expect.any(Number) },
      { origin: afterUpdate, count: 1, lastSeenAt: expect.any(Number) },
    ]),
  );

  await manage('disable');
  expect(service.status().rejectedOrigins).toEqual([]);
  const reenabled = await (await manage('enable', { port: 0 })).json();
  expect(reenabled.rejectedOrigins).toEqual([]);
});

it('keeps at most eight rejected origins and evicts the least recently seen one', async () => {
  const enabled = await (await manage('enable', { port: 0 })).json();
  const { token } = await (await manage('reveal')).json();
  const reject = (origin: string) =>
    fetch(`${enabled.url}/session`, {
      headers: { Origin: origin, Authorization: `Bearer ${token}` },
    });
  const origin = (index: number) => `https://origin-${index}.example`;
  for (let index = 0; index < 8; index++) {
    expect((await reject(origin(index))).status).toBe(403);
  }
  // Re-touch origin 0 so origin 1 becomes the least recently seen.
  expect((await reject(origin(0))).status).toBe(403);
  expect((await reject(origin(8))).status).toBe(403);
  const rejected = service.status().rejectedOrigins;
  expect(rejected).toHaveLength(8);
  expect(rejected.map((entry) => entry.origin)).not.toContain(origin(1));
  expect(rejected.map((entry) => entry.origin)).toEqual(
    expect.arrayContaining([origin(0), origin(8), origin(2), origin(7)]),
  );
  expect(rejected.find((entry) => entry.origin === origin(0))?.count).toBe(2);
});

it('orders rejected origins by lastSeenAt and expires them after 30 minutes', async () => {
  let now = 1_700_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const enabled = await (await manage('enable', { port: 0 })).json();
  const { token } = await (await manage('reveal')).json();
  const reject = async (origin: string) => {
    const response = await fetch(`${enabled.url}/session`, {
      headers: { Origin: origin, Authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(403);
    await response.text();
    now += 1000;
  };
  const first = 'https://first.example';
  const second = 'https://second.example';
  await reject(first);
  await reject(second);
  await reject(first);
  expect(service.status().rejectedOrigins).toEqual([
    { origin: first, count: 2, lastSeenAt: 1_700_000_002_000 },
    { origin: second, count: 1, lastSeenAt: 1_700_000_001_000 },
  ]);
  const ttl = 30 * 60_000;
  now = 1_700_000_001_000 + ttl - 1;
  expect(service.status().rejectedOrigins).toHaveLength(2);
  now = 1_700_000_001_000 + ttl;
  expect(service.status().rejectedOrigins).toEqual([
    { origin: first, count: 2, lastSeenAt: 1_700_000_002_000 },
  ]);
  now = 1_700_000_002_000 + ttl;
  expect(service.status().rejectedOrigins).toEqual([]);
});
