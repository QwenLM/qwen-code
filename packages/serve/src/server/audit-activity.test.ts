/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { AuditActivity } from './audit-activity.js';
import {
  createAccessAuditSink,
  installAccessAuditMiddleware,
  type AccessAuditRecord,
} from './access-audit.js';

const failure: AccessAuditRecord = {
  kind: 'http_request',
  method: 'GET',
  route: '/session',
  requestId: 'private',
  auth: 'rejected',
  outcome: 'rejected',
  transport: 'http',
  durationMs: 0,
  sourceIp: '10.0.0.1',
  timestamp: new Date(0).toISOString(),
};

it('requires five failures per remote address within one minute, resets on success and cools down', () => {
  const a = new AuditActivity();
  const failures = (second: number, count: number) => {
    for (let i = 0; i < count; i++)
      a.observe({
        ...failure,
        timestamp: new Date(second * 1000).toISOString(),
      });
  };
  failures(0, 4);
  failures(61, 4);
  a.observe({ ...failure, sourceIp: '10.0.1.2' });
  expect(a.alerts).toEqual([]);
  const success = { ...failure, auth: 'bearer', outcome: 'allowed' } as const;
  a.observe(success);
  failures(62, 1);
  expect(a.alerts.map((x) => x.kind)).toEqual(['new_remote']);
  failures(63, 4);
  failures(64, 9);
  a.observe(success);
  expect(a.alerts.map((x) => x.kind)).toEqual(['auth_failures', 'new_remote']);
  failures(663, 5);
  expect(a.alerts).toHaveLength(3);
});

it('breaks the failure streak on authenticated 404 without claiming successful use', () => {
  const activity = new AuditActivity();
  for (let i = 0; i < 4; i++) activity.observe(failure);
  activity.observe({ ...failure, auth: 'bearer', status: 404 });
  activity.observe(failure);
  expect(activity.alerts).toEqual([]);
  activity.observe({ ...failure, auth: 'bearer', outcome: 'allowed' });
  expect(activity.alerts.map((alert) => alert.kind)).toEqual(['new_remote']);
});

it('breaks the failure streak on a rejected WebSocket handshake with valid auth', () => {
  const activity = new AuditActivity();
  for (let i = 0; i < 4; i++) activity.observe(failure);
  activity.observe({
    ...failure,
    kind: 'websocket',
    transport: 'websocket',
    auth: 'bearer',
    outcome: 'rejected',
    status: 503,
  });
  activity.observe(failure);
  expect(activity.alerts).toEqual([]);
  activity.observe({
    ...failure,
    kind: 'websocket',
    transport: 'websocket',
    auth: 'bearer',
    outcome: 'opened',
    status: 101,
  });
  expect(activity.alerts.map((alert) => alert.kind)).toEqual(['new_remote']);
});

it('ignores local and unauthenticated traffic and limits alert history', () => {
  const a = new AuditActivity();
  const success = { ...failure, auth: 'bearer', outcome: 'allowed' } as const;
  for (const sourceIp of [
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
  ])
    a.observe({ ...success, sourceIp });
  a.observe({ ...success, auth: 'none' });
  expect(a.alerts).toEqual([]);
  for (let i = 1; i <= 21; i++)
    a.observe({ ...success, sourceIp: `10.0.${i}.1` });
  expect(a.alerts).toHaveLength(20);
  expect(a.alerts[0].sourceIp).toBe('10.0.21.1');
});

it('aggregates failures by IPv6 /64 and IPv4 /24 prefixes', () => {
  const activity = new AuditActivity();
  for (let i = 1; i <= 5; i++) {
    activity.observe({
      ...failure,
      sourceIp: `2001:db8:1:2::${i}`,
      requestId: `v6-${i}`,
    });
  }
  expect(activity.alerts).toHaveLength(1);
  expect(activity.alerts[0]).toMatchObject({
    kind: 'auth_failures',
    sourceIp: '2001:db8:1:2::5',
  });
  const ipv4 = new AuditActivity();
  for (let i = 1; i <= 5; i++) {
    ipv4.observe({
      ...failure,
      sourceIp: `203.0.113.${i}`,
      requestId: `v4-${i}`,
    });
  }
  expect(ipv4.alerts).toHaveLength(1);
  expect(ipv4.alerts[0]).toMatchObject({ kind: 'auth_failures' });
});

it('aggregates mapped IPv4 addresses with their plain /24 prefix', () => {
  const shared = new AuditActivity();
  for (const sourceIp of [
    '::ffff:203.0.113.10',
    '::ffff:cb00:7101',
    '203.0.113.20',
    '::ffff:203.0.113.30',
    '::ffff:cb00:7105',
  ]) {
    shared.observe({ ...failure, sourceIp, requestId: sourceIp });
  }
  expect(shared.alerts).toEqual([
    expect.objectContaining({
      kind: 'auth_failures',
      sourceIp: '::ffff:cb00:7105',
    }),
  ]);

  const distinct = new AuditActivity();
  for (const sourceIp of [
    '::ffff:cb00:7101',
    '::ffff:cb00:7102',
    '::ffff:cb00:7103',
    '::ffff:cb00:7104',
    '::ffff:cb00:7105',
    '::ffff:cb00:7201',
    '::ffff:cb00:7202',
    '::ffff:cb00:7203',
    '::ffff:cb00:7204',
    '::ffff:cb00:7205',
  ]) {
    distinct.observe({ ...failure, sourceIp, requestId: sourceIp });
  }
  expect(distinct.alerts).toHaveLength(2);
});

it('tracks a live SSE until disconnect even after history rolls over', async () => {
  const app = express();
  const sink = createAccessAuditSink('private/daemon.log', {
    maxPendingBytes: 0,
  });
  installAccessAuditMiddleware(app, sink);
  app.get('/events', (_req, res) => {
    res.type('text/event-stream');
    res.flushHeaders();
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    const res = await fetch(`http://127.0.0.1:${addr.port}/events`);
    for (let i = 0; i < 501; i++) sink.write(failure);
    expect([...sink.activity.active.values()]).toMatchObject([
      { transport: 'sse', remote: false },
    ]);
    await res.body?.cancel();
    await expect.poll(() => sink.activity.active.size).toBe(0);
    expect(sink.recent()[0]).toMatchObject({
      transport: 'sse',
      outcome: 'closed',
    });
  } finally {
    server.closeAllConnections();
    server.close();
    await sink.close();
  }
});
