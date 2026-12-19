/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createServeApp } from '../server.js';
import type { PrWatchDiagnosticsSnapshot } from '../server/pr-watch-store.js';
import { registerPrWatchDiagnosticsRoutes } from './pr-watch-diagnostics.js';

describe('registerPrWatchDiagnosticsRoutes', () => {
  it('serves the injected snapshot as no-store read-only JSON', async () => {
    const snapshot: PrWatchDiagnosticsSnapshot = {
      v: 1,
      now: '2026-12-18T01:00:00.000Z',
      watches: [
        {
          key: 'github.com/owner/repo#42',
          observedAt: '2026-12-18T00:00:00.000Z',
          checks: 'pending',
          eval: {
            awaitingBaseline: 'checks',
            checksPending: true,
            checksAwaitedSince: '2026-12-18T00:00:00.000Z',
            conflicting: false,
          },
          ended: false,
          pendingCount: 1,
          pendingKinds: ['checks_passed'],
        },
      ],
      unreadableCount: 0,
      invalidCount: 0,
      truncated: false,
    };
    const app = express();
    registerPrWatchDiagnosticsRoutes(app, { getSnapshot: () => snapshot });
    const res = await request(app)
      .get('/autofix-pr/watch-diagnostics')
      .expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body).toEqual(snapshot);
  });

  it('returns an empty snapshot when no diagnostics provider is wired', async () => {
    const app = express();
    registerPrWatchDiagnosticsRoutes(app, {});
    const res = await request(app)
      .get('/autofix-pr/watch-diagnostics')
      .expect(200);
    expect(res.body).toMatchObject({
      v: 1,
      watches: [],
      unreadableCount: 0,
      invalidCount: 0,
      truncated: false,
    });
    expect(typeof res.body.now).toBe('string');
  });

  it('fails closed to an unavailable snapshot without leaking the error', async () => {
    const app = express();
    registerPrWatchDiagnosticsRoutes(app, {
      getSnapshot: () => {
        throw new Error('/secret/path exploded');
      },
    });
    const res = await request(app)
      .get('/autofix-pr/watch-diagnostics')
      .expect(200);
    expect(res.body).toMatchObject({
      v: 1,
      watches: [],
      unavailable: true,
    });
    expect(JSON.stringify(res.body)).not.toContain('/secret/path');
  });

  it('mounts on createServeApp behind bearer auth with the injected provider', async () => {
    const snapshot: PrWatchDiagnosticsSnapshot = {
      v: 1,
      now: '2026-12-18T01:00:00.000Z',
      watches: [],
      unreadableCount: 2,
      invalidCount: 0,
      truncated: false,
    };
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 4182,
        mode: 'http-bridge',
        requireAuth: true,
        token: 'secret-diagnostics-token',
      },
      undefined,
      { getPrWatchDiagnostics: () => snapshot },
    );
    await request(app)
      .get('/autofix-pr/watch-diagnostics')
      .set('Host', '127.0.0.1:4182')
      .expect(401);
    const res = await request(app)
      .get('/autofix-pr/watch-diagnostics')
      .set('Host', '127.0.0.1:4182')
      .set('Authorization', 'Bearer secret-diagnostics-token')
      .expect(200);
    expect(res.body).toEqual(snapshot);
  });
});
