/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mountWebShellAssets,
  mountWebShellSpaFallback,
  buildWebShellCsp,
  buildWebShellPermissionsPolicy,
  preferredStaticEncodings,
  remoteDaemonConnectOrigins,
  requestedDaemonParam,
  requestedFanoutParams,
} from './web-shell-static.js';

const stderr = vi.hoisted(() => ({ writeStderrLine: vi.fn() }));
vi.mock('./support/utils/stdioHelpers.js', () => stderr);

describe('Web Shell sandbox framing', () => {
  it('allows live previews and PDF blobs while retaining shell isolation', () => {
    const csp = buildWebShellCsp();
    expect(csp).toContain('frame-src http: https: blob:;');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("media-src 'self' data: blob:");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain(
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data:;",
    );
    expect(csp).toContain("style-src 'self' 'unsafe-inline' data:;");
    expect(csp).toContain(
      "connect-src 'self' https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer/ https://unpkg.com/@qwen-code/",
    );
    expect(csp).not.toContain('frame-src *');
  });

  it('retains the explicit embedding ancestor allowlist', () => {
    const csp = buildWebShellCsp(['chrome-extension://test-extension']);
    expect(csp).toContain('frame-ancestors chrome-extension://test-extension');
    expect(csp).toContain('frame-src http: https: blob:;');
  });

  it('keeps camera, microphone, and geolocation host-blocked', () => {
    const policy = buildWebShellPermissionsPolicy();
    expect(policy).toContain('camera=()');
    expect(policy).toContain('microphone=(self)');
    expect(policy).toContain('geolocation=()');
    expect(policy).toContain('payment=()');
    expect(policy).toContain('clipboard-write=(self)');
    expect(policy).not.toContain('localhost');
  });

  it('adds only a validated remote daemon to connect-src', () => {
    expect(
      remoteDaemonConnectOrigins('https://daemon.example.com:4170'),
    ).toEqual([
      'https://daemon.example.com:4170',
      'wss://daemon.example.com:4170',
    ]);
    expect(remoteDaemonConnectOrigins('http://127.0.0.1:4271')).toEqual([
      'http://127.0.0.1:4271',
      'ws://127.0.0.1:4271',
    ]);
    expect(remoteDaemonConnectOrigins('http://daemon.example.com')).toEqual([
      'http://daemon.example.com',
      'ws://daemon.example.com',
    ]);
    expect(
      remoteDaemonConnectOrigins('https://daemon.example.com/path'),
    ).toEqual([]);

    // The parameter is read with the client's parser, so a repeated
    // `?daemon=` is first-value-wins on both sides and the header allows the
    // value the client will actually connect to.
    expect(
      requestedDaemonParam(
        '/?daemon=https%3A%2F%2Fdaemon.example.com%3A4170&daemon=https%3A%2F%2Fother.example',
      ),
    ).toBe('https://daemon.example.com:4170');
    expect(
      remoteDaemonConnectOrigins(
        requestedDaemonParam(
          '/?daemon=https%3A%2F%2Fdaemon.example.com%3A4170&daemon=https%3A%2F%2Fother.example',
        ),
      ),
    ).toEqual([
      'https://daemon.example.com:4170',
      'wss://daemon.example.com:4170',
    ]);
    expect(
      remoteDaemonConnectOrigins(
        requestedDaemonParam('/?daemon=file%3A%2F%2F%2Ftmp%2Fdaemon'),
      ),
    ).toEqual([]);
    expect(remoteDaemonConnectOrigins(requestedDaemonParam('/'))).toEqual([]);
    expect(
      buildWebShellCsp(
        [],
        remoteDaemonConnectOrigins(
          requestedDaemonParam(
            '/?daemon=https%3A%2F%2Fdaemon.example.com%3A4170&daemon=https%3A%2F%2Fother.example',
          ),
        ),
      ),
    ).toContain(
      "connect-src 'self' https://daemon.example.com:4170 wss://daemon.example.com:4170",
    );

    expect(remoteDaemonConnectOrigins('http://evil.example%3Bsandbox')).toEqual(
      [],
    );
    // A bracketed IPv6 host is not a valid CSP host-source, so it is never
    // emitted; a page served from that origin is covered by 'self'.
    expect(remoteDaemonConnectOrigins('https://[::1]:4170')).toEqual([]);
    expect(
      buildWebShellCsp(
        [],
        remoteDaemonConnectOrigins('http://evil.example;sandbox'),
      ),
    ).toBe(buildWebShellCsp());

    const csp = buildWebShellCsp(
      [],
      remoteDaemonConnectOrigins('https://daemon.example.com:4170'),
    );
    expect(csp).toContain(
      "connect-src 'self' https://daemon.example.com:4170 wss://daemon.example.com:4170",
    );
  });

  it('widens connect-src for every validated repeated fanout param', () => {
    // Multi-daemon (#13727): the page connects to the `daemon` host plus
    // every `fanout` host at once; each value passes the same validation as
    // `daemon` and repeats dedupe.
    const url =
      '/?daemon=https%3A%2F%2Ffocus.example.com' +
      '&fanout=https%3A%2F%2Falpha.example.com%3A4170' +
      '&fanout=http%3A%2F%2F10.0.0.2%3A4170' +
      '&fanout=https%3A%2F%2Falpha.example.com%3A4170' +
      '&fanout=https%3A%2F%2Fdaemon.example.com%2Fpath' +
      '&fanout=file%3A%2F%2F%2Ftmp';
    expect(requestedFanoutParams(url)).toEqual([
      'https://alpha.example.com:4170',
      'http://10.0.0.2:4170',
      'https://daemon.example.com/path',
      'file:///tmp',
    ]);
    const origins = [
      ...remoteDaemonConnectOrigins(requestedDaemonParam(url)),
      ...requestedFanoutParams(url).flatMap(remoteDaemonConnectOrigins),
    ];
    expect(origins).toEqual([
      'https://focus.example.com',
      'wss://focus.example.com',
      'https://alpha.example.com:4170',
      'wss://alpha.example.com:4170',
      'http://10.0.0.2:4170',
      'ws://10.0.0.2:4170',
    ]);
    const csp = buildWebShellCsp([], origins);
    expect(csp).toContain('https://focus.example.com');
    expect(csp).toContain('https://alpha.example.com:4170');
    expect(csp).toContain('ws://10.0.0.2:4170');
    expect(csp).not.toContain('daemon.example.com');
    expect(requestedFanoutParams('/')).toEqual([]);
  });

  it('never widens connect-src for a key the client parser does not report', () => {
    // `requestedDaemonParam` must agree with the client's
    // `URLSearchParams.get('daemon')` on every shape, so the emitted header can
    // never depend on how Express was configured to parse queries. The
    // bracketed rows are the ones that diverged under the old `req.query` read
    // *when the parser is qs* (`'extended'`): qs folds them into a `daemon`
    // array the client never sees. Under the shipped default (`'simple'`, Node
    // `querystring`, Express 5 — nothing in this repo sets it) they do not
    // diverge, because `req.query.daemon` is simply absent. So this table pins
    // parser-independence, not a defect in the shipped configuration;
    // `server.test.ts` drives the same shapes through a real app forced to
    // `'extended'`.
    //
    // `expected` is what the client resolves for the same URL, re-derived from
    // `URLSearchParams` below rather than trusted from this table, so the client
    // stays the oracle.
    const shapes: ReadonlyArray<{ url: string; expected: string | null }> = [
      // qs: { daemon: ['…4182', '…4181'] } → the old read granted 4182, but
      // the client connects to 4181, so its own target was CSP-blocked.
      {
        url: '/?daemon[]=http%3A%2F%2Flocalhost%3A4182&daemon=http%3A%2F%2Flocalhost%3A4181',
        expected: 'http://localhost:4181',
      },
      { url: '/?daemon[]=http%3A%2F%2Flocalhost%3A4182', expected: null },
      { url: '/?daemon[0]=http%3A%2F%2Flocalhost%3A4182', expected: null },
      {
        url: '/?daemon[0]=http%3A%2F%2Flocalhost%3A4182&daemon[1]=http%3A%2F%2Flocalhost%3A4183',
        expected: null,
      },
      // A plain repeated parameter is first-value-wins on both sides.
      {
        url: '/?daemon=http%3A%2F%2Fa&daemon=http%3A%2F%2Fb',
        expected: 'http://a',
      },
      { url: '/', expected: null },
    ];
    for (const { url, expected } of shapes) {
      expect(requestedDaemonParam(url)).toBe(expected);
      // The client's own parse of the same URL is the oracle.
      expect(
        new URL(`http://127.0.0.1:4170${url}`).searchParams.get('daemon'),
      ).toBe(expected);
      const csp = buildWebShellCsp(
        [],
        remoteDaemonConnectOrigins(requestedDaemonParam(url)),
      );
      if (expected === null) {
        expect(csp).toBe(buildWebShellCsp());
      } else {
        expect(csp).toContain(`connect-src 'self' ${expected}`);
      }
    }
    // The one shape that both granted and blocked the wrong origin: the
    // foreign origin must not appear, and the client's own target must.
    const mixed = buildWebShellCsp(
      [],
      remoteDaemonConnectOrigins(
        requestedDaemonParam(
          '/?daemon[]=http%3A%2F%2Flocalhost%3A4182&daemon=http%3A%2F%2Flocalhost%3A4181',
        ),
      ),
    );
    expect(mixed).not.toContain('4182');
    expect(mixed).toContain(
      "connect-src 'self' http://localhost:4181 ws://localhost:4181",
    );
  });
});

