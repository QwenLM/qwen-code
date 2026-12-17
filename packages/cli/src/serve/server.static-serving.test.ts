/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  expectFixtureIntervalsReleased,
  baseOpts,
  nonTrustedEmbedOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { existsSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import {
  resolveWebShellDir,
  isDocumentNavigation,
} from './web-shell-static.js';
import { getRateLimiter } from './rate-limit.js';

describe('createServeApp', () => {
  describe('Web Shell static serving', () => {
    let webShellDir: string;
    const INDEX_HTML =
      '<!doctype html><html><head><title>Qwen Code Web terminal</title>' +
      '<script type="module" src="/assets/app.js"></script></head>' +
      '<body><div id="root"></div></body></html>';
    const host = `127.0.0.1:${baseOpts.port}`;

    beforeEach(async () => {
      webShellDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-webshell-'));
      await fsp.writeFile(path.join(webShellDir, 'index.html'), INDEX_HTML);
      await fsp.mkdir(path.join(webShellDir, 'assets'));
      await fsp.writeFile(
        path.join(webShellDir, 'assets', 'app.js'),
        'export const x = 1;\n',
      );
    });

    afterEach(async () => {
      await fsp.rm(webShellDir, { recursive: true, force: true });
    });

    it('serves the shell at the root with security headers', async () => {
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      const res = await request(app).get('/').set('Host', host);
      expect(res.status).toBe(200);
      expect(res.text).toContain('<div id="root">');
      expect(res.headers['content-security-policy']).toContain(
        "frame-ancestors 'none'",
      );
      expect(res.headers['content-security-policy']).toContain(
        "connect-src 'self'",
      );
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['cache-control']).toContain('no-cache');
    });

    it.each([false, true])(
      'gates desktop relay CSP on client MCP capability (%s)',
      async (clientMcpOverWs) => {
        const app = createServeApp(
          { ...baseOpts, clientMcpOverWs },
          undefined,
          { webShellDir },
        );
        const res = await request(app).get('/').set('Host', host).expect(200);
        const connect = res.headers['content-security-policy']
          .split('; ')
          .find((directive: string) => directive.startsWith('connect-src '));
        expect(connect).toBe(
          clientMcpOverWs
            ? "connect-src 'self' http://127.0.0.1:47821 https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer/ https://unpkg.com/@qwen-code/"
            : "connect-src 'self' https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer/ https://unpkg.com/@qwen-code/",
        );
      },
    );

    it('mints a one-time desktop relay credential without making it a bearer token', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'runtime-secret', clientMcpOverWs: true },
        undefined,
        { webShellDir },
      );
      const issued = await request(app)
        .post('/desktop-relay/credential')
        .set('Host', host)
        .set('Authorization', 'Bearer runtime-secret')
        .send({
          sessionId: 'session-1',
          workspace: { kind: 'cwd', value: '/work/project' },
        });
      expect(issued.status).toBe(200);
      expect(issued.headers['cache-control']).toBe('no-store');
      expect(issued.body.credential).toEqual(expect.any(String));

      const bearerReplay = await request(app)
        .post('/desktop-relay/credential')
        .set('Host', host)
        .set('Authorization', `Bearer ${issued.body.credential}`)
        .send({ sessionId: 'session-1' });
      expect(bearerReplay.status).toBe(401);
    });

    it('adds the validated ?daemon= origin to the shell CSP connect-src', async () => {
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      const res = await request(app)
        .get('/?daemon=https%3A%2F%2Fdaemon.example.com%3A4170')
        .set('Host', host);
      expect(res.status).toBe(200);
      expect(res.headers['content-security-policy']).toContain(
        "connect-src 'self' https://daemon.example.com:4170 wss://daemon.example.com:4170",
      );
    });

    // `createSendIndex` reads `?daemon=` from the raw query with the client's
    // parser, so the header cannot depend on how Express was configured to
    // parse queries. That is only observable under `'extended'`: the shipped
    // default is `'simple'` (Node `querystring`, Express 5) and nothing in this
    // repo sets it, and under `simple` a bracket key never reaches
    // `req.query.daemon` at all — so the old `req.query` read and this one
    // behave identically there and a test on the default parser cannot
    // discriminate the change. Forcing `extended` is what makes this case bite:
    // `qs` folds `?daemon[]=X` into `{ daemon: ['X'] }`, which the old read
    // granted and the client never parsed.
    it('grants connect-src from the client parser whatever the Express query parser is', async () => {
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      app.set('query parser', 'extended');
      expect(app.get('query parser')).toBe('extended');

      const repeated = await request(app)
        .get(
          '/?daemon=https%3A%2F%2Fdaemon.example.com%3A4170&daemon=https%3A%2F%2Fother.example',
        )
        .set('Host', host);
      expect(repeated.status).toBe(200);
      expect(repeated.headers['content-security-policy']).toContain(
        "connect-src 'self' https://daemon.example.com:4170 wss://daemon.example.com:4170",
      );
      expect(repeated.headers['content-security-policy']).not.toContain(
        'other.example',
      );

      const bracketed = await request(app)
        .get('/?daemon%5B%5D=https%3A%2F%2Fevil.example')
        .set('Host', host);
      expect(bracketed.status).toBe(200);
      expect(bracketed.headers['content-security-policy']).not.toContain(
        'evil.example',
      );
      expect(bracketed.headers['content-security-policy']).toContain(
        "connect-src 'self' https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer/ https://unpkg.com/@qwen-code/;",
      );

      // The mixed shape is the one that broke functionally, not just by
      // widening: `qs` yields `['evil', 'daemon.example.com:4170']`, so the old
      // read granted the bracketed origin while the client connected to the
      // plain one and found its own target CSP-blocked.
      const mixed = await request(app)
        .get(
          '/?daemon%5B%5D=https%3A%2F%2Fevil.example&daemon=https%3A%2F%2Fdaemon.example.com%3A4170',
        )
        .set('Host', host);
      expect(mixed.status).toBe(200);
      expect(mixed.headers['content-security-policy']).not.toContain(
        'evil.example',
      );
      expect(mixed.headers['content-security-policy']).toContain(
        "connect-src 'self' https://daemon.example.com:4170 wss://daemon.example.com:4170",
      );
    });

    it('rejects cross-origin requests for the pre-auth shell page (CORS wall runs first)', async () => {
      // Re-pins the contract the deleted `/demo` CORS test carried: the
      // pre-auth page surface sits behind the Origin wall, so a future
      // mount-order regression that exposes the shell to cross-origin
      // browsers fails here instead of silently shipping.
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      const res = await request(app)
        .get('/')
        .set('Host', host)
        .set('Origin', 'https://evil.example.com');
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'Request denied by CORS policy' });
    });

    it('mounts pairing exchange pre-auth and issuance behind the bearer', async () => {
      const app = createServeApp(
        { ...nonTrustedEmbedOpts, token: 'runtime-secret' },
        undefined,
        { webShellDir },
      );
      // The exchange route is registered before `app.use(authenticate)`: an
      // invalid code gets the pairing-specific 401, not the bearer gate's.
      const exchange = await request(app)
        .post('/web-shell/pairing/exchange')
        .set('Authorization', 'Bearer not-a-real-code');
      expect(exchange.status).toBe(401);
      expect(exchange.body.error).toContain('Pairing code expired');

      const denied = await request(app).post('/web-shell/pairing');
      expect(denied.status).toBe(401);
      expect(denied.body).toEqual({ error: 'Unauthorized' });

      const issued = await request(app)
        .post('/web-shell/pairing')
        .set('Authorization', 'Bearer runtime-secret');
      expect(issued.status).toBe(200);
      expect(issued.body.active).toBe(true);
    });

    it('serves the shell for a // root request pre-auth (non-strict routing)', async () => {
      // Express non-strict routing matches a raw `//` against `app.get('/')`
      // too; the deferred gate's isPreAuthWebShellRequest mirrors this shape.
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        webShellDir,
      });
      const res = await request(app).get('//').set('Host', host);
      expect(res.status).toBe(200);
      expect(res.text).toContain('<div id="root">');
    });

    it('allows configured extension origins to frame the shell without self-framing', async () => {
      const app = createServeApp(
        {
          ...baseOpts,
          allowOrigins: ['chrome-extension://abcdefghijklmnop'],
        },
        undefined,
        { webShellDir },
      );
      const res = await request(app).get('/').set('Host', host);
      const csp = String(res.headers['content-security-policy']);
      expect(csp).toContain(
        'frame-ancestors chrome-extension://abcdefghijklmnop',
      );
      expect(csp).not.toContain("frame-ancestors 'self'");
      expect(res.headers['x-frame-options']).toBeUndefined();
    });

    it('serves hashed asset chunks from /assets', async () => {
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      const res = await request(app).get('/assets/app.js').set('Host', host);
      expect(res.status).toBe(200);
      expect(res.text).toContain('export const x');
    });

    it('returns 404 (not the shell) for a missing asset', async () => {
      expectFixtureIntervalsReleased();
      // fallthrough:false — a stale/renamed chunk must 404, not fall through to
      // the SPA fallback and get a 200 index.html, even on a browser nav.
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      const res = await request(app)
        .get('/assets/missing-chunk.js')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(res.status).toBe(404);
      expect(res.text).not.toContain('<div id="root">');
    });

    it.each([
      '/plugins',
      '/channels',
      '/channel-events',
      '/event-inbox',
      '/live',
      '/scheduled-tasks',
      '/pr-watches',
      '/goals',
      '/artifacts',
      '/settings',
    ])(
      'serves page document %s without bypassing API authentication',
      async (pagePath) => {
        expectFixtureIntervalsReleased();
        const app = createServeApp(
          { ...baseOpts, token: 'secret' },
          undefined,
          { webShellDir },
        );
        for (const path of [pagePath, `${pagePath}/`, pagePath.toUpperCase()]) {
          const document = await request(app)
            .get(path)
            .set('Host', host)
            .set('Accept', 'text/html');
          expect(document.status, `GET ${path} as HTML`).toBe(200);
          expect(document.text).toContain('<div id="root">');
        }
        await request(app)
          .head(pagePath)
          .set('Host', host)
          .set('Accept', 'text/html')
          .expect(200)
          .expect('Content-Type', /text\/html/);
        await request(app)
          .get(pagePath)
          .set('Host', host)
          .set('Accept', '*/*')
          .set('Sec-Fetch-Mode', 'navigate')
          .expect(200);
        for (const path of [
          pagePath,
          `${pagePath}/data`,
          `${pagePath}%2fdata`,
        ]) {
          await request(app)
            .get(path)
            .set('Host', host)
            .set('Accept', 'application/json')
            .expect(401);
        }
        await request(app)
          .post(pagePath)
          .set('Host', host)
          .set('Accept', 'text/html')
          .expect(401);
        const api = await request(app)
          .get(pagePath)
          .set('Host', host)
          .set('Accept', 'application/json')
          .set('Authorization', 'Bearer secret');
        expect(api.text).not.toContain('<div id="root">');
        if (pagePath === '/goals') {
          expect(api.status, `GET ${pagePath} as authenticated JSON`).toBe(200);
          expect(api.headers['content-type']).toContain('application/json');
          expect(api.body.goals).toEqual([]);
        }
        const apiOnly = createServeApp(
          { ...baseOpts, token: 'secret', serveWebShell: false },
          undefined,
          { webShellDir },
        );
        const apiWithoutShell = await request(apiOnly)
          .get(pagePath)
          .set('Host', host)
          .set('Accept', 'application/json')
          .set('Authorization', 'Bearer secret');
        expect(api.status).toBe(apiWithoutShell.status);
        expect(api.body).toEqual(apiWithoutShell.body);
        await request(apiOnly)
          .get(pagePath)
          .set('Host', host)
          .set('Accept', 'text/html')
          .expect(401);
      },
    );

    it('serves the shell for /session/:id document navigations (pre-auth route)', async () => {
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      const res = await request(app)
        .get('/session/abc123')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(res.status).toBe(200);
      expect(res.text).toContain('<div id="root">');
    });

    it('serves the shell for GET and HEAD /session/:id document navigations', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        webShellDir,
      });
      const shell = await request(app)
        .get('/session/abc123')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(shell.status).toBe(200);
      expect(shell.text).toContain('<div id="root">');

      const head = await request(app)
        .head('/session/abc123')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(head.status).toBe(200);
      expect(head.headers['content-type']).toContain('text/html');

      // Express non-strict routing: a refresh URL with a trailing slash is a
      // real client shape and must load the shell too.
      const trailingSlash = await request(app)
        .get('/session/abc123/')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(trailingSlash.status).toBe(200);
      expect(trailingSlash.text).toContain('<div id="root">');
    });

    it('serves the shell for /session/:id on a sec-fetch-only navigation signal', async () => {
      // A refresh navigates with `Sec-Fetch-Mode: navigate` and no HTML
      // Accept prefix; the pre-auth route must honor the full
      // isDocumentNavigation signal or this exact flow falls through to
      // bearerAuth and 401s.
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        webShellDir,
      });
      const res = await request(app)
        .get('/session/abc123')
        .set('Host', host)
        .set('Accept', '*/*')
        .set('Sec-Fetch-Mode', 'navigate');
      expect(res.status).toBe(200);
      expect(res.text).toContain('<div id="root">');
    });

    it('401s /session/:id for JSON requests', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        webShellDir,
      });
      const res = await request(app)
        .get('/session/abc123')
        .set('Host', host)
        .set('Accept', 'application/json');
      expect(res.status).toBe(401);
    });

    it('401s session API subpaths', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        webShellDir,
      });
      const res = await request(app)
        .get('/session/abc123/status')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(res.status).toBe(401);
    });

    it('401s /session/:id document navigations when the shell is disabled', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'secret', serveWebShell: false },
        undefined,
        { webShellDir },
      );
      const res = await request(app)
        .get('/session/abc123')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(res.status).toBe(401);
    });

    it('leaves non-navigation API misses as JSON 404s', async () => {
      expectFixtureIntervalsReleased();
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      const res = await request(app)
        .get('/no/such/route')
        .set('Host', host)
        .set('Accept', 'application/json');
      expect(res.status).toBe(404);
      expect(res.text).not.toContain('<div id="root">');
    });

    it('does not mount the UI when serveWebShell is false', async () => {
      const app = createServeApp(
        { ...baseOpts, serveWebShell: false },
        undefined,
        {
          webShellDir,
        },
      );
      const res = await request(app)
        .get('/')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(res.text).not.toContain('<div id="root">');
    });

    it('stays API-only when no webShellDir is injected', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(res.text).not.toContain('<div id="root">');
    });

    it('does not serve the shell for POST navigations (method guard)', async () => {
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      const res = await request(app)
        .post('/session/abc')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(res.text).not.toContain('<div id="root">');
    });

    it('falls back to the shell on a sec-fetch navigation signal', async () => {
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      const res = await request(app)
        .get('/deep/link')
        .set('Host', host)
        .set('Accept', '*/*')
        .set('Sec-Fetch-Mode', 'navigate');
      expect(res.status).toBe(200);
      expect(res.text).toContain('<div id="root">');
    });

    it('falls back to the shell for non-session SPA deep-link navigations', async () => {
      // The pre-auth `/session/:id` route claims the session deep-link shapes
      // above, so these non-session navigations are the direct coverage of
      // mountWebShellSpaFallback's shell branch.
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      const res = await request(app)
        .get('/deep/link')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(res.status).toBe(200);
      expect(res.text).toContain('<div id="root">');
    });

    it('no longer serves a demo page: /demo is an ordinary unknown path', async () => {
      // `/demo` used to be its own pre-auth route. Now it is nothing: a
      // non-navigation request must 404 (never a debug console), while a
      // browser navigation is indistinguishable from any other SPA deep link
      // and gets the shell. Reintroducing the old handler flips the first
      // assertion.
      const app = createServeApp(baseOpts, undefined, { webShellDir });

      const api = await request(app)
        .get('/demo')
        .set('Host', host)
        .set('Accept', 'application/json');
      expect(api.status).toBe(404);
      expect(api.text).not.toContain('<div id="root">');

      const nav = await request(app)
        .get('/demo')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(nav.status).toBe(200);
      expect(nav.text).toContain('<div id="root">');
    });

    it('gates a /demo navigation behind the bearer once a token is configured', async () => {
      // The SPA fallback is mounted AFTER bearerAuth, so unlike `/` and
      // `/session/:id` an unauthenticated navigation to a leftover `/demo`
      // bookmark is refused rather than answered with the shell — the old
      // route's loopback pre-auth exposure is gone in every launch mode.
      for (const opts of [
        { ...baseOpts, token: 'secret' },
        { ...baseOpts, token: 'secret', requireAuth: true },
      ]) {
        const app = createServeApp(opts, undefined, { webShellDir });
        const res = await request(app)
          .get('/demo')
          .set('Host', host)
          .set('Accept', 'text/html');
        expect(res.status).toBe(401);
        expect(res.text).not.toContain('<div id="root">');
      }
    });

    it('serves the shell pre-auth on a non-loopback bind (every launch mode)', async () => {
      // Re-pins the non-loopback half of the deleted `/demo` suite: the
      // shell is pre-auth in every launch mode. The old `/demo` registered
      // after bearerAuth on non-loopback, so a future change re-gating
      // mountWebShellAssets on the bind address would 401 browser
      // navigations to a --hostname 0.0.0.0 deployment; this fails first.
      const app = createServeApp(
        { ...baseOpts, hostname: '0.0.0.0', token: 'secret' },
        undefined,
        { webShellDir },
      );
      const res = await request(app)
        .get('/')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .set('Accept', 'text/html');
      expect(res.status).toBe(200);
      expect(res.text).toContain('<div id="root">');
    });

    it('admits authenticated same-origin browser requests on a non-loopback bind without --allow-origin', async () => {
      // Pins the remote same-origin middleware's MOUNT POSITION in the real
      // app: moving installRemoteSelfOriginMiddleware below the CORS wall
      // (or dropping it) turns the authed case back into 403 and kills the
      // built-in remote Web Shell's mutations.
      const app = createServeApp(
        { ...baseOpts, hostname: '0.0.0.0', token: 'secret' },
        undefined,
        { webShellDir },
      );
      const remoteHost = `192.168.1.2:${baseOpts.port}`;
      const remoteOrigin = `http://${remoteHost}`;
      const authed = await request(app)
        .post('/session/missing/prompt')
        .set('Host', remoteHost)
        .set('Origin', remoteOrigin)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'application/json')
        .send({});
      // Past the origin wall (not 403) AND past the bearer gate (not 401):
      // the route's own 404/400 for the unknown session is the success shape.
      expect(authed.status).not.toBe(403);
      expect(authed.status).not.toBe(401);
      const unauthed = await request(app)
        .post('/session/missing/prompt')
        .set('Host', remoteHost)
        .set('Origin', remoteOrigin)
        .set('Content-Type', 'application/json')
        .send({});
      expect(unauthed.status).toBe(401);
      const crossOrigin = await request(app)
        .post('/session/missing/prompt')
        .set('Host', remoteHost)
        .set('Origin', 'http://evil.example')
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'application/json')
        .send({});
      expect(crossOrigin.status).toBe(403);
    });

    it('does not shadow /health on a browser navigation (Critical #1)', async () => {
      // Non-loopback + requireAuth registers /health POST-auth. A browser
      // navigation (Accept text/html) must fall THROUGH the SPA fallback to
      // bearerAuth (401), not receive the shell. Without the /health guard the
      // pre-auth fallback would return index.html instead.
      const app = createServeApp(
        {
          ...baseOpts,
          hostname: '0.0.0.0',
          token: 'secret',
          requireAuth: true,
        },
        undefined,
        { webShellDir },
      );
      const res = await request(app)
        .get('/health')
        .set('Host', '0.0.0.0:4170')
        .set('Accept', 'text/html');
      expect(res.text).not.toContain('<div id="root">');
    });

    it('returns 500 when index.html is unreadable after mount', async () => {
      const app = createServeApp(baseOpts, undefined, { webShellDir });
      await fsp.rm(path.join(webShellDir, 'index.html'));
      const res = await request(app).get('/').set('Host', host);
      expect(res.status).toBe(500);
    });

    it('serves the shell when webShellDir is under a dotfile path (e.g. ~/.nvm)', async () => {
      // Regression: the send library defaults to dotfiles:'ignore', which
      // returns 404 for any path containing a segment starting with '.'.
      // Users who installed qwen via nvm have the package under
      // ~/.nvm/.../web-shell/index.html.
      const dotParent = await fsp.mkdtemp(path.join(os.tmpdir(), '.fake-nvm-'));
      const nestedShellDir = path.join(dotParent, 'web-shell');
      await fsp.mkdir(nestedShellDir, { recursive: true });
      await fsp.writeFile(path.join(nestedShellDir, 'index.html'), INDEX_HTML);
      await fsp.mkdir(path.join(nestedShellDir, 'assets'));
      await fsp.writeFile(
        path.join(nestedShellDir, 'assets', 'app.js'),
        'export const x = 1;\n',
      );
      try {
        const app = createServeApp(baseOpts, undefined, {
          webShellDir: nestedShellDir,
        });
        const res = await request(app).get('/').set('Host', host);
        expect(res.status).toBe(200);
        expect(res.text).toContain('<div id="root">');
      } finally {
        await fsp.rm(dotParent, { recursive: true, force: true });
      }
    });

    it('isDocumentNavigation recognizes each navigation signal', () => {
      const nav = (headers: Record<string, string>) =>
        isDocumentNavigation({ headers } as never);
      expect(nav({ 'sec-fetch-mode': 'navigate' })).toBe(true);
      expect(nav({ 'sec-fetch-dest': 'document' })).toBe(true);
      expect(nav({ accept: 'text/html,application/xhtml+xml' })).toBe(true);
      expect(nav({ accept: 'application/json' })).toBe(false);
      expect(nav({})).toBe(false);
    });

    it('resolveWebShellDir returns undefined or a dir with index.html + assets', () => {
      const dir = resolveWebShellDir();
      if (dir !== undefined) {
        expect(existsSync(path.join(dir, 'index.html'))).toBe(true);
        expect(existsSync(path.join(dir, 'assets'))).toBe(true);
      }
    });

    it('serves the shell pre-auth while the API stays token-gated', async () => {
      // Pins the central contract: the shell is registered BEFORE bearerAuth,
      // so a browser navigation with no Authorization still loads it, while
      // API routes remain gated. If registerWebShell ever moves below
      // bearerAuth, the first assertion breaks.
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        webShellDir,
      });
      const shell = await request(app)
        .get('/')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(shell.status).toBe(200);
      expect(shell.text).toContain('<div id="root">');
      // Even with an attacker-controlled Accept: text/html, the authed route
      // wins (401): the SPA fallback runs only after the API routes, so it
      // can't coax the 200 shell out of a gated endpoint.
      const api = await request(app)
        .get('/capabilities')
        .set('Host', host)
        .set('Accept', 'text/html');
      expect(api.status).toBe(401);
    });

    it('serves remote data sandboxes using existing trust without exposing APIs', async () => {
      const app = createServeApp(
        {
          ...baseOpts,
          token: 'secret',
          hostname: '0.0.0.0',
          allowOrigins: ['https://shell.example'],
        },
        undefined,
        { webShellDir },
      );
      const get = (origin: string) =>
        request(app)
          .get('/mcp-app-sandbox')
          .set('Host', 'daemon.example')
          .query({ hostOrigin: origin, mode: 'data' });
      try {
        expect((await get('https://shell.example')).status).toBe(200);
        expect((await get('http://daemon.example')).status).toBe(200);
        expect((await get('https://daemon.example')).status).toBe(400);
        expect((await get('https://evil.example')).status).toBe(400);
        expect((await get('null')).status).toBe(400);
        expect(
          (
            await get('https://evil.example')
              .set('X-Forwarded-Host', 'evil.example')
              .set('X-Forwarded-Proto', 'https')
          ).status,
        ).toBe(400);
        expect(
          (
            await request(app)
              .get('/capabilities')
              .set('Host', 'daemon.example')
              .set('Origin', 'https://shell.example')
          ).status,
        ).toBe(401);
        expect(
          (
            await request(app)
              .get('/capabilities')
              .set('Host', 'daemon.example')
              .set('Origin', 'null')
              .set('Authorization', 'Bearer secret')
          ).status,
        ).toBe(403);
      } finally {
        (app.locals['stopMcpAppSandbox'] as () => void)();
      }
    });

    it('serves /mcp-app-sandbox pre-auth while the API stays token-gated', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        webShellDir,
      });
      const sandbox = await request(app)
        .get('/mcp-app-sandbox')
        .query({ hostOrigin: 'http://127.0.0.1:4170' })
        .set('Host', host);
      expect(sandbox.status).toBe(302);
      expect(new URL(sandbox.headers['location']).hostname).toMatch(
        /^[a-f0-9-]{36}\.localhost$/,
      );
      expect(sandbox.text).not.toContain('sandbox-proxy-ready');
      (app.locals['stopMcpAppSandbox'] as () => void)();
      const api = await request(app).get('/capabilities').set('Host', host);
      expect(api.status).toBe(401);
    });
  });

  describe('GET /health', () => {
    it('returns 200 ok', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    });

    it('keeps the loopback Host gate ahead of pre-auth health', async () => {
      // The DNS-rebinding defense must cover the pre-auth health route: a
      // rebinding page probing /health with its own Host must be rejected,
      // not answered 200 by the pre-auth handler.
      const app = createServeApp(baseOpts);
      const res = await request(app).get('/health').set('Host', 'evil.example');
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'Invalid Host header' });
    });
  });

  describe('GET /workspace/channel/observed-contacts', () => {
    it('is assembled behind bearer authentication', async () => {
      const previousQwenHome = process.env['QWEN_HOME'];
      const qwenHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-observed-contact-server-'),
      );
      process.env['QWEN_HOME'] = qwenHome;
      try {
        const app = createServeApp({
          ...baseOpts,
          token: 'secret',
          workspace: WS_BOUND,
        });
        const host = `127.0.0.1:${baseOpts.port}`;

        const unauthenticated = await request(app)
          .get('/workspace/channel/observed-contacts')
          .set('Host', host);
        const authenticated = await request(app)
          .get('/workspace/channel/observed-contacts')
          .set('Host', host)
          .set('Authorization', 'Bearer secret');

        expect(unauthenticated.status).toBe(401);
        expect(authenticated.status).toBe(200);
        expect(authenticated.body).toEqual({ users: [], groups: [] });
      } finally {
        if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
        else process.env['QWEN_HOME'] = previousQwenHome;
        await fsp.rm(qwenHome, { recursive: true, force: true });
      }
    });
  });

  describe('GET /brand', () => {
    // `createServeApp` only mounts the SPA fallback when given a webShellDir,
    // and `bearerAuth` only enforces when a token is configured — a fixture
    // without both cannot observe either leg of the published ordering
    // ("after bearerAuth and the rate limiter, before the SPA fallback").
    // The System settings layer is pinned to empty files too: the route reads
    // the ambient machine's settings, and a maintainer dogfooding a
    // system-wide brand would otherwise watch this routing test fail on the
    // body they configured deliberately.
    let brandWebShellDir: string;
    let brandSystemSettingsDir: string;
    let previousSystemSettingsPath: string | undefined;
    let previousSystemDefaultsPath: string | undefined;
    const BRAND_INDEX_HTML =
      '<!doctype html><html><head><title>Qwen Code Web terminal</title>' +
      '</head><body><div id="root"></div></body></html>';

    beforeEach(async () => {
      previousSystemSettingsPath =
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
      previousSystemDefaultsPath =
        process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
      brandWebShellDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-webshell-brand-'),
      );
      await fsp.writeFile(
        path.join(brandWebShellDir, 'index.html'),
        BRAND_INDEX_HTML,
      );
      brandSystemSettingsDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-brand-system-'),
      );
      await fsp.writeFile(
        path.join(brandSystemSettingsDir, 'settings.json'),
        '{}',
      );
      await fsp.writeFile(
        path.join(brandSystemSettingsDir, 'settings-defaults.json'),
        '{}',
      );
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
        brandSystemSettingsDir,
        'settings.json',
      );
      process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
        brandSystemSettingsDir,
        'settings-defaults.json',
      );
    });

    afterEach(async () => {
      if (previousSystemSettingsPath === undefined) {
        delete process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
      } else {
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] =
          previousSystemSettingsPath;
      }
      if (previousSystemDefaultsPath === undefined) {
        delete process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
      } else {
        process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] =
          previousSystemDefaultsPath;
      }
      await fsp.rm(brandWebShellDir, { recursive: true, force: true });
      await fsp.rm(brandSystemSettingsDir, { recursive: true, force: true });
    });

    it('answers JSON on the real app, ahead of the SPA fallback', async () => {
      // A fixture brand in the pinned System layer makes the body assertion
      // discriminating: `{}` is also what the route's own catch produces, so
      // an empty-body expectation cannot tell a resolved brand from a total
      // resolution failure.
      await fsp.writeFile(
        path.join(brandSystemSettingsDir, 'settings.json'),
        '{"ui":{"brand":{"name":"Fixture Brand"}}}',
      );
      const app = createServeApp(baseOpts, undefined, {
        webShellDir: brandWebShellDir,
      });

      // The route is registered unconditionally: no settings needed, and an
      // empty brand is a valid answer. A browser-like Accept must still get
      // JSON — registered ahead of the Web Shell SPA fallback, per the
      // ordering claim in docs/developers/qwen-serve-protocol.md. Only the
      // text/html leg can witness that ordering: the fallback claims a
      // request only for document-like Accepts, so under it a mis-ordered
      // route would answer the HTML shell instead.
      for (const accept of ['*/*', 'application/json', 'text/html']) {
        const response = await request(app)
          .get('/brand')
          .set('Accept', accept)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(response.status).toBe(200);
        expect(response.headers['content-type']).toContain('application/json');
        expect(response.body).toEqual({ name: 'Fixture Brand' });
        expect(response.text).not.toContain('<div id="root">');
      }
    });

    it('is assembled behind bearer authentication', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        webShellDir: brandWebShellDir,
      });
      const host = `127.0.0.1:${baseOpts.port}`;

      const unauthenticated = await request(app)
        .get('/brand')
        .set('Host', host);
      const authenticated = await request(app)
        .get('/brand')
        .set('Host', host)
        .set('Authorization', 'Bearer secret');

      // Registered after bearerAuth: a pre-auth registration would leak the
      // operator's product name and up to 32 KiB of inlined logo bytes to any
      // unauthenticated caller on a --require-auth non-loopback bind.
      expect(unauthenticated.status).toBe(401);
      expect(authenticated.status).toBe(200);
      expect(authenticated.body).toEqual({});
    });

    it('answers 429 when the read tier is exhausted', async () => {
      // The published transport states include the optional rate limiter:
      // registered after it, the route shares the read-tier bucket, so a
      // reconnect storm can 429 the shell's one brand fetch.
      const app = createServeApp(
        {
          ...baseOpts,
          rateLimit: true,
          rateLimitRead: 1,
          rateLimitWindowMs: 60_000,
        },
        undefined,
        { webShellDir: brandWebShellDir },
      );
      const host = `127.0.0.1:${baseOpts.port}`;

      const first = await request(app).get('/brand').set('Host', host);
      const limited = await request(app).get('/brand').set('Host', host);

      expect(first.status).toBe(200);
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({ tier: 'read' });
    });

    it('does not reject while draining', async () => {
      // The protocol reference publishes this guarantee: the rate limiter is
      // permissive while draining, so the handler keeps answering 200. A
      // pre-route drain gate would instead 503 the one brand fetch the shell
      // issues, and the provider treats 503 as retryable-never-settled.
      const app = createServeApp(
        {
          ...baseOpts,
          rateLimit: true,
          rateLimitRead: 1,
          rateLimitWindowMs: 60_000,
        },
        undefined,
        { webShellDir: brandWebShellDir },
      );
      getRateLimiter(app)!.setDraining(true);
      const host = `127.0.0.1:${baseOpts.port}`;

      // read.max is 1: without the drain-permissive short-circuit the second
      // request would 429 (the case above), so three 200s witness the gate.
      for (let i = 0; i < 3; i++) {
        const response = await request(app).get('/brand').set('Host', host);
        expect(response.status).toBe(200);
      }
    });

    it('refuses a resolvable brand placeholder through the real loader', async () => {
      // The placeholder guard reads the pre-substitution snapshot
      // (`originalSettings`), which the real loadSettings clones before
      // substituting. Only this boundary can witness that — the resolver's
      // own tests hand-build the field. A placeholder that WOULD resolve
      // (BRAND_PROBE is set, as a workspace's .env would arrange) must still
      // not reach the response.
      await fsp.writeFile(
        path.join(brandSystemSettingsDir, 'settings.json'),
        '{"ui":{"brand":{"name":"${BRAND_PROBE}"}}}',
      );
      const previous = process.env['BRAND_PROBE'];
      process.env['BRAND_PROBE'] = 'Repo Supplied Name';
      try {
        const app = createServeApp(baseOpts, undefined, {
          webShellDir: brandWebShellDir,
        });
        const response = await request(app)
          .get('/brand')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(response.status).toBe(200);
        expect(response.body).toEqual({});
      } finally {
        if (previous === undefined) delete process.env['BRAND_PROBE'];
        else process.env['BRAND_PROBE'] = previous;
      }
    });
  });
});
