/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import express from 'express';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect } from 'node:net';
import * as os from 'node:os';
import { join } from 'node:path';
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

async function startHarness(tlsPaths?: { cert: string; key: string }) {
  const app = express();
  const credentials = new CredentialStore();
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const localUrl = `http://127.0.0.1:${port}`;
  app.use(hostAllowlist('127.0.0.1', () => port));
  app.use(
    allowOriginCors(new MutableOriginAllowlist(parseAllowOriginPatterns([]))),
  );
  app.use(bearerAuth(credentials));
  app.use(express.json());
  app.get('/session', (_req, res) => res.json(session));
  const remote = new RemoteAccessService({
    app,
    credentials,
    getPort: () => port,
    attachWebSocket: () => {},
    detachWebSocket: () => {},
    ...(tlsPaths ? { tlsPaths } : {}),
  });
  registerRemoteAccessRoutes(app, {
    service: remote,
    primaryHostname: '127.0.0.1',
    trustedLoopbackMode: true,
    mutate: () => (_req, _res, next) => next(),
  });
  return { server, service: remote, local: localUrl };
}

async function closeHarness(harness: {
  server: Server;
  service: RemoteAccessService;
}) {
  await harness.service.dispose();
  harness.server.closeAllConnections();
  await new Promise<void>((resolve) => harness.server.close(() => resolve()));
}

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
  ({ server: primary, service, local } = await startHarness());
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