describe('public PWA HTTP routes', () => {
  let directory: string;
  let app: express.Express;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'qwen-pwa-'));
    await mkdir(path.join(directory, 'assets'));
    await writeFile(
      path.join(directory, 'manifest.webmanifest'),
      '{"name":"Qwen Code"}',
    );
    await writeFile(
      path.join(directory, 'sw.js'),
      'self.addEventListener("fetch", () => {});',
    );
    await writeFile(
      path.join(directory, 'assets', 'index-abc12345.js'),
      'export {};',
    );
    await writeFile(path.join(directory, 'assets', 'icon-192.png'), 'icon');
    await writeFile(path.join(directory, 'assets', 'icon.svg'), '<svg/>');
    await writeFile(path.join(directory, 'assets', 'future-config.json'), '{}');
    await writeFile(
      path.join(directory, 'index.html'),
      '<!doctype html><title>Shell</title>',
    );
    app = express();
    mountWebShellAssets(app, directory);
    app.use((_req, res) => {
      res.status(401).send('Unauthorized');
    });
    app.use(
      (
        _err: Error,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res.status(500).send('Error');
      },
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stderr.writeStderrLine.mockReset();
    await rm(directory, { recursive: true, force: true });
  });

  it('adds the Managed marker only to Managed HTML and excludes remote daemon origins', async () => {
    await writeFile(
      path.join(directory, 'index.html'),
      '<html><head><title>Shell</title></head><body>app</body></html>',
    );
    const managed = express();
    mountWebShellAssets(managed, directory, [], false, true);
    mountWebShellSpaFallback(managed, directory, [], false, true);
    const response = await request(managed)
      .get('/?daemon=https://attacker.example&fanout=https://other.example')
      .expect(200);
    expect(response.text).toContain(
      '<meta name="qwen-managed-app" content="true">',
    );
    expect(response.text).not.toContain('qwen-local-team');
    const team = express();
    mountWebShellAssets(team, directory, [], false, 'team');
    const page = await request(team).get('/').expect(200);
    expect(page.text).toContain('qwen-local-team');
    expect(page.text).toContain('qwen-managed-app');
    expect(page.headers['etag']).not.toBe(response.headers['etag']);
    expect(response.headers['cache-control']).toBe('no-cache');
    expect(response.headers['content-security-policy']).not.toContain(
      'attacker.example',
    );
    expect(response.headers['content-security-policy']).not.toContain(
      'other.example',
    );
    const deepLink = await request(managed)
      .get('/nested-view?daemon=https://attacker.example')
      .set('Accept', 'text/html')
      .expect(200);
    expect(deepLink.text).toContain(
      '<meta name="qwen-managed-app" content="true">',
    );
    expect(deepLink.headers['content-security-policy']).not.toContain(
      'attacker.example',
    );
    const ordinary = await request(app).get('/').expect(200);
    expect(ordinary.text).not.toContain('qwen-managed-app');
  });

  it.each([false, true])(
    'limits desktop relay CSP to the opt-in endpoint (enabled=%s)',
    async (enabled) => {
      const shell = express();
      mountWebShellAssets(shell, directory, [], enabled);
      mountWebShellSpaFallback(shell, directory, [], enabled);
      for (const route of ['/', '/session/test', '/unknown-page']) {
        const response = await request(shell)
          .get(route)
          .set('Accept', 'text/html')
          .expect(200);
        const directives =
          response.headers['content-security-policy'].split('; ');
        expect(
          directives.find((directive: string) =>
            directive.startsWith('connect-src '),
          ),
        ).toBe(
          enabled
            ? "connect-src 'self' http://127.0.0.1:47821 https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer/ https://unpkg.com/@qwen-code/"
            : "connect-src 'self' https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer/ https://unpkg.com/@qwen-code/",
        );
      }
    },
  );

  it.each(['/manifest.webmanifest', '/MANIFEST.WEBMANIFEST/'])(
    'serves %s without a token and permits revalidation',
    async (url) => {
      const response = await request(app).get(url).expect(200);
      expect(response.headers['content-type']).toContain(
        'application/manifest+json',
      );
      expect(JSON.parse(response.text)).toEqual({ name: 'Qwen Code' });
      expect(response.headers['cache-control']).toBe('no-cache');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      await request(app).head(url).expect(200);
      await request(app)
        .get(url)
        .set('If-None-Match', response.headers['etag'])
        .expect(304);
    },
  );

  it('serves a root worker with the correct type and scope', async () => {
    const response = await request(app).get('/sw.js').expect(200);
    expect(response.headers['content-type']).toContain(
      'application/javascript',
    );
    expect(response.headers['service-worker-allowed']).toBe('/');
    expect(response.headers['cache-control']).toBe('no-cache');
    expect(response.text).toContain('addEventListener');
  });

  it('revalidates unhashed icons but keeps hashed build assets immutable', async () => {
    expect(
      (await request(app).get('/assets/icon.svg').expect(200)).headers[
        'cache-control'
      ],
    ).toBe('no-cache');
    expect(
      (await request(app).get('/assets/icon-192.png').expect(200)).headers[
        'cache-control'
      ],
    ).toBe('no-cache');
    expect(
      (await request(app).get('/assets/index-abc12345.js').expect(200)).headers[
        'cache-control'
      ],
    ).toContain('immutable');
    expect(
      (await request(app).get('/assets/future-config.json').expect(200))
        .headers['cache-control'],
    ).toBe('no-cache');
  });

  it.each(['/sw.js', '/manifest.webmanifest'])(
    'returns 404, not HTML or a catch-all 500, when %s is absent',
    async (url) => {
      await rm(path.join(directory, url.slice(1)));
      const response = await request(app).get(url).expect(404);
      expect(response.headers['content-type']).toContain('text/plain');
      expect(response.text).toBe('Not found');
    },
  );

  it('logs a route-specific error when a PWA file cannot be read', async () => {
    vi.spyOn(express.response, 'sendFile').mockImplementation(function (
      this: express.Response,
      ...args: unknown[]
    ) {
      const callback = args.at(-1) as (
        error: Error & { status: number },
      ) => void;
      callback(
        Object.assign(new Error('EACCES: permission denied'), { status: 403 }),
      );
      return this;
    });

    await request(app)
      .get('/sw.js')
      .expect(500, 'Failed to load Web Shell asset');
    expect(stderr.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('/sw.js'),
    );
    expect(stderr.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('EACCES: permission denied'),
    );
  });

  it.each([
    '/plugins',
    '/channels',
    '/live',
    '/scheduled-tasks',
    '/pr-watches',
    '/event-inbox',
    '/goals',
    '/artifacts',
    '/settings',
  ])(
    'serves public document %s but leaves API requests protected',
    async (route) => {
      await request(app)
        .get(route)
        .set('Accept', 'text/html')
        .expect(200)
        .expect(/<title>Shell/);
      await request(app)
        .head(`${route}/`)
        .set('Accept', 'text/html')
        .expect(200);
      await request(app)
        .get(route)
        .set('Accept', 'application/json')
        .expect(401);
      await request(app).post(route).set('Accept', 'text/html').expect(401);
      await request(app)
        .get(`${route}/data`)
        .set('Accept', 'text/html')
        .expect(401);
    },
  );

  it('retains authentication for API requests and writes', async () => {
    await request(app)
      .get('/index.html')
      .expect(200)
      .expect(/<title>Shell/);
    await request(app).post('/index.html').expect(401);
    await request(app).get('/capabilities').expect(401);
    await request(app).post('/sw.js').expect(401);
    await request(app).post('/manifest.webmanifest').expect(401);
    await request(app).get('/sw.js/extra').expect(401);
  });
});

