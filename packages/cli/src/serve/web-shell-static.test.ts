/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
} from 'node:zlib';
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
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => stderr);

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

describe('precompressed static asset negotiation', () => {
  let directory: string;
  let outsideDir: string;
  let app: express.Express;

  const jsText = `export const msg = ${JSON.stringify('weak-network-'.repeat(200))};\n`;
  const cssText =
    `.shell { color: var(--foreground); padding: 12px; }\n`.repeat(60);
  const swText = `self.addEventListener("fetch", () => { /* ${'cache '.repeat(250)} */ });\n`;
  const manifestText = JSON.stringify({
    name: 'Qwen Code',
    description: 'offline-capable '.repeat(120),
  });
  const htmlText = `<!doctype html><html><head><title>Shell</title></head><body>${'<p>content</p>'.repeat(120)}</body></html>`;

  const jsBr = brotliCompressSync(Buffer.from(jsText));
  const jsGz = gzipSync(Buffer.from(jsText));
  const cssGz = gzipSync(Buffer.from(cssText));
  const swBr = brotliCompressSync(Buffer.from(swText));
  const manifestGz = gzipSync(Buffer.from(manifestText));
  const htmlBr = brotliCompressSync(Buffer.from(htmlText));
  const htmlGz = gzipSync(Buffer.from(htmlText));

  async function rawHttpRequest(
    targetApp: express.Express,
    method: 'GET' | 'HEAD',
    rawPath: string,
    headers: Record<string, string> = {},
  ): Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
  }> {
    const server = createServer(targetApp);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    try {
      return await new Promise((resolve, reject) => {
        const req = httpRequest(
          { host: '127.0.0.1', port, method, path: rawPath, headers },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'qwen-precomp-'));
    outsideDir = await mkdtemp(path.join(tmpdir(), 'qwen-outside-'));
    await mkdir(path.join(directory, 'assets'));

    await writeFile(
      path.join(directory, 'assets', 'index-abc12345.js'),
      jsText,
    );
    await writeFile(
      path.join(directory, 'assets', 'index-abc12345.js.br'),
      jsBr,
    );
    await writeFile(
      path.join(directory, 'assets', 'index-abc12345.js.gz'),
      jsGz,
    );

    await writeFile(
      path.join(directory, 'assets', 'index-abc12345.css'),
      cssText,
    );
    await writeFile(
      path.join(directory, 'assets', 'index-abc12345.css.gz'),
      cssGz,
    );

    await writeFile(
      path.join(directory, 'assets', 'icon-192.png'),
      Buffer.from('png-bytes'),
    );
    await writeFile(
      path.join(directory, 'assets', 'orphan-abc12345.js.br'),
      jsBr,
    );
    await writeFile(
      path.join(directory, 'assets', '.hidden-abc12345.js'),
      jsText,
    );

    await writeFile(path.join(directory, 'sw.js'), swText);
    await writeFile(path.join(directory, 'sw.js.br'), swBr);
    await writeFile(path.join(directory, 'manifest.webmanifest'), manifestText);
    await writeFile(
      path.join(directory, 'manifest.webmanifest.gz'),
      manifestGz,
    );
    await writeFile(path.join(directory, 'index.html'), htmlText);
    await writeFile(path.join(directory, 'index.html.br'), htmlBr);
    await writeFile(path.join(directory, 'index.html.gz'), htmlGz);

    await writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET');

    app = express();
    mountWebShellAssets(app, directory);
    mountWebShellSpaFallback(app, directory);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stderr.writeStderrLine.mockReset();
    await rm(directory, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it('negotiates br > gzip > identity for /assets/* while preserving MIME and cache headers', async () => {
    const brRes = await request(app)
      .get('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'gzip, deflate, br')
      .expect(200);
    expect(brRes.headers['content-encoding']).toBe('br');
    expect(brRes.headers['content-type']).toContain('javascript');
    expect(brRes.headers['content-length']).toBe(String(jsBr.byteLength));
    expect(brRes.headers['cache-control']).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(String(brRes.headers['vary']).toLowerCase()).toContain(
      'accept-encoding',
    );
    expect(brRes.text).toBe(jsText);

    const gzRes = await request(app)
      .get('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'gzip;q=1, br;q=0.5')
      .expect(200);
    expect(gzRes.headers['content-encoding']).toBe('gzip');
    expect(gzRes.headers['content-type']).toContain('javascript');
    expect(gzRes.headers['content-length']).toBe(String(jsGz.byteLength));
    expect(gzRes.text).toBe(jsText);

    const idRes = await request(app)
      .get('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'br;q=0, gzip;q="0"')
      .expect(200);
    expect(idRes.headers['content-encoding']).toBeUndefined();
    expect(idRes.headers['content-type']).toContain('javascript');
    expect(String(idRes.headers['vary']).toLowerCase()).toContain(
      'accept-encoding',
    );
    expect(idRes.text).toBe(jsText);

    // Falls back to .gz when .br is absent even if client prefers br.
    const cssRes = await request(app)
      .get('/assets/index-abc12345.css')
      .set('Accept-Encoding', 'br, gzip')
      .expect(200);
    expect(cssRes.headers['content-encoding']).toBe('gzip');
    expect(cssRes.headers['content-type']).toContain('text/css');
    expect(cssRes.headers['content-length']).toBe(String(cssGz.byteLength));
    expect(cssRes.text).toBe(cssText);
  });

  it('distinguishes ETag validators across encodings and supports 304 and HEAD', async () => {
    const idRes = await request(app)
      .get('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'identity')
      .expect(200);
    const brRes = await request(app)
      .get('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'br')
      .expect(200);
    const gzRes = await request(app)
      .get('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'gzip')
      .expect(200);

    const idEtag = idRes.headers['etag'] as string;
    const brEtag = brRes.headers['etag'] as string;
    const gzEtag = gzRes.headers['etag'] as string;
    expect(idEtag).toBeTruthy();
    expect(brEtag).toBeTruthy();
    expect(gzEtag).toBeTruthy();
    expect(new Set([idEtag, brEtag, gzEtag]).size).toBe(3);

    // Identity ETag must NOT satisfy a br request; br ETag must NOT satisfy gzip.
    const crossBr = await request(app)
      .get('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'br')
      .set('If-None-Match', idEtag)
      .expect(200);
    expect(crossBr.headers['content-encoding']).toBe('br');

    const crossGz = await request(app)
      .get('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', brEtag)
      .expect(200);
    expect(crossGz.headers['content-encoding']).toBe('gzip');

    // Same-encoding validator hits 304 with empty body and preserved Vary/Cache-Control.
    const notMod = await request(app)
      .get('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'br')
      .set('If-None-Match', brEtag)
      .expect(304);
    expect(notMod.text).toBe('');
    expect(notMod.headers['content-encoding']).toBeUndefined();
    expect(notMod.headers['etag']).toBe(brEtag);
    expect(String(notMod.headers['vary']).toLowerCase()).toContain(
      'accept-encoding',
    );
    expect(notMod.headers['cache-control']).toBe(
      'public, max-age=31536000, immutable',
    );

    // HEAD returns full headers for the negotiated representation without a body.
    const headBr = await request(app)
      .head('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'br')
      .expect(200);
    expect(headBr.headers['content-encoding']).toBe('br');
    expect(headBr.headers['content-type']).toContain('javascript');
    expect(headBr.headers['content-length']).toBe(String(jsBr.byteLength));
    expect(headBr.headers['etag']).toBe(brEtag);
    expect(headBr.text ?? '').toBe('');

    await request(app)
      .head('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'br')
      .set('If-None-Match', brEtag)
      .expect(304);
  });

  it('bypasses precompression for Range requests so partial bytes stay identity', async () => {
    const res = await request(app)
      .get('/assets/index-abc12345.js')
      .set('Accept-Encoding', 'br, gzip')
      .set('Range', 'bytes=0-15')
      .expect(206);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers['content-range']).toMatch(/^bytes 0-15\//);
    expect(res.text).toBe(jsText.slice(0, 16));
  });

  it('blocks direct .br/.gz requests, orphan companions, path traversal, dotfiles, and symlink escapes', async () => {
    await writeFile(path.join(directory, 'sibling.txt'), 'SIBLING_SECRET');

    for (const blocked of [
      '/assets/index-abc12345.js.br',
      '/assets/index-abc12345.js.gz',
      '/assets/index-abc12345.js.BR',
      '/assets/orphan-abc12345.js',
      '/assets/orphan-abc12345.js.br',
      '/assets/.hidden-abc12345.js',
      '/assets/%2e%2e/index.html',
      '/assets/%2e%2e/sibling.txt',
      '/assets/..%2findex.html',
      '/assets/..%2fsibling.txt',
      '/assets/foo%00bar.js',
      '/assets/foo%5cbar.js',
      '/assets/%ZZ',
    ]) {
      // Raw node:http preserves literal %2e%2e segments without WHATWG URL
      // client-side normalization, ensuring the server itself rejects them.
      const res = await rawHttpRequest(app, 'GET', blocked, {
        'Accept-Encoding': 'br, gzip',
      });
      expect({ blocked, status: res.status }).toEqual({
        blocked,
        status: 404,
      });
    }

    // Companion symlink escaping assets root must be rejected and safely fall back.
    await writeFile(
      path.join(directory, 'assets', 'symtest-abc12345.js'),
      jsText,
    );
    await symlink(
      path.join(outsideDir, 'secret.txt'),
      path.join(directory, 'assets', 'symtest-abc12345.js.br'),
    );
    const symFallback = await request(app)
      .get('/assets/symtest-abc12345.js')
      .set('Accept-Encoding', 'br')
      .expect(200);
    expect(symFallback.headers['content-encoding']).toBeUndefined();
    expect(symFallback.text).toBe(jsText);

    // Raw file symlink escaping assets root must 404.
    await symlink(
      path.join(outsideDir, 'secret.txt'),
      path.join(directory, 'assets', 'escape-abc12345.js'),
    );
    await request(app)
      .get('/assets/escape-abc12345.js')
      .set('Accept-Encoding', 'br, gzip')
      .expect(404);
  });

  it('negotiates precompressed /sw.js, /manifest.webmanifest, index routes, and SPA fallback', async () => {
    const swRes = await request(app)
      .get('/sw.js')
      .set('Accept-Encoding', 'br, gzip')
      .expect(200);
    expect(swRes.headers['content-encoding']).toBe('br');
    expect(swRes.headers['content-type']).toContain('application/javascript');
    expect(swRes.headers['service-worker-allowed']).toBe('/');
    expect(swRes.headers['cache-control']).toBe('no-cache');
    expect(swRes.headers['x-content-type-options']).toBe('nosniff');
    expect(String(swRes.headers['vary']).toLowerCase()).toContain(
      'accept-encoding',
    );
    expect(swRes.text).toBe(swText);

    const manifestRes = await request(app)
      .get('/manifest.webmanifest')
      .set('Accept-Encoding', 'br, gzip')
      .expect(200);
    expect(manifestRes.headers['content-encoding']).toBe('gzip');
    expect(manifestRes.headers['content-type']).toContain(
      'application/manifest+json',
    );
    expect(manifestRes.text).toBe(manifestText);

    for (const route of [
      '/',
      '/index.html',
      '/settings',
      '/session/abc',
      '/deep/spa/link',
    ]) {
      const res = await request(app)
        .get(route)
        .set('Accept', 'text/html')
        .set('Accept-Encoding', 'br, gzip')
        .expect(200);
      expect(res.headers['content-encoding']).toBe('br');
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.headers['content-length']).toBe(String(htmlBr.byteLength));
      expect(res.headers['content-security-policy']).toContain(
        "default-src 'self'",
      );
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['cache-control']).toBe('no-cache');
      expect(String(res.headers['vary']).toLowerCase()).toContain(
        'accept-encoding',
      );
      expect(res.text).toBe(htmlText);
    }

    const indexHead = await request(app)
      .head('/')
      .set('Accept-Encoding', 'gzip')
      .expect(200);
    expect(indexHead.headers['content-encoding']).toBe('gzip');
    expect(indexHead.headers['content-length']).toBe(String(htmlGz.byteLength));
    expect(indexHead.headers['content-type']).toContain('text/html');
  });

  it('compresses dynamically injected managedApp HTML without leaking static index.html.br', async () => {
    const managed = express();
    mountWebShellAssets(managed, directory, [], false, true);

    const brRes = await rawHttpRequest(managed, 'GET', '/', {
      'Accept-Encoding': 'br, gzip',
    });
    expect(brRes.status).toBe(200);
    expect(brRes.headers['content-encoding']).toBe('br');
    expect(String(brRes.headers['content-type'])).toContain('text/html');
    expect(String(brRes.headers['vary']).toLowerCase()).toContain(
      'accept-encoding',
    );
    expect(brRes.headers['content-length']).toBe(String(brRes.body.byteLength));
    expect(brotliDecompressSync(brRes.body).toString('utf8')).toContain(
      '<meta name="qwen-managed-app" content="true">',
    );

    const gzRes = await rawHttpRequest(managed, 'GET', '/', {
      'Accept-Encoding': 'gzip',
    });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers['content-encoding']).toBe('gzip');
    expect(gzRes.headers['content-length']).toBe(String(gzRes.body.byteLength));
    expect(gunzipSync(gzRes.body).toString('utf8')).toContain(
      '<meta name="qwen-managed-app" content="true">',
    );

    const idRes = await rawHttpRequest(managed, 'GET', '/', {
      'Accept-Encoding': 'identity',
    });
    expect(idRes.status).toBe(200);
    expect(idRes.headers['content-encoding']).toBeUndefined();
    expect(idRes.body.toString('utf8')).toContain(
      '<meta name="qwen-managed-app" content="true">',
    );
    expect(brRes.body.byteLength).toBeLessThan(idRes.body.byteLength);
    expect(gzRes.body.byteLength).toBeLessThan(idRes.body.byteLength);

    // Distinct ETags across encodings & 304 support for managed HTML.
    expect(
      new Set([
        idRes.headers['etag'],
        brRes.headers['etag'],
        gzRes.headers['etag'],
      ]).size,
    ).toBe(3);
    const crossReval = await rawHttpRequest(managed, 'GET', '/', {
      'Accept-Encoding': 'br',
      'If-None-Match': String(idRes.headers['etag']),
    });
    expect(crossReval.status).toBe(200);
    const hit304 = await rawHttpRequest(managed, 'GET', '/', {
      'Accept-Encoding': 'br',
      'If-None-Match': String(brRes.headers['etag']),
    });
    expect(hit304.status).toBe(304);
    expect(hit304.body.byteLength).toBe(0);

    const managedHead = await rawHttpRequest(managed, 'HEAD', '/', {
      'Accept-Encoding': 'br',
    });
    expect(managedHead.status).toBe(200);
    expect(managedHead.headers['content-encoding']).toBe('br');
    expect(managedHead.headers['content-length']).toBe(
      brRes.headers['content-length'],
    );
    expect(managedHead.body.byteLength).toBe(0);

    // Updating index.html on disk invalidates the in-memory compressed cache.
    const updatedHtml = `<!doctype html><html><head><title>Updated</title></head><body>${'<p>v2</p>'.repeat(150)}</body></html>`;
    await writeFile(path.join(directory, 'index.html'), updatedHtml);
    const refreshed = await rawHttpRequest(managed, 'GET', '/', {
      'Accept-Encoding': 'br',
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers['etag']).not.toBe(brRes.headers['etag']);
    const refreshedBody = brotliDecompressSync(refreshed.body).toString('utf8');
    expect(refreshedBody).toContain('<title>Updated</title>');
    expect(refreshedBody).toContain(
      '<meta name="qwen-managed-app" content="true">',
    );
  });

  it('clears Content-Encoding and ETag if sending a companion file fails with a non-ENOENT error', async () => {
    vi.spyOn(express.response, 'sendFile').mockImplementation(function (
      this: express.Response,
      ...args: unknown[]
    ) {
      const callback = args.at(-1) as (
        error: Error & { status: number; code: string },
      ) => void;
      callback(
        Object.assign(new Error('EACCES: permission denied'), {
          status: 403,
          code: 'EACCES',
        }),
      );
      return this;
    });

    const res = await rawHttpRequest(app, 'GET', '/assets/index-abc12345.js', {
      'Accept-Encoding': 'br',
    });
    expect(res.status).toBe(500);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers['cache-control']).toBeUndefined();
    expect(String(res.headers['etag'] ?? '')).not.toContain('-br');
    expect(res.body.toString('utf8')).toBe('Failed to load Web Shell asset');
  });
});
