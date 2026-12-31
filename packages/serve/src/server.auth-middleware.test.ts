/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
  expectFixtureIntervalsReleased,
  fakeDaemonLog,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, vi } from 'vitest';
import { getRateLimiter } from './rate-limit.js';
import { tagListener } from './local-control/index.js';
import type { ServeOptions } from './types.js';

describe('createServeApp host allowlist and auth middleware', () => {
  describe('host allowlist (loopback bind)', () => {
    it('rejects requests with an unrelated Host header', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/health')
        .set('Host', 'evil.example.com');
      expect(res.status).toBe(403);
    });

    it('accepts host.docker.internal so containers can reach the host daemon', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/health')
        .set('Host', `host.docker.internal:${baseOpts.port}`);
      expect(res.status).toBe(200);
    });

    it('accepts the exact IPv4 loopback address the daemon binds', async () => {
      const opts = { ...baseOpts, hostname: '127.0.0.2' };
      const app = createServeApp(opts);
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.2:${opts.port}`);
      expect(res.status).toBe(200);
    });

    it('rejects a different IPv4 loopback address than the daemon bind', async () => {
      const opts = { ...baseOpts, hostname: '127.0.0.2' };
      const app = createServeApp(opts);
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.3:${opts.port}`);
      expect(res.status).toBe(403);
    });

    it.each([
      [80, 200],
      [443, 200],
      [4170, 403],
    ])(
      'handles the port-less bound loopback Host on port %i with status %i',
      async (port, expectedStatus) => {
        const opts = { ...baseOpts, hostname: '127.0.0.2', port };
        const app = createServeApp(opts, () => port);
        const res = await request(app).get('/health').set('Host', '127.0.0.2');
        expect(res.status).toBe(expectedStatus);
      },
    );
  });

  describe('middleware order — auth runs before body parser', () => {
    it('rejects unauthorized POST without parsing the (possibly huge) body', async () => {
      // If auth ran AFTER body-parsing, an unauthenticated client could
      // force the daemon to JSON.parse a 10MB payload before the 401.
      // This test verifies the 401 fires regardless of body content
      // (no 413 / no parse error / no validation error).
      const bridge = fakeBridge();
      const tokenedOpts: ServeOptions = {
        ...baseOpts,
        token: 'real-secret',
      };
      const app = createServeApp(tokenedOpts, undefined, { bridge });
      const fakeBigBody = JSON.stringify({ filler: 'x'.repeat(100_000) });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('content-type', 'application/json')
        .send(fakeBigBody);
      expect(res.status).toBe(401);
      // Bridge must NOT have been touched — auth short-circuited.
      expect(bridge.calls).toHaveLength(0);
    });
  });

  describe('CORS / browser origin denial', () => {
    it('returns a deterministic 403 JSON when an Origin header is present', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Origin', 'https://evil.example.com');
      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        error: 'Request denied by CORS policy',
        code: 'cors_origin_denied',
      });
      expect(res.headers['vary']).toBe('Origin');
    });

    it('accepts requests with no Origin header (CLI/SDK clients)', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
    });

    it('also rejects POSTs with an Origin header', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Origin', 'https://evil.example.com')
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(403);
      // Bridge must NOT have been touched.
      expect(bridge.calls).toHaveLength(0);
    });
  });

  describe('bearer auth', () => {
    // Switched probe endpoint from `/health` to `/capabilities` for
    // these auth-rejection tests because per #3889 review A8dZT
    // `/health` is now intentionally registered BEFORE the bearer
    // middleware so liveness probes work without credentials.
    // `/capabilities` is the cheapest endpoint that still goes through
    // the auth chain.
    it('rejects missing Authorization header when token is set', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(401);
    });

    it('rejects wrong scheme', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Basic c2VjcmV0');
      expect(res.status).toBe(401);
    });

    it('rejects wrong token', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer wrong');
      expect(res.status).toBe(401);
    });

    it('ignores daemon cookies entirely now that fragment auth replaced them', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const cookieOnly = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Cookie', 'qwen-daemon-token=secret');
      expect(cookieOnly.status).toBe(401);

      const cookieWithWrongBearer = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Cookie', 'qwen-daemon-token=secret')
        .set('Authorization', 'Bearer wrong');
      expect(cookieWithWrongBearer.status).toBe(401);
    });

    it('accepts the right token', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(200);
    });

    it('exempts /health from bearer auth so liveness probes work without credentials', async () => {
      // Per #3889 review A8dZT — the registration order in
      // `createServeApp` puts `/health` BEFORE `bearerAuth`, so a
      // probe with no credentials still gets 200 even when the daemon
      // was started with a token. CORS deny + Host allowlist still
      // apply to `/health` (registered before /health), so this is
      // not a way to bypass DNS rebinding or browser-origin
      // protection.
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    });

    it('requires the listener-scoped credential for LAN health checks', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const server = createServer(app);
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const port = (server.address() as AddressInfo).port;
      tagListener(server, {
        kind: 'local-control',
        authority: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
      });
      try {
        const res = await request(server)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${port}`);
        expect(res.status).toBe(401);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('gates /health behind bearer auth when --require-auth is set on loopback (#4175 PR 15)', async () => {
      // The whole point of `--require-auth` is to harden the
      // loopback default; the unauthenticated `/health` carve-out
      // would defeat that on shared dev hosts. Boot-time check in
      // `runQwenServe` guarantees a token whenever the flag is on,
      // so this 401 is reachable only under operator opt-in.
      const app = createServeApp({
        ...baseOpts,
        token: 'secret',
        requireAuth: true,
      });
      const noAuth = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(noAuth.status).toBe(401);
      const withAuth = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(withAuth.status).toBe(200);
      expect(withAuth.body).toEqual({ status: 'ok' });
    });
  });

  describe('assembled middleware boundaries', () => {
    it('mounts rate limiting after auth and exposes the limiter on app locals', async () => {
      expectFixtureIntervalsReleased();
      const app = createServeApp({
        ...baseOpts,
        token: 'secret',
        rateLimit: true,
        rateLimitRead: 1,
        rateLimitWindowMs: 60_000,
      });

      expect(getRateLimiter(app)).toBeDefined();

      const first = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(first.status).toBe(200);

      const limited = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(limited.status).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();
      expect(limited.body).toMatchObject({ tier: 'read' });
    });

    it('logs auth rejections while keeping health probes excluded', async () => {
      const daemonLog = fakeDaemonLog();
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        daemonLog,
      });

      const health = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(health.status).toBe(200);
      expect(daemonLog.info).not.toHaveBeenCalled();
      expect(daemonLog.warn).not.toHaveBeenCalled();

      const rejected = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_BOUND });
      expect(rejected.status).toBe(401);
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'request completed',
        expect.objectContaining({
          route: 'POST /session',
          status: 401,
        }),
      );
    });

    it('logs origin-wall and Host-gate rejects, not just auth rejects', async () => {
      // The access log mounts ahead of hostAllowlist and the CORS wall, so
      // their 403 short-circuits are recorded like every other reject; a
      // mount below either gate would silently drop the audit trail for
      // rebinding and cross-origin attempts.
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', hostname: '0.0.0.0' },
        undefined,
        { daemonLog },
      );

      const wall = await request(app)
        .post('/session')
        .set('Host', `192.168.1.2:${baseOpts.port}`)
        .set('Origin', 'http://evil.test')
        .set('Authorization', 'Bearer secret')
        .send({ cwd: WS_BOUND });
      expect(wall.status).toBe(403);
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'request completed',
        expect.objectContaining({
          route: 'POST /session',
          status: 403,
        }),
      );

      // The primary Host gate is live on loopback binds (non-loopback binds
      // pass it through by design and rely on the bearer gate), so the
      // rebinding reject is pinned there.
      vi.mocked(daemonLog.warn).mockClear();
      const loopbackApp = createServeApp(
        { ...baseOpts, token: 'secret' },
        undefined,
        { daemonLog },
      );
      const rebinding = await request(loopbackApp)
        .get('/capabilities')
        .set('Host', `evil.test:${baseOpts.port}`);
      expect(rebinding.status).toBe(403);
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'request completed',
        expect.objectContaining({
          route: 'GET /capabilities',
          status: 403,
        }),
      );
    });

    it('keeps operator lines logging through a wall-reject flood', async () => {
      // Wall rejects draw from a separate small budget, so a credential-less
      // host sustaining a reject flood can no longer starve the operator's
      // own lines behind the aggregate warning.
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', hostname: '0.0.0.0' },
        undefined,
        { daemonLog },
      );

      for (let i = 0; i < 100; i += 1) {
        const flood = await request(app)
          .post('/session')
          .set('Host', `192.168.1.2:${baseOpts.port}`)
          .set('Origin', 'http://evil.test')
          .send({ cwd: WS_BOUND });
        expect(flood.status).toBe(403);
      }
      const authed = await request(app)
        .get('/capabilities')
        .set('Host', `192.168.1.2:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(authed.status).toBe(200);
      expect(daemonLog.info).toHaveBeenCalledWith(
        'request completed',
        expect.objectContaining({ route: 'GET /capabilities', status: 200 }),
        { accessLog: true },
      );
      // Wall rejects are still individually logged — from their own budget.
      expect(
        vi
          .mocked(daemonLog.warn)
          .mock.calls.some(
            ([message, ctx]) =>
              message === 'request completed' &&
              (ctx as { status?: number }).status === 403,
          ),
      ).toBe(true);
    });

    it('keeps operator lines logging through a null-origin flood', async () => {
      // Same flood shape through the `Origin: null` arm — sandboxed iframes
      // and cross-origin redirects send exactly this, so the marker must
      // cover it too.
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', hostname: '0.0.0.0' },
        undefined,
        { daemonLog },
      );

      for (let i = 0; i < 65; i += 1) {
        const flood = await request(app)
          .post('/session')
          .set('Host', `192.168.1.2:${baseOpts.port}`)
          .set('Origin', 'null')
          .send({ cwd: WS_BOUND });
        expect(flood.status).toBe(403);
      }
      const authed = await request(app)
        .get('/capabilities')
        .set('Host', `192.168.1.2:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(authed.status).toBe(200);
      expect(daemonLog.info).toHaveBeenCalledWith(
        'request completed',
        expect.objectContaining({ route: 'GET /capabilities', status: 200 }),
        { accessLog: true },
      );
      expect(
        vi
          .mocked(daemonLog.warn)
          .mock.calls.some(
            ([message, ctx]) =>
              message === 'request completed' &&
              (ctx as { status?: number }).status === 403,
          ),
      ).toBe(true);
    });
  });

  describe('payload-too-large handling (A-UsP)', () => {
    it('returns 413 JSON when the request body exceeds the 10 MB limit', async () => {
      // body-parser raises `{status: 413, type: 'entity.too.large'}`
      // when the body exceeds the configured limit. The Express
      // error middleware special-cases this to a structured 413
      // response instead of falling through to a misleading 500.
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      // 11 MB of `x` characters > 10 MB body-parser limit
      const oversize = 'x'.repeat(11 * 1024 * 1024);
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ cwd: '/work', pad: oversize }));
      expect(res.status).toBe(413);
      expect(res.body).toEqual({ error: 'Request body too large (max 10 MB)' });
      // Body parser short-circuits before the route handler runs.
      expect(bridge.calls).toHaveLength(0);
    });
  });
});
