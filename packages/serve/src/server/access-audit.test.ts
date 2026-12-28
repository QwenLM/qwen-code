/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { bearerAuth } from '../auth.js';
import { AuditActivity } from './audit-activity.js';
import {
  createAccessAuditSink,
  installAccessAuditMiddleware,
  type AccessAuditRecord,
} from './access-audit.js';

function fixture(token?: string) {
  const app = express();
  const events: AccessAuditRecord[] = [];
  const sink = {
    activity: new AuditActivity(),
    getPath: () => 'audit.log',
    write: (record: AccessAuditRecord) => events.push(record),
  };
  let time = 0;
  installAccessAuditMiddleware(app, sink, () => time);
  installAccessAuditMiddleware(app, sink);
  app.use(bearerAuth(token));
  app.get('/session/:id', (_req, res) => {
    time = 42;
    res.send('private');
  });
  app.get('/events', (_req, res) => {
    res.type('text/event-stream');
    res.write('data: private\n\n');
    res.end();
  });
  return { app, events };
}

describe('front-door access audit', () => {
  it('uses the peer, not headers, and logs the matched template exactly once', async () => {
    const { app, events } = fixture('private');
    await request(app)
      .get('/session/private?token=private')
      .set({
        Authorization: 'Bearer private',
        Cookie: 'private',
        'X-Request-Id': 'private',
        'X-Qwen-Client-Id': 'private',
        'X-Forwarded-For': '192.0.2.9',
      })
      .expect(200);
    expect(events).toEqual([
      expect.objectContaining({
        route: '/session/:id',
        auth: 'bearer',
        sourceIp: expect.stringMatching(/^(127\.0\.0\.1|::1)$/),
        requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
        status: 200,
        outcome: 'allowed',
        durationMs: 42,
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain('private');
  });
  it('records failed authentication without untrusted path data', async () => {
    const { app, events } = fixture('valid');
    await request(app)
      .get('/private?token=private')
      .set('Authorization', 'Bearer private')
      .expect(401);
    expect(events).toMatchObject([
      { status: 401, auth: 'rejected', outcome: 'rejected' },
    ]);
    expect(JSON.stringify(events)).not.toContain('private');
  });
  it('records one terminal event for an SSE response', async () => {
    const { app, events } = fixture();
    await request(app).get('/events').expect(200);
    expect(events).toMatchObject([
      {
        route: '/events',
        auth: 'open-loopback',
        transport: 'sse',
        status: 200,
      },
    ]);
    expect(JSON.stringify(events)).not.toContain('private');
  });

  it('excludes successful GET /health from recent history and the JSONL file', async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), 'access-audit-health-'),
    );
    const sink = createAccessAuditSink(path.join(directory, 'daemon.log'));
    const app = express();
    installAccessAuditMiddleware(app, sink);
    app.use(bearerAuth('valid'));
    app.get('/health', (_req, res) => {
      res.json({ status: 'ok' });
    });
    try {
      await request(app)
        .get('/health')
        .auth('valid', { type: 'bearer' })
        .expect(200);
      expect(sink.recent()).toEqual([]);
      await request(app).get('/health').expect(401);
      await sink.close();
      expect(sink.recent()).toMatchObject([
        { method: 'GET', route: '/health', status: 401, auth: 'rejected' },
      ]);
      const lines = (await readFile(path.join(directory, 'audit.log'), 'utf8'))
        .trim()
        .split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({
        route: '/health',
        status: 401,
      });
    } finally {
      await sink.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
