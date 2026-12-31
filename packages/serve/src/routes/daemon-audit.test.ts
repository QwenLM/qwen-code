/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { createServer } from 'node:http';
import request from 'supertest';
import { expect, it } from 'vitest';
import { bearerAuth } from '../auth.js';
import { tagListener } from '../local-control/listener-identity.js';
import { createAccessAuditSink } from '../server/access-audit.js';
import { registerDaemonAuditRoute } from './daemon-audit.js';

function fixture(token?: string, disabled = false, remote = false) {
  const app = express();
  const sink = createAccessAuditSink(disabled ? '' : 'private/daemon.log', {
    maxPendingBytes: 0,
  });
  if (remote)
    app.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '10.0.0.4' });
      next();
    });
  app.use(bearerAuth(token));
  registerDaemonAuditRoute(app, sink, !token);
  return { app, sink };
}

it('returns only the newest 500 events from this run and exposes file drops', async () => {
  const { app, sink } = fixture('valid');
  for (let n = 0; n <= 500; n++)
    sink.write({
      kind: 'http_request',
      requestId: 'private',
      traceId: 'private',
      timestamp: new Date().toISOString(),
      method: 'GET',
      route: '/session',
      transport: 'http',
      sourceIp: n === 500 ? '10.0.0.4' : '::1',
      durationMs: n,
      outcome: 'allowed',
    });
  await request(app).get('/daemon/audit').expect(401);
  const res = await request(app)
    .get('/daemon/audit')
    .auth('valid', { type: 'bearer' })
    .expect(200)
    .expect('Cache-Control', 'no-store');
  expect(res.body.droppedRecords).toBe(501);
  expect(res.body.records).toHaveLength(500);
  expect(res.body.records[0]).toMatchObject({ durationMs: 500, remote: true });
  expect(res.body.records[499]).toMatchObject({ durationMs: 1, remote: false });
  expect(res.text).not.toContain('private');
  const fresh = await request(fixture().app).get('/daemon/audit').expect(200);
  expect(fresh.body.records).toEqual([]);
});

it('keeps alerts local and separates them from access history', async () => {
  const { app, sink } = fixture();
  const timestamp = new Date().toISOString();
  const record = {
    kind: 'websocket',
    transport: 'websocket',
    method: 'GET',
    route: '/acp',
    requestId: 'private',
    durationMs: 0,
    auth: 'bearer',
    sourceIp: '10.0.0.7',
    timestamp,
    outcome: 'opened',
  } as const;
  sink.write(record);
  const alerts = [{ timestamp, kind: 'new_remote', sourceIp: record.sourceIp }];
  await request(app).get('/daemon/audit?alerts=1').expect(200, { alerts });
  await request(app)
    .get('/daemon/audit?alerts=1')
    .set('X-Real-IP', '10.0.0.7')
    .expect(403);
  expect((await request(app).get('/daemon/audit')).body.active).toEqual([
    {
      startedAt: timestamp,
      sourceIp: record.sourceIp,
      remote: true,
      transport: 'websocket',
    },
  ]);
  sink.write({ ...record, outcome: 'closed' });
  expect((await request(app).get('/daemon/audit')).body.active).toEqual([]);
});

it('refuses nonlocal peers even with a valid bearer and local Host', async () => {
  await request(fixture('valid', false, true).app)
    .get('/daemon/audit')
    .auth('valid', { type: 'bearer' })
    .expect(403);
});

it.each(['local-control', 'remote-access'] as const)(
  'refuses the %s listener',
  async (kind) => {
    const app = express();
    app.use(
      bearerAuth({
        isOpen: () => false,
        verify: (value) => value === 'paired',
      }),
    );
    registerDaemonAuditRoute(app, fixture().sink, false);
    const server = createServer(app);
    tagListener(server, { kind });
    await request(server)
      .get('/daemon/audit')
      .auth('paired', { type: 'bearer' })
      .expect(403);
  },
);

it.each([
  ['Host', 'example.org'],
  ['Host', 'host.docker.internal:4170'],
  ['Origin', 'https://example.org'],
  ['Sec-Fetch-Site', 'cross-site'],
  ['Sec-Fetch-Site', 'same-site'],
  ['X-Forwarded-For', '127.0.0.1'],
  ['Forwarded', 'for=127.0.0.1'],
])('rejects %s: %s', async (header, value) => {
  await request(fixture().app)
    .get('/daemon/audit')
    .set(header, value)
    .expect(403);
});

it.each(['https://localhost:4170', 'http://localhost:4171'])(
  'rejects mismatched loopback Origin %s',
  async (origin) => {
    await request(fixture().app)
      .get('/daemon/audit')
      .set('Host', 'localhost:4170')
      .set('Origin', origin)
      .expect(403);
  },
);

it.each(['localhost:4170', '127.0.0.2:4170', '[::1]:4170'])(
  'accepts loopback Host %s with matching Origin and Sec-Fetch-Site',
  async (host) => {
    await request(fixture().app)
      .get('/daemon/audit')
      .set('Host', host)
      .set('Origin', `http://${host}`)
      .set('Sec-Fetch-Site', 'same-origin')
      .expect(200);
  },
);

it.each(['same-origin', 'none'] as const)(
  'accepts Sec-Fetch-Site %s',
  async (site) => {
    await request(fixture().app)
      .get('/daemon/audit')
      .set('Sec-Fetch-Site', site)
      .expect(200);
  },
);

it('distinguishes disabled audit from empty history', async () => {
  await request(fixture(undefined, true).app).get('/daemon/audit').expect(503);
});