describe('preferredStaticEncodings', () => {
  it.each([
    ['br', ['br']],
    ['BR', ['br']],
    ['gzip', ['gzip']],
    ['GZIP', ['gzip']],
    ['gzip, deflate, br', ['br', 'gzip']],
    ['deflate, gzip;q=0.8, br;q=0.8', ['br', 'gzip']],
    ['gzip;q=1.0, br;q=0.5', ['gzip', 'br']],
    ['br;q=0.4, gzip;q=0.9', ['gzip', 'br']],
    ['br;q=0, gzip', ['gzip']],
    ['br;q=0.0, gzip;q="0"', []],
    ['br;q=0.000, gzip; q=0.000', []],
    ['br, br;q=0', []],
    ['br;q=0, *', ['gzip']],
    ['*', ['br', 'gzip']],
    ['*;q=0', []],
    ['*;q=0, gzip;q=0.5', ['gzip']],
    ['gzip;q=0.8, *;q=0.5', ['gzip', 'br']],
    ['identity;q=1, br;q=0.5, gzip;q=0.8', []],
    ['identity;q=0.5, br;q=0.8, gzip;q=0.4', ['br']],
    ['identity;q=1, br;q=1', ['br']],
    ['br;q=invalid, gzip;q=0.5', ['gzip']],
    ['br;q=0;q=1, gzip;q=0.5', ['gzip']],
    ['br;q=2, gzip;q=-0.1', []],
    ['', []],
    ['deflate', []],
    ['identity', []],
  ])('Accept-Encoding %j -> %j', (header, expected) => {
    expect(preferredStaticEncodings(header)).toEqual(expected);
  });

  it('handles array and missing headers safely', () => {
    expect(preferredStaticEncodings(undefined)).toEqual([]);
    expect(preferredStaticEncodings(['gzip;q=0.5', 'br;q=0.9'])).toEqual([
      'br',
      'gzip',
    ]);
  });
});
