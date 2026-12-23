/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
} from 'node:zlib';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mountWebShellAssets,
  negotiateStaticEncoding,
  preferredStaticEncodings,
} from './web-shell-static.js';
import { rawHttpRequest } from './web-shell-static-test-helpers.js';

const stderr = vi.hoisted(() => ({ writeStderrLine: vi.fn() }));
vi.mock('./support/utils/stdioHelpers.js', () => stderr);

describe('web-shell-static RFC 9110 negotiation, bare /assets redirect, and Range parity', () => {
  let directory: string;
  let app: express.Express;
  let managedApp: express.Express;

  const htmlText = `<!doctype html><html><head><title>Shell</title></head><body>${'<p>payload</p>'.repeat(120)}</body></html>`;
  const manifestText = JSON.stringify({ name: 'Qwen Code', short_name: 'QC' });

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'qwen-static-rfc-'));
    await mkdir(path.join(directory, 'assets'));
    await writeFile(path.join(directory, 'index.html'), htmlText);
    await writeFile(
      path.join(directory, 'index.html.br'),
      brotliCompressSync(Buffer.from(htmlText)),
    );
    await writeFile(
      path.join(directory, 'index.html.gz'),
      gzipSync(Buffer.from(htmlText)),
    );
    await writeFile(path.join(directory, 'manifest.webmanifest'), manifestText);
    await writeFile(
      path.join(directory, 'assets', 'index-abc12345.js'),
      'export const answer = 42;\n'.repeat(20),
    );

    app = express();
    mountWebShellAssets(app, directory);

    managedApp = express();
    mountWebShellAssets(managedApp, directory, [], false, true);
  });

  afterEach(async () => {
    stderr.writeStderrLine.mockReset();
    await rm(directory, { recursive: true, force: true });
  });

  it('redirects bare /assets with 301 to /assets/ while keeping /assets/ as 404', async () => {
    const bare = await rawHttpRequest(app, 'GET', '/assets');
    expect(bare.status).toBe(301);
    expect(bare.headers['location']).toBe('/assets/');

    const bareQuery = await rawHttpRequest(app, 'GET', '/assets?v=1');
    expect(bareQuery.status).toBe(301);
    expect(bareQuery.headers['location']).toBe('/assets/?v=1');

    const bareHead = await rawHttpRequest(app, 'HEAD', '/assets');
    expect(bareHead.status).toBe(301);
    expect(bareHead.headers['location']).toBe('/assets/');
    expect(bareHead.body.byteLength).toBe(0);

    const trailing = await rawHttpRequest(app, 'GET', '/assets/');
    expect(trailing.status).toBe(404);
  });

  it('honors trailing-dot qvalues such as br;q=0. per RFC 9110 §12.4.2', async () => {
    expect(preferredStaticEncodings('br;q=0., *')).toEqual(['gzip']);
    expect(preferredStaticEncodings('br;q=1.')).toEqual(['br']);
    expect(negotiateStaticEncoding('br, identity;q=0')).toEqual({
      encodings: ['br'],
      identityAllowed: false,
    });
    expect(negotiateStaticEncoding('br, identity;q=0.')).toEqual({
      encodings: ['br'],
      identityAllowed: false,
    });
    expect(negotiateStaticEncoding('*;q=0')).toEqual({
      encodings: [],
      identityAllowed: false,
    });
    expect(negotiateStaticEncoding('*;q=0, identity;q=0.5')).toEqual({
      encodings: [],
      identityAllowed: true,
    });

    const res = await rawHttpRequest(app, 'GET', '/', {
      'Accept-Encoding': 'br;q=0., *',
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
  });

  it('returns 406 Not Acceptable when identity is rejected and no compressed companion exists', async () => {
    // 906-byte manifest has no .br/.gz companion on disk.
    const manifest406 = await rawHttpRequest(
      app,
      'GET',
      '/manifest.webmanifest',
      { 'Accept-Encoding': 'br, identity;q=0' },
    );
    expect(manifest406.status).toBe(406);
    expect(String(manifest406.headers['vary']).toLowerCase()).toContain(
      'accept-encoding',
    );

    const wildcard406 = await rawHttpRequest(app, 'GET', '/', {
      'Accept-Encoding': '*;q=0',
    });
    expect(wildcard406.status).toBe(406);

    const managed406 = await rawHttpRequest(managedApp, 'GET', '/', {
      'Accept-Encoding': '*;q=0',
    });
    expect(managed406.status).toBe(406);
    expect(String(managed406.headers['vary']).toLowerCase()).toContain(
      'accept-encoding',
    );

    // When a matching .br companion DOES exist, identity;q=0 succeeds with 200 br.
    const brOk = await rawHttpRequest(app, 'GET', '/', {
      'Accept-Encoding': 'br, identity;q=0',
    });
    expect(brOk.status).toBe(200);
    expect(brOk.headers['content-encoding']).toBe('br');
  });

  it('bypasses compression on Range requests for both static and managed HTML', async () => {
    const expectedManaged = htmlText.replace(
      /<\/head>/iu,
      '<meta name="qwen-managed-app" content="true"></head>',
    );

    const staticRange = await rawHttpRequest(app, 'GET', '/', {
      'Accept-Encoding': 'br',
      Range: 'bytes=1-5',
    });
    expect(staticRange.status).toBe(206);
    expect(staticRange.headers['content-encoding']).toBeUndefined();
    expect(staticRange.body.toString('utf8')).toBe(htmlText.slice(1, 6));

    const managedRange = await rawHttpRequest(managedApp, 'GET', '/', {
      'Accept-Encoding': 'br',
      Range: 'bytes=1-5',
    });
    expect(managedRange.status).toBe(206);
    expect(managedRange.headers['content-encoding']).toBeUndefined();
    expect(managedRange.headers['content-range']).toBe(
      `bytes 1-5/${Buffer.byteLength(expectedManaged)}`,
    );
    expect(managedRange.headers['content-length']).toBe('5');
    expect(managedRange.body.toString('utf8')).toBe(
      expectedManaged.slice(1, 6),
    );

    const managedRange416 = await rawHttpRequest(managedApp, 'GET', '/', {
      'Accept-Encoding': 'br',
      Range: 'bytes=999999-1000000',
    });
    expect(managedRange416.status).toBe(416);
    expect(managedRange416.headers['content-encoding']).toBeUndefined();
    expect(managedRange416.headers['content-range']).toBe(
      `bytes */${Buffer.byteLength(expectedManaged)}`,
    );
  });

  it('honors If-None-Match (304) and If-Range (200 full body) on Range requests in both static and managed modes', async () => {
    const expectedManaged = htmlText.replace(
      /<\/head>/iu,
      '<meta name="qwen-managed-app" content="true"></head>',
    );

    for (const [label, targetApp, expectedBody] of [
      ['static', app, htmlText],
      ['managed', managedApp, expectedManaged],
    ] as const) {
      const full = await rawHttpRequest(targetApp, 'GET', '/', {
        'Accept-Encoding': 'identity',
      });
      expect({ label, status: full.status }).toEqual({ label, status: 200 });
      const etag = String(full.headers['etag']);
      expect(etag).toMatch(/^W\/"/);

      // If-Range mismatch -> ignore Range and return 200 full body.
      const ifRangeOld = await rawHttpRequest(targetApp, 'GET', '/', {
        'Accept-Encoding': 'identity',
        Range: 'bytes=1-5',
        'If-Range': '"old-version"',
      });
      expect({
        label,
        status: ifRangeOld.status,
        body: ifRangeOld.body.toString('utf8'),
      }).toEqual({
        label,
        status: 200,
        body: expectedBody,
      });

      // RFC 9110 §13.1.5: both static and managed HTML expose a weak ETag (no
      // strong validator), so even a matching weak If-Range must ignore Range
      // and return 200 full body.
      const ifRangeWeak = await rawHttpRequest(targetApp, 'GET', '/', {
        'Accept-Encoding': 'identity',
        Range: 'bytes=1-5',
        'If-Range': etag,
      });
      expect({
        label,
        status: ifRangeWeak.status,
        body: ifRangeWeak.body.toString('utf8'),
      }).toEqual({
        label,
        status: 200,
        body: expectedBody,
      });

      // RFC 9110 §13.2.2: If-None-Match takes precedence over Range -> 304.
      const ifNoneMatch = await rawHttpRequest(targetApp, 'GET', '/', {
        'Accept-Encoding': 'identity',
        Range: 'bytes=1-5',
        'If-None-Match': etag,
      });
      expect({
        label,
        status: ifNoneMatch.status,
        bytes: ifNoneMatch.body.byteLength,
      }).toEqual({
        label,
        status: 304,
        bytes: 0,
      });
    }
  });

  it('restores full-body compression negotiation on static and managed HTML when If-Range ignores Range, even with identity;q=0', async () => {
    const expectedManaged = htmlText.replace(
      /<\/head>/iu,
      '<meta name="qwen-managed-app" content="true"></head>',
    );

    for (const [label, targetApp, expectedBody] of [
      ['static', app, htmlText],
      ['managed', managedApp, expectedManaged],
    ] as const) {
      const brRes = await rawHttpRequest(targetApp, 'GET', '/', {
        'Accept-Encoding': 'br, identity;q=0',
        Range: 'bytes=1-5',
        'If-Range': '"old-version"',
      });
      expect({
        label,
        status: brRes.status,
        ce: brRes.headers['content-encoding'],
      }).toEqual({
        label,
        status: 200,
        ce: 'br',
      });
      expect(brotliDecompressSync(brRes.body).toString('utf8')).toBe(
        expectedBody,
      );

      const gzRes = await rawHttpRequest(targetApp, 'GET', '/', {
        'Accept-Encoding': 'gzip, identity;q=0',
        Range: 'bytes=1-5',
        'If-Range': '"old-version"',
      });
      expect({
        label,
        status: gzRes.status,
        ce: gzRes.headers['content-encoding'],
      }).toEqual({
        label,
        status: 200,
        ce: 'gzip',
      });
      expect(gunzipSync(gzRes.body).toString('utf8')).toBe(expectedBody);

      // Without If-Range, applying Range requires identity and must still 406.
      const rangeBr406 = await rawHttpRequest(targetApp, 'GET', '/', {
        'Accept-Encoding': 'br, identity;q=0',
        Range: 'bytes=1-5',
      });
      expect({ label, status: rangeBr406.status }).toEqual({
        label,
        status: 406,
      });

      const rangeGz406 = await rawHttpRequest(targetApp, 'GET', '/', {
        'Accept-Encoding': 'gzip, identity;q=0',
        Range: 'bytes=1-5',
      });
      expect({ label, status: rangeGz406.status }).toEqual({
        label,
        status: 406,
      });
    }
  });

  it('ignores a matching weak ETag If-Range and keeps compressed negotiation with identity;q=0', async () => {
    const expectedManaged = htmlText.replace(
      /<\/head>/iu,
      '<meta name="qwen-managed-app" content="true"></head>',
    );
    const expectedAsset = 'export const answer = 42;\n'.repeat(20);
    await writeFile(
      path.join(directory, 'assets', 'index-abc12345.js.br'),
      brotliCompressSync(Buffer.from(expectedAsset)),
    );

    for (const [label, targetApp, targetPath, expected] of [
      ['static', app, '/', htmlText],
      ['managed', managedApp, '/', expectedManaged],
      ['asset', app, '/assets/index-abc12345.js', expectedAsset],
    ] as const) {
      const identity = await rawHttpRequest(targetApp, 'GET', targetPath, {
        'Accept-Encoding': 'identity',
      });
      const etag = String(identity.headers['etag']);
      expect({ label, etag: etag.startsWith('W/') }).toEqual({
        label,
        etag: true,
      });

      const res = await rawHttpRequest(targetApp, 'GET', targetPath, {
        'Accept-Encoding': 'br, identity;q=0',
        Range: 'bytes=1-5',
        'If-Range': etag,
      });
      expect({
        label,
        status: res.status,
        ce: res.headers['content-encoding'],
        contentRange: res.headers['content-range'],
      }).toEqual({
        label,
        status: 200,
        ce: 'br',
        contentRange: undefined,
      });
      expect(brotliDecompressSync(res.body).toString('utf8')).toBe(expected);
    }
  });

  it('fails closed on empty and malformed If-Range values instead of letting send slice a range', async () => {
    const full = await rawHttpRequest(app, 'GET', '/assets/index-abc12345.js', {
      'Accept-Encoding': 'identity',
    });
    const expectedAsset = 'export const answer = 42;\n'.repeat(20);
    const etag = String(full.headers['etag']);

    for (const malformed of ['', `xW/${etag}`, 'not-a-validator']) {
      const res = await rawHttpRequest(
        app,
        'GET',
        '/assets/index-abc12345.js',
        {
          'Accept-Encoding': 'identity',
          Range: 'bytes=0-5',
          'If-Range': malformed,
        },
      );
      expect({
        malformed,
        status: res.status,
        contentRange: res.headers['content-range'],
        body: res.body.toString('utf8'),
      }).toEqual({
        malformed,
        status: 200,
        contentRange: undefined,
        body: expectedAsset,
      });
    }
  });

  it('fails closed on HTTP-date If-Range matching Last-Modified', async () => {
    const expectedAsset = 'export const answer = 42;\n'.repeat(20);
    const assetInitial = await rawHttpRequest(
      app,
      'GET',
      '/assets/index-abc12345.js',
      { 'Accept-Encoding': 'identity' },
    );
    expect(assetInitial.headers['last-modified']).toMatch(/GMT$/u);
    const assetLastModified = String(assetInitial.headers['last-modified']);

    const assetRes = await rawHttpRequest(
      app,
      'GET',
      '/assets/index-abc12345.js',
      {
        'Accept-Encoding': 'identity',
        Range: 'bytes=0-5',
        'If-Range': assetLastModified,
      },
    );
    expect({
      label: 'asset',
      status: assetRes.status,
      contentRange: assetRes.headers['content-range'],
      body: assetRes.body.toString('utf8'),
    }).toEqual({
      label: 'asset',
      status: 200,
      contentRange: undefined,
      body: expectedAsset,
    });

    const indexInitial = await rawHttpRequest(app, 'GET', '/', {
      'Accept-Encoding': 'identity',
    });
    expect(indexInitial.headers['last-modified']).toMatch(/GMT$/u);
    const indexLastModified = String(indexInitial.headers['last-modified']);
    const indexRes = await rawHttpRequest(app, 'GET', '/', {
      'Accept-Encoding': 'identity',
      Range: 'bytes=0-5',
      'If-Range': indexLastModified,
    });
    expect({
      label: 'index',
      status: indexRes.status,
      contentRange: indexRes.headers['content-range'],
      body: indexRes.body.toString('utf8'),
    }).toEqual({
      label: 'index',
      status: 200,
      contentRange: undefined,
      body: htmlText,
    });
  });

  it('preserves 4xx protocol errors from send on /assets (416 Range, 412 If-Match)', async () => {
    const assetSize = Buffer.byteLength(
      'export const answer = 42;\n'.repeat(20),
    );

    const unsatisfiable = await rawHttpRequest(
      app,
      'GET',
      '/assets/index-abc12345.js',
      { Range: 'bytes=99999999-' },
    );
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers['content-range']).toBe(`bytes */${assetSize}`);
    expect(unsatisfiable.body.byteLength).toBe(0);

    const precondition = await rawHttpRequest(
      app,
      'GET',
      '/assets/index-abc12345.js',
      { 'If-Match': '"stale"' },
    );
    expect(precondition.status).toBe(412);
    expect(precondition.body.byteLength).toBe(0);
    expect(stderr.writeStderrLine).not.toHaveBeenCalled();
  });
});