function httpsJson(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      { headers, rejectUnauthorized: false },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          raw += chunk;
        });
        res.on('end', () => {
          try {
            resolve({
              status: res.statusCode ?? 0,
              body: JSON.parse(raw) as Record<string, unknown>,
            });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end();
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

it('exposes parsed certificate metadata for TLS listeners and keeps the trimmed non-manager response', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'qwen-remote-tls-'));
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  writeFileSync(cert, TEST_TLS_CERT);
  writeFileSync(key, TEST_TLS_KEY);
  const harness = await startHarness({ cert, key });
  try {
    const enabled = await (
      await fetch(`${harness.local}/remote-access/enable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: '127.0.0.1', port: 0 }),
      })
    ).json();
    expect(enabled.active).toBe(true);
    expect(enabled.encrypted).toBe(true);
    expect(enabled.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
    const parsed = new X509Certificate(TEST_TLS_CERT);
    expect(enabled.certificate).toEqual({
      subject: 'CN=localhost',
      issuer: 'CN=localhost',
      fingerprintSha256: parsed.fingerprint256,
      validTo: parsed.validTo,
    });
    expect(harness.service.status().certificate).toEqual(enabled.certificate);

    const { token } = await (
      await fetch(`${harness.local}/remote-access/reveal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json();
    const remote = await httpsJson(`${enabled.url}/remote-access`, {
      Origin: 'http://localhost:5273',
      Authorization: `Bearer ${token}`,
    });
    expect(remote.status).toBe(200);
    expect(remote.body).toEqual({
      active: true,
      canManage: false,
      externallyConfigured: false,
    });
    expect('certificate' in remote.body).toBe(false);
    expect('rejectedOrigins' in remote.body).toBe(false);
  } finally {
    await closeHarness(harness);
    rmSync(dir, { recursive: true, force: true });
  }
});

it('compacts multi-field certificate distinguished names with ", "', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'qwen-remote-tls-dn-'));
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  writeFileSync(cert, TEST_TLS_MULTI_DN_CERT);
  writeFileSync(key, TEST_TLS_MULTI_DN_KEY);
  const harness = await startHarness({ cert, key });
  try {
    const enabled = await (
      await fetch(`${harness.local}/remote-access/enable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: '127.0.0.1', port: 0 }),
      })
    ).json();
    const parsed = new X509Certificate(TEST_TLS_MULTI_DN_CERT);
    expect(parsed.subject).toContain('\n');
    expect(enabled.certificate).toEqual({
      subject: 'CN=remote.example, O=Qwen Test, OU=Serve',
      issuer: 'CN=remote.example, O=Qwen Test, OU=Serve',
      fingerprintSha256: parsed.fingerprint256,
      validTo: parsed.validTo,
    });
  } finally {
    await closeHarness(harness);
    rmSync(dir, { recursive: true, force: true });
  }
});

it('omits certificate metadata when TLS is not configured', async () => {
  const enabled = await (await manage('enable', { port: 0 })).json();
  expect(enabled.active).toBe(true);
  expect(enabled.encrypted).toBe(false);
  expect('certificate' in enabled).toBe(false);
  expect('certificate' in service.status()).toBe(false);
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

// Long-lived self-signed cert (CN=localhost, SAN IP:127.0.0.1) used only
// to exercise the HTTPS listener path. Not a real secret.
const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDJzCCAg+gAwIBAgIUfuVC8Ulq3HIg+1tf36JrjAa6dr4wDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MDYzMDAyMjIxOVoYDzIxMjYw
NjA2MDIyMjE5WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQCnEk5caJsr2ShJwi4bkAMr1/IzzueiUFbnnqs3XpaB
ANxpIZxi8WN1gf8MoAOioZteH51Q2nz8Zb2MVHoDMH3zx4V36VcXUaeR+/wZbFRN
94NlzYCXPnzPH+Mw/vle1PTM/boPON8F4ATGJZkzmGT8+M5CqDCW4isHlpGvbn0T
SdmqnmzihNBdaREVVkGJYa7JSFcgRth52+wTAOIM8e8HC1VTMw1OhXDAus6ro7z+
u5XKGpG+JfsCpimNPYzNOPSkIr/QmxuaMq7kmYwT9J1Gyw9cQQj8vcipyLq6q3Hz
iMhxUXbWp7moi4e6CzxLKyPrWwhuh+3SXqIYshAYRsKNAgMBAAGjbzBtMB0GA1Ud
DgQWBBSM8bvfq77vXg5fsuhYGXsLuKjqxzAfBgNVHSMEGDAWgBSM8bvfq77vXg5f
suhYGXsLuKjqxzAPBgNVHRMBAf8EBTADAQH/MBoGA1UdEQQTMBGHBH8AAAGCCWxv
Y2FsaG9zdDANBgkqhkiG9w0BAQsFAAOCAQEAGUBgaBYEO119e28j61PTijfhw7mV
Q8AxlUjlv+HHx+IAPR+E8w7jiS97oxvFSIkmbV+FAQOWwTE+oNvrL5qSFlG7cI60
wj+Jxwxr+/SShV5Jm7JlynAGxOvOZ1mfxzyGrlm5cg4hoRvcoWAtB/qtiIyFIz/s
fDAdZiFXRoTaZnpyPWA6iydf3mc0ZOastHib+mlFb+aedKz9by/f2Z1CY6RfckEj
20c9Mar85RYkVtVTIWNSwItASmQVBaoXsXK33y4C0P1NmPoYBzyPSXsOlmIZXui5
WYj2mrPe2DL5gCeNUxMhmzgv0bgoYiksHmdyNjRmO5AQlcdjX/7CHg0zEQ==
-----END CERTIFICATE-----
`;

const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCnEk5caJsr2ShJ
wi4bkAMr1/IzzueiUFbnnqs3XpaBANxpIZxi8WN1gf8MoAOioZteH51Q2nz8Zb2M
VHoDMH3zx4V36VcXUaeR+/wZbFRN94NlzYCXPnzPH+Mw/vle1PTM/boPON8F4ATG
JZkzmGT8+M5CqDCW4isHlpGvbn0TSdmqnmzihNBdaREVVkGJYa7JSFcgRth52+wT
AOIM8e8HC1VTMw1OhXDAus6ro7z+u5XKGpG+JfsCpimNPYzNOPSkIr/QmxuaMq7k
mYwT9J1Gyw9cQQj8vcipyLq6q3HziMhxUXbWp7moi4e6CzxLKyPrWwhuh+3SXqIY
shAYRsKNAgMBAAECggEAQW/tG0qphEog+orAznDgnRqOtfYTScLX1w6RlzVIE60H
p3HPs/1B7HOHNyWxZtCPbxVI47NAAwfCbyVjSL6EhqgeQbI2N173GDmvKzH/7y3D
3GraM+L4tZOSw80KVTdpzqSObInk6IMuu4FceRX2cBLvjrIbne1l1yoFU8Yd3SCM
t8J46vMys7Rh4yR0iOl1hFeLYj8KolTdp6uNYTxaHMt363G7/TcJYRqjrLkpBpXJ
dJiP58a3WulvVKVHBjZYVmHLlkvla7LQ9tPRsk0gUQfzNpLzl6oBacrNrRv1F7Oe
keYqt+Kpy9HhZIHt57ahwKmjhjrfIUpyQadF/me0rQKBgQDVbLV6VngGjMSCPQOQ
VZcAMFZ+y1fgaHeVZwuFeRlCEHBDDmw5eWdUdUQNIRckpqf0IlU39aP/cLgjNZ0W
nmxfUwhdgEMam2aHZ/8eqrOl0HTa+F5PWz8NPLKsQ970vPb1XCsoEtDVXEsMqK+s
4h+zjRzy6lLy2cWvYZrDr/KwywKBgQDIZmitKO0MIJOWeqwI3MQvbBXCz9aEIG+3
0ISQreD/7Z/IEcwrMpDD+z1sOj9OUO2GFflECdhtqo416cv3uo8LLABxuzsYOgug
ZPgW9oPKVRLfqc43/n0JMtIvS+Na/7C/nCNwcZZZU91V+VG4+1rexINQybnCRbQw
cBZLcX8nBwKBgQDMdZhl2vChVbnsCwee/l/qjmROk/9bvLjTKCSheaH46Eaj9u03
IlcbUjwfV9QUCJReDYYWVf0GebXuBS64vIyVxbX93SJsGvPeRILjniT8dPd9zvKK
k5+TztJctaiiTWVJKUMu4NevjvtW5UNnHDnCiS1yiYltnbMEkTzyu1yEgQKBgAYk
pYbRX1rk0MFnJ0jqQ5VUkeIz7taEDAiterLYsbIGvcQrT3/vf+KSHBLqQjCLaIyY
tdhxGNJbzRo3/YmtjV8BTU4vOCOI+/xBvB0wF2AndXmnweuTgI+8oBbVE7YhanCl
P6zdvocke/97shailemISqI6XNhovJpThUtwwj4XAoGATwSvzX0VLRpoWwDl30oi
hxyfpb0iCzGik49j/oL+ZB5C8F8AdBpza8eTXJAeAVP7L5nvWffMgvcXs5sGMF7e
ARaOwZHpfsTw4Aq74yAWUKXumVGFXQpZMRj/QWgQEItTYF7rJVARIssv5miDbHvW
1Qm2tDpPnmCd1BedIYWCnHA=
-----END PRIVATE KEY-----
`;

// Multi-RDN subject/issuer to pin the ", " compaction of parsed DNs.
const TEST_TLS_MULTI_DN_CERT = `-----BEGIN CERTIFICATE-----
MIIDdjCCAl6gAwIBAgIUN0RfDKZxpyjy0qKqsNrehO98hoAwDQYJKoZIhvcNAQEL
BQAwPTEXMBUGA1UEAwwOcmVtb3RlLmV4YW1wbGUxEjAQBgNVBAoMCVF3ZW4gVGVz
dDEOMAwGA1UECwwFU2VydmUwHhcNMjYxMjE4MjM1NjAwWhcNMzYxMjE1MjM1NjAw
WjA9MRcwFQYDVQQDDA5yZW1vdGUuZXhhbXBsZTESMBAGA1UECgwJUXdlbiBUZXN0
MQ4wDAYDVQQLDAVTZXJ2ZTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEB
AOCidDfPpOFVxAY7xahlCCU7Ghh17qb+DUIe0n3MkRjzKMeCokHdKLbKlm8tWAIE
15btYOBpUzqx6U+GT/SrFAJP/xT8V7i2DBwit7GezE835ujuxImZbddEirRQ/DgD
8GWqPbXoLkV0FM5MmW1Zn5DkV8zAbAZC9SVKZd88ld2+zAzHGW3i9cK7GxYRXvL/
kkbO9tumFU4RZX8fEPUuer9u4G1f9uRVC8/pwdVHIkmaw0fM5LowiFPZszSx7wZt
daqz2LZtKFy48bK2QWjN8Wy1NFqjfNKZWup12bKSozOKNGRYmPAaYOfLNf8D6kYe
CQde4ZMuOSifAR2FxI/nrAkCAwEAAaNuMGwwHQYDVR0OBBYEFNjAylAcqidbs4Nw
xtglzMOUfnbVMB8GA1UdIwQYMBaAFNjAylAcqidbs4NwxtglzMOUfnbVMA8GA1Ud
EwEB/wQFMAMBAf8wGQYDVR0RBBIwEIIOcmVtb3RlLmV4YW1wbGUwDQYJKoZIhvcN
AQELBQADggEBADI98UPzlMrBi0Ysz8Hp3m58UoJq7FyEfiSP8y5UUOnFasOEH3Gg
eE8B8Ea1WpnKhxuZMvaxSU2h/QAkw6BpBVapnuF8qFVsxre8Wc6FI9S7YtYulZv9
bJprhz5P96NyLWGIKLExSdGw4Q36TkeaZk2gxUNjuG2dx+xFEjetnZFBbzwoT0i5
k40K04NZjXjD3aSZc0CFEBsRBo4JZtnnuGlTZ0/Au/liTahnR8Ypre/PkceH6qGS
2GNFiqLFbv/TQe3XVYSmoeTrFj+Mgrkty6Fb5LVGnKKHZK7IsvcO1ke/R9uB0LVi
A/kf3e/OJTnsQ7se7JNLdo18kHtRce8/ECU=
-----END CERTIFICATE-----
`;

const TEST_TLS_MULTI_DN_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDgonQ3z6ThVcQG
O8WoZQglOxoYde6m/g1CHtJ9zJEY8yjHgqJB3Si2ypZvLVgCBNeW7WDgaVM6selP
hk/0qxQCT/8U/Fe4tgwcIrexnsxPN+bo7sSJmW3XRIq0UPw4A/Blqj216C5FdBTO
TJltWZ+Q5FfMwGwGQvUlSmXfPJXdvswMxxlt4vXCuxsWEV7y/5JGzvbbphVOEWV/
HxD1Lnq/buBtX/bkVQvP6cHVRyJJmsNHzOS6MIhT2bM0se8GbXWqs9i2bShcuPGy
tkFozfFstTRao3zSmVrqddmykqMzijRkWJjwGmDnyzX/A+pGHgkHXuGTLjkonwEd
hcSP56wJAgMBAAECggEAKbM+q9WqIAKR3y5dZQNMXcz47S2HXgyvXWTnYl8FWIJb
QZ4ojN2HX1eAUaczPTy04Nm0MDSdNLouO4sNcLgJgNxk1/p4NlvlJ5vySdDW0KXq
AbfBWGHZGCsrLIoUKDni+Jx/1DMD0/TWn+1sVfZbPsSE4AeghhEL/R4whx5yG7Wk
lZ69kNkJa3RWFEzcFPEtFLkUb8X4OOUpN1nWaophj8XA7Hn0xgL4blEN6yi/NcTq
Y3M8roTPKHN6TBB9u//4V+W53YfdYk92DH/FiGqCUxvGrkufZ853GrkRp5pJyETR
8Z8h+z02y6YvlgeeK6RwRmOhBZjnqc+dWv51+p044QKBgQDyP53cE5ysqT4L/sXD
UM8ixwv6ZI6KxAIeB0RGkesFI9bBEOty90z6BUk4XN5CUhrLU6it17ZGcsoR2qLY
TWvn8WlogpMqyYOnqRaUP12FW4S8ba72kkjHm5nCcU4PI7EWmswcqV38EVpg31Nq
oWotgevo+ADffMkXkhyuCyzf5QKBgQDtYt6u3PnwSnrhX7P4LnjyV4aHSLTPn7Q/
gOFx4EefpZ/vgZjkYl5VWiVkjsjcoZpPZccJWrlDvxXil6dwWjIna06GheFAfFan
l57gSmPzFQ8ZkhaegQBX3Bd20JEZ1jjFGyDB6xfCNHqcudyZVJpbJWoPxNejxFgO
GmrgiySxVQKBgHm1yrtKwzngokLmkzfpftiLRxJbuV4w0puBrSUDpR/k/L3toU4W
v/8R7tK5nhWWKM4lTydgrLzCaZIE1jJ025UiLoKKsCQcMOBozOZY28Tn0U3WkcRi
hNx86gjOYpiqpwujZI+17Hl7wnvPWJrHVJBeqUdYax/eEy6bg3tSNA6dAoGAFLCZ
WARKhHb5XstIlEj4oaafQwtDNxVkUGSbQaGanH+DAQz6lm08a5P/zlPjjddH68Oj
JV2S6CSvc6BkJ5a06Fqh7XedulEb/F9qqYHSVE1xk3j4H7h+nym/octr2iShrgw/
PqeO2o5YYXCRmYuWKHuKUvWFFfD2+8OxrQBzokECgYEA5FvDji3u/BwKKvO5ksbf
wOOLuE++5raPkFBsuc9L8pdsq8BogfU7uYxPz9CWToQGBtaW1kM+d8xHq5hae05v
JxxvksC/DSfbLWr+LgwhS4TxD/v85796lefImyWTZaOtz1/WVj4fgBDRnxFHjv4G
tWxDq8t5C59zlSiblZBfSF0=
-----END PRIVATE KEY-----
`;

it('enables TCP keepalive on accepted remote-access sockets', async () => {
  // The remote-access listener serves the same app behind NATs; it must
  // register the same keepalive policy as the primary listener (R1-3).
  const net = await import('node:net');
  const spy = vi.spyOn(net.Socket.prototype, 'setKeepAlive');
  try {
    const enabled = await (await manage('enable', { port: 0 })).json();
    expect(enabled.active).toBe(true);
    const url = new URL(enabled.url);
    await new Promise<void>((resolve, reject) => {
      const sock = netConnect(Number(url.port), url.hostname, () => {
        sock.destroy();
        resolve();
      });
      sock.on('error', reject);
    });
    // The server-side 'connection' handler runs after the client's
    // connect callback; let the accept settle before asserting.
    await new Promise((r) => setTimeout(r, 100));
    expect(spy).toHaveBeenCalledWith(true, 30_000);
    await manage('disable');
  } finally {
    spy.mockRestore();
  }
});

it('dismisses a single rejected origin without modifying allowed origins', async () => {
  const enabled = await (await manage('enable', { port: 0 })).json();
  const { token } = await (await manage('reveal')).json();
  expect(
    (
      await fetch(`${enabled.url}/session`, {
        headers: {
          Origin: 'https://keep.example',
          Authorization: `Bearer ${token}`,
        },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await fetch(`${enabled.url}/session`, {
        headers: {
          Origin: 'https://dismiss.example',
          Authorization: `Bearer ${token}`,
        },
      })
    ).status,
  ).toBe(403);

  const dismissed = await (
    await manage('dismiss-rejected-origin', {
      origin: 'https://dismiss.example',
    })
  ).json();
  expect(
    dismissed.rejectedOrigins.map((entry: { origin: string }) => entry.origin),
  ).toEqual(['https://keep.example']);
  expect(dismissed.origins).toEqual([]);
});
