/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
} from './web-shell-static.js';
import { rawHttpRequest } from './web-shell-static-test-helpers.js';

const stderr = vi.hoisted(() => ({ writeStderrLine: vi.fn() }));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => stderr);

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

  it('blocks direct .br/.gz requests, orphan companions, path traversal, dotfiles, and symlink companions', async () => {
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

    // In-root companion symlink must ALSO be rejected: lstat (not stat) sees
    // the link, so the regular-file check rejects it even though realpath
    // stays inside the root.
    await writeFile(
      path.join(directory, 'assets', 'inroot-sym-abc12345.js'),
      jsText,
    );
    await symlink(
      path.join(directory, 'assets', 'index-abc12345.js.br'),
      path.join(directory, 'assets', 'inroot-sym-abc12345.js.br'),
    );
    const inRootSymFallback = await request(app)
      .get('/assets/inroot-sym-abc12345.js')
      .set('Accept-Encoding', 'br')
      .expect(200);
    expect(inRootSymFallback.headers['content-encoding']).toBeUndefined();
    expect(inRootSymFallback.text).toBe(jsText);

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

  it('falls back to identity or 406 (without Cache-Control) if a companion vanishes with ENOENT before sendFile', async () => {
    const originalSendFile = express.response.sendFile;
    vi.spyOn(express.response, 'sendFile').mockImplementation(function (
      this: express.Response,
      ...args: unknown[]
    ) {
      const targetPath = String(args[0] ?? '');
      if (targetPath.endsWith('.br')) {
        const callback = args.at(-1) as (
          error: Error & { status: number; code: string },
        ) => void;
        callback(
          Object.assign(new Error('ENOENT: companion removed'), {
            status: 404,
            code: 'ENOENT',
          }),
        );
        return this;
      }
      return originalSendFile.apply(
        this,
        args as Parameters<typeof originalSendFile>,
      );
    });

    const fallbackIdentity = await rawHttpRequest(
      app,
      'GET',
      '/assets/index-abc12345.js',
      { 'Accept-Encoding': 'br' },
    );
    expect(fallbackIdentity.status).toBe(200);
    expect(fallbackIdentity.headers['content-encoding']).toBeUndefined();
    expect(String(fallbackIdentity.headers['etag'] ?? '')).not.toContain('-br');
    expect(fallbackIdentity.body.toString('utf8')).toBe(jsText);
    expect(stderr.writeStderrLine).not.toHaveBeenCalled();

    const fallback406 = await rawHttpRequest(
      app,
      'GET',
      '/assets/index-abc12345.js',
      { 'Accept-Encoding': 'br, identity;q=0' },
    );
    expect(fallback406.status).toBe(406);
    expect(fallback406.headers['content-encoding']).toBeUndefined();
    expect(fallback406.headers['cache-control']).toBeUndefined();
    expect(String(fallback406.headers['etag'] ?? '')).not.toContain('-br');
    expect(fallback406.body.toString('utf8')).toBe('Not acceptable');
    expect(stderr.writeStderrLine).not.toHaveBeenCalled();
  });
});
