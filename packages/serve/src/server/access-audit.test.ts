/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { bearerAuth } from '../auth.js';
import { CredentialStore } from '../local-control/credentials.js';
import { forceCloseSseResponse } from '../routes/sse-events.js';
import { AuditActivity } from './audit-activity.js';
import {
  createAccessAuditSink,
  installAccessAuditMiddleware,
  markAccessAuditClose,
  pendingUpgradeAudit,
  type AccessAuditRecord,
} from './access-audit.js';

function auditSink(events: AccessAuditRecord[]) {
  const activity = new AuditActivity();
  return {
    activity,
    getPath: () => 'audit.log',
    write(record: AccessAuditRecord) {
      activity.observe(record);
      events.push(record);
    },
  };
}

function fixture(token?: string) {
  const app = express();
  const events: AccessAuditRecord[] = [];
  const sink = auditSink(events);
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
  return { app, events, sink };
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
      for (let i = 0; i < 5; i++) {
        await request(app).get('/health').expect(401);
      }
      await sink.close();
      expect(sink.recent()).toHaveLength(5);
      expect(sink.recent()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            method: 'GET',
            route: '/health',
            status: 401,
            auth: 'none',
          }),
        ]),
      );
      expect(sink.activity.alerts).toEqual([]);
      const lines = (await readFile(path.join(directory, 'audit.log'), 'utf8'))
        .trim()
        .split('\n');
      expect(lines).toHaveLength(5);
      expect(JSON.parse(lines[0])).toMatchObject({
        route: '/health',
        status: 401,
        auth: 'none',
      });
    } finally {
      await sink.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('classifies mounted health probes by original pathname for secondary listeners', async () => {
    const app = express();
    const events: AccessAuditRecord[] = [];
    const sink = auditSink(events);
    app.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: '203.0.113.10',
        configurable: true,
      });
      next();
    });
    installAccessAuditMiddleware(app, sink);
    app.use(['/health', '/capabilities'], bearerAuth('valid'));
    for (let i = 0; i < 5; i++) {
      await request(app).get('/health?probe=1').expect(401);
    }
    expect(events).toHaveLength(5);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceIp: '203.0.113.10',
          status: 401,
          auth: 'none',
          outcome: 'rejected',
        }),
      ]),
    );
    expect(sink.activity.alerts).toEqual([]);
    for (let i = 0; i < 5; i++) {
      await request(app).get('/capabilities').expect(401);
    }
    expect(sink.activity.alerts).toMatchObject([
      { kind: 'auth_failures', sourceIp: '203.0.113.10' },
    ]);
  });

  it('exempts successful liveness traffic but keeps rejected probes', async () => {
    const app = express();
    const events: AccessAuditRecord[] = [];
    installAccessAuditMiddleware(app, auditSink(events));
    app.use(bearerAuth('valid'));
    app.get('/health', (_req, res) => res.json({ status: 'ok' }));
    app.post('/session/:id/heartbeat', (_req, res) => res.send('ok'));
    await request(app)
      .get('/health')
      .auth('valid', { type: 'bearer' })
      .expect(200);
    await request(app)
      .head('/health')
      .auth('valid', { type: 'bearer' })
      .expect(200);
    await request(app)
      .get('/health/')
      .auth('valid', { type: 'bearer' })
      .expect(200);
    await request(app)
      .post('/session/x/heartbeat')
      .auth('valid', { type: 'bearer' })
      .expect(200);
    expect(events).toEqual([]);
    await request(app).post('/session/x/heartbeat').expect(401);
    expect(events).toMatchObject([
      {
        method: 'POST',
        status: 401,
        auth: 'rejected',
        outcome: 'rejected',
      },
    ]);
  });

  it('marks verified browser cookie requests and CSRF rejections without counting auth failures', async () => {
    const app = express();
    const events: AccessAuditRecord[] = [];
    const sink = auditSink(events);
    installAccessAuditMiddleware(app, sink);
    const credentials = new CredentialStore('token', {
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
      registerSessionConnection: () => () => {},
    });
    app.use(bearerAuth(credentials));
    app.post('/session/:id', (_req, res) => res.send('ok'));
    await request(app)
      .post('/session/1')
      .set({
        Cookie: 'qwen_session=ok',
        Origin: 'http://localhost:4170',
      })
      .expect(200);
    for (let i = 0; i < 5; i++) {
      await request(app)
        .post('/session/1')
        .set({
          Cookie: 'qwen_session=ok',
          Origin: 'https://evil.example',
        })
        .expect(403);
    }
    expect(events).toMatchObject([
      { auth: 'oauth-cookie', status: 200, outcome: 'allowed' },
      ...Array(5).fill({
        auth: 'oauth-cookie',
        status: 403,
        outcome: 'rejected',
      }),
    ]);
    expect(sink.activity.alerts).toEqual([]);
  });

  it('classifies parked upgrade routes without recording the raw path or query', () => {
    const events: AccessAuditRecord[] = [];
    const sink = auditSink(events);
    pendingUpgradeAudit(sink, '::ffff:10.0.0.2', '/acp?token=private')(503);
    pendingUpgradeAudit(sink, '10.0.0.3', '/managed/acp')();
    pendingUpgradeAudit(
      sink,
      '10.0.0.4',
      '/api/agent/web-shell/v1/sessions/private-id/terminal',
    )(503);
    pendingUpgradeAudit(sink, '10.0.0.6', '/workspaces/ws1/voice/stream')(503);
    pendingUpgradeAudit(sink, '10.0.0.7', '/live/web?key=private')(503);
    pendingUpgradeAudit(sink, '10.0.0.8', '/workspaces/ws1/acp')(503);
    pendingUpgradeAudit(sink, '10.0.0.9', '/terminal')(503);
    pendingUpgradeAudit(sink, '10.0.0.5', '/junk?key=private')(503);
    expect(events).toMatchObject([
      {
        route: '/acp',
        sourceIp: '10.0.0.2',
        status: 503,
        outcome: 'error',
        auth: 'none',
      },
      {
        route: '/managed/acp',
        sourceIp: '10.0.0.3',
        outcome: 'closed',
        auth: 'none',
      },
      {
        route: '/api/agent/web-shell/v1/sessions/:session/terminal',
        sourceIp: '10.0.0.4',
      },
      {
        route: '/workspaces/:workspace/voice/stream',
        sourceIp: '10.0.0.6',
      },
      { route: '/live/web', sourceIp: '10.0.0.7' },
      { route: '/workspaces/:workspace/acp', sourceIp: '10.0.0.8' },
      { route: '/terminal', sourceIp: '10.0.0.9' },
      { route: 'unknown', sourceIp: '10.0.0.5' },
    ]);
    expect(JSON.stringify(events)).not.toContain('private');
  });

  it('skips successful static asset requests and keeps rejected known routes templated', async () => {
    const app = express();
    const events: AccessAuditRecord[] = [];
    installAccessAuditMiddleware(app, auditSink(events));
    app.use(bearerAuth('valid'));
    app.get('/session/:id', (_req, res) => res.send('ok'));
    app.get('/assets/x.js', (_req, res) =>
      res.type('text/javascript').send('js'),
    );
    await request(app).get('/session/private-id/events').expect(401);
    expect(events).toMatchObject([
      { route: '/session/:id/events', status: 401, auth: 'rejected' },
    ]);
    await request(app)
      .get('/assets/x.js')
      .auth('valid', { type: 'bearer' })
      .expect(200);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('private-id');
  });

  it('records session_revoked through the browser-session revocation callback', async () => {
    let revoke: (() => void) | undefined;
    const credentials = new CredentialStore('token', {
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
        return () => {};
      },
    });
    const app = express();
    const events: AccessAuditRecord[] = [];
    installAccessAuditMiddleware(app, auditSink(events));
    app.use(bearerAuth(credentials));
    app.get('/stream', (_req, res) => {
      res.type('text/event-stream');
      res.flushHeaders();
      res.write('data: open\n\n');
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('missing port');
      }
      const response = await fetch(`http://127.0.0.1:${address.port}/stream`, {
        headers: {
          Cookie: 'qwen_session=ok',
          Origin: 'http://localhost:4170',
        },
      });
      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(revoke).toBeDefined());
      revoke?.();
      await vi.waitFor(() =>
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              transport: 'sse',
              outcome: 'closed',
              closeReason: 'session_revoked',
            }),
          ]),
        ),
      );
      await response.body?.cancel().catch(() => {});
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });

  it('records server-initiated close reasons for revocation and forced SSE teardown', async () => {
    const app = express();
    const events: AccessAuditRecord[] = [];
    installAccessAuditMiddleware(app, auditSink(events));
    app.get('/revoked', (_req, res) => {
      markAccessAuditClose(res, 'session_revoked');
      res.end('partial');
    });
    app.get('/evicted', (_req, res) => {
      res.type('text/event-stream');
      res.flushHeaders();
      forceCloseSseResponse(res, 'event_bus_evicted');
    });
    await request(app).get('/revoked').expect(200);
    expect(events).toMatchObject([
      { status: 200, outcome: 'closed', closeReason: 'session_revoked' },
    ]);
    await request(app)
      .get('/evicted')
      .catch(() => undefined);
    await vi.waitFor(() =>
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            transport: 'sse',
            outcome: 'closed',
            closeReason: 'event_bus_evicted',
          }),
        ]),
      ),
    );
  });
});
