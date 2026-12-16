/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  DaemonInFlightTracker,
  createInFlightTrackingMiddleware,
  normalizeInFlightRoute,
} from './in-flight-tracker.js';
import { resolveDaemonTelemetryRoute } from './telemetry.js';

describe('DaemonInFlightTracker', () => {
  it('tracks concurrent in-flight requests and tasks and formats top routes', () => {
    const tracker = new DaemonInFlightTracker();
    expect(tracker.snapshot()).toEqual({ inFlightRequests: 0 });

    const r1 = tracker.trackRequest('GET /workspaces/:workspace/git/branches');
    const r2 = tracker.trackRequest('GET /workspaces/:workspace/git/branches');
    const r3 = tracker.trackRequest('POST /session');
    const t1 = tracker.trackTask('pr-refresh-tick');

    expect(tracker.snapshot()).toEqual({
      inFlightRequests: 3,
      inFlightRoutes:
        'GET /workspaces/:workspace/git/branches (2), POST /session',
      activeTasks: 'pr-refresh-tick',
    });

    // Release callbacks are idempotent.
    r1();
    r1();
    t1();
    t1();
    expect(tracker.snapshot()).toEqual({
      inFlightRequests: 2,
      inFlightRoutes: 'GET /workspaces/:workspace/git/branches, POST /session',
    });

    r2();
    r3();
    expect(tracker.snapshot()).toEqual({ inFlightRequests: 0 });
  });

  it('caps the route summary and reports overflow count', () => {
    const tracker = new DaemonInFlightTracker();
    const releases = [
      tracker.trackRequest('GET /r1'),
      tracker.trackRequest('GET /r2'),
      tracker.trackRequest('GET /r3'),
    ];
    expect(tracker.snapshot(2)).toEqual({
      inFlightRequests: 3,
      inFlightRoutes: 'GET /r1, GET /r2, +1 more',
    });
    for (const release of releases) release();
  });

  it('normalizes workspace paths and ids and excludes long-lived SSE streams', () => {
    const fakeReq = (method: string, path: string) =>
      ({
        method,
        path,
        originalUrl: `${path}?secret=1`,
      }) as unknown as express.Request;

    expect(
      normalizeInFlightRoute(
        fakeReq('GET', '/workspaces/%2Ftmp%2Fsecret-repo/git/branches'),
      ),
    ).toBe('GET /workspaces/:workspace/git/branches');

    expect(
      normalizeInFlightRoute(
        fakeReq(
          'POST',
          '/workspaces/%2Ftmp%2Fsecret-repo/git/worktrees/remove',
        ),
      ),
    ).toBe('POST /workspaces/:workspace/git/worktrees/remove');

    expect(
      normalizeInFlightRoute(fakeReq('GET', '/channels/private-bot-name')),
    ).toBe('GET /channels/:id');
    expect(
      normalizeInFlightRoute(fakeReq('GET', '/workflows/my%20secret%0Aname')),
    ).toBe('GET /workflows/:id');

    expect(normalizeInFlightRoute(fakeReq('GET', '/health'))).toBe(
      'GET /health',
    );
    expect(
      normalizeInFlightRoute(
        fakeReq('POST', '/session'),
        (req) => resolveDaemonTelemetryRoute(req)?.route,
      ),
    ).toBe('POST /session');
    expect(
      normalizeInFlightRoute(
        fakeReq('GET', '/session/11111111-1111-4111-8111-111111111111/events'),
        (req) => resolveDaemonTelemetryRoute(req)?.route,
      ),
    ).toBeUndefined();
    expect(
      normalizeInFlightRoute(
        fakeReq(
          'GET',
          '/workspaces/%2Ftmp%2Frepo/session/11111111-1111-4111-8111-111111111111/events',
        ),
      ),
    ).toBeUndefined();
    expect(
      normalizeInFlightRoute(fakeReq('GET', '/agent/session-events')),
    ).toBeUndefined();
    expect(
      normalizeInFlightRoute(
        fakeReq('GET', '/workspaces/%2Ftmp%2Frepo/agent/session-events'),
      ),
    ).toBeUndefined();
    expect(normalizeInFlightRoute(fakeReq('GET', '/acp'))).toBeUndefined();
    expect(
      normalizeInFlightRoute(fakeReq('GET', '/workspaces/%2Ftmp%2Frepo/acp')),
    ).toBeUndefined();
    expect(
      normalizeInFlightRoute(
        fakeReq('GET', '/events/multiplex'),
        (req) => resolveDaemonTelemetryRoute(req)?.route,
      ),
    ).toBeUndefined();
    expect(
      normalizeInFlightRoute(
        fakeReq('GET', '/workspaces/%2Ftmp%2Frepo/events/multiplex'),
      ),
    ).toBeUndefined();
    expect(
      normalizeInFlightRoute(
        fakeReq(
          'POST',
          '/events/multiplex/11111111-1111-4111-8111-111111111111/subscriptions',
        ),
        (req) => resolveDaemonTelemetryRoute(req)?.route,
      ),
    ).toBe('POST /events/multiplex/:streamId/subscriptions');
    // Bounded work on adversarial deep paths.
    const deep = `/a/b/c/d/e${'/x'.repeat(2000)}`;
    expect(normalizeInFlightRoute(fakeReq('GET', deep))).toBe('GET /a/b/c/d/e');
  });

  it('captures active requests mid-flight via Express middleware and clears on finish', async () => {
    const tracker = new DaemonInFlightTracker();
    const app = express();
    app.use(createInFlightTrackingMiddleware(tracker));
    let midFlightSnapshot: ReturnType<
      DaemonInFlightTracker['snapshot']
    > | null = null;
    app.get('/workspaces/:workspace/git/branches', (_req, res) => {
      midFlightSnapshot = tracker.snapshot();
      res.status(200).json({ ok: true });
    });

    const res = await request(app).get(
      '/workspaces/%2Fhome%2Fuser%2Frepo/git/branches',
    );
    expect(res.status).toBe(200);
    expect(midFlightSnapshot).toEqual({
      inFlightRequests: 1,
      inFlightRoutes: 'GET /workspaces/:workspace/git/branches',
    });
    expect(tracker.snapshot()).toEqual({ inFlightRequests: 0 });
  });

  it('releases tracked requests on client abort via the close event without finish', async () => {
    const tracker = new DaemonInFlightTracker();
    const app = express();
    app.use(createInFlightTrackingMiddleware(tracker));
    let entered: (() => void) | undefined;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    app.get('/workspaces/:workspace/git/branches', (_req, _res) => {
      entered?.();
      // Deliberately never respond so only the client socket close fires.
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const { port } = server.address() as AddressInfo;
      const clientReq = http.get({
        hostname: '127.0.0.1',
        port,
        path: '/workspaces/%2Ftmp%2Frepo/git/branches',
      });
      clientReq.on('error', () => {});
      await enteredPromise;
      expect(tracker.snapshot()).toEqual({
        inFlightRequests: 1,
        inFlightRoutes: 'GET /workspaces/:workspace/git/branches',
      });
      clientReq.destroy();
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3_000;
        const poll = () => {
          if (tracker.snapshot().inFlightRequests === 0) {
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error('inFlightRequests did not return to 0 on abort'));
            return;
          }
          setTimeout(poll, 10);
        };
        poll();
      });
      expect(tracker.snapshot()).toEqual({ inFlightRequests: 0 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
