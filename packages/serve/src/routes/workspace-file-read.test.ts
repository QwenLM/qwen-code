/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Config } from '@qwen-code/qwen-code-core';
import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import {
  buildRecordArtifactReminder,
  buildWorkspaceArtifactMetadata,
} from '@qwen-code/qwen-code-core/tools/artifact/workspace-auto-record.js';
import { RecordArtifactTool } from '@qwen-code/qwen-code-core/tools/record-artifact.js';
import { Ignore } from '@qwen-code/qwen-code-core/utils/filesearch/ignore.js';
import { createServeApp } from '../server.js';
import {
  registerWorkspaceFileReadRoutes,
  registerWorkspaceQualifiedFileReadRoutes,
  workspaceRelative,
} from './workspace-file-read.js';
import { registerWorkspaceQualifiedFileWriteRoutes } from './workspace-file-write.js';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
} from '../fs/index.js';
import type { Request } from 'express';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type { ServeOptions } from '../types.js';
import type { WorkspaceFileSystemFactory } from '../fs/workspace-file-system.js';

const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4180,
  mode: 'http-bridge',
};

interface Harness {
  workspace: string;
  scratch: string;
  events: BridgeEvent[];
  app: ReturnType<typeof createServeApp>;
}

async function makeHarness(opts?: {
  trusted?: boolean;
  ignore?: Ignore;
}): Promise<Harness> {
  const scratch = await fsp.mkdtemp(
    path.join(os.tmpdir(), `qwen-routes-${randomBytes(4).toString('hex')}-`),
  );
  const wsDir = path.join(scratch, 'ws');
  await fsp.mkdir(wsDir);
  const workspace = canonicalizeWorkspace(wsDir);
  const events: BridgeEvent[] = [];
  const fsFactory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [workspace],
    trusted: opts?.trusted ?? true,
    emit: (e) => events.push(e),
    ignore: opts?.ignore,
  });
  const app = createServeApp({ ...baseOpts, workspace }, undefined, {
    fsFactory,
  });
  return { workspace, scratch, events, app };
}

async function teardown(h: Harness): Promise<void> {
  await fsp.rm(h.scratch, { recursive: true, force: true });
}

function loopbackHost(): string {
  return `127.0.0.1:${baseOpts.port}`;
}

function rawHash(data: string | Buffer): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

describe('workspaceRelative', () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await fsp.mkdtemp(
      path.join(
        os.tmpdir(),
        `qwen-route-rel-${randomBytes(4).toString('hex')}-`,
      ),
    );
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('rejects paths that remain outside the workspace after canonicalization', async () => {
    const workspace = path.join(scratch, 'ws');
    await fsp.mkdir(workspace);
    const req = {
      app: { locals: { boundWorkspace: workspace } },
    } as unknown as Request;

    expect(() =>
      workspaceRelative(req, path.join(scratch, 'outside.txt')),
    ).toThrow(expect.objectContaining({ kind: 'path_outside_workspace' }));
  });
});

describe('GET /file', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('returns content + meta for a UTF-8 text file', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), 'hello\nworld\n');
    const res = await request(h.app)
      .get('/file?path=a.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'file',
      path: 'a.txt',
      content: 'hello\nworld\n',
      lineEnding: 'lf',
      truncated: false,
      matchedIgnore: null,
    });
    expect(res.body.sizeBytes).toBe(12);
    expect(res.body.returnedBytes).toBe(12);
    expect(res.body.hash).toBe(rawHash('hello\nworld\n'));
  });

  it('returns the requested line window', async () => {
    await fsp.writeFile(
      path.join(h.workspace, 'multiline.txt'),
      'one\ntwo\nthree\n',
    );
    const res = await request(h.app)
      .get('/file?path=multiline.txt&line=2&limit=1')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'file',
      path: 'multiline.txt',
      content: 'two',
      originalLineCount: 4,
      truncated: true,
    });
  });

  it('pages a large file over HTTP with nextCursor', async () => {
    const lines = Array.from(
      { length: 4_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    const body = lines.join('\n');
    await fsp.writeFile(path.join(h.workspace, 'paged.log'), body);

    const first = await request(h.app)
      .get('/file?path=paged.log&limit=500')
      .set('Host', loopbackHost());
    expect(first.status).toBe(200);
    expect(first.body.hasMore).toBe(true);
    expect(typeof first.body.nextCursor).toBe('string');

    const pages: string[] = [first.body.content];
    let cursor: string | null = first.body.nextCursor;
    let guard = 0;
    while (cursor) {
      if (guard++ > 50) throw new Error('paging did not terminate');
      const next = await request(h.app)
        .get(
          `/file?path=paged.log&limit=500&cursor=${encodeURIComponent(cursor)}`,
        )
        .set('Host', loopbackHost());
      expect(next.status).toBe(200);
      pages.push(next.body.content);
      cursor = next.body.nextCursor;
    }
    expect(pages.join('\n')).toBe(body);
  });

  it('rejects a malformed cursor with 400', async () => {
    await fsp.writeFile(path.join(h.workspace, 'c.txt'), 'a\nb\n');
    const res = await request(h.app)
      .get('/file?path=c.txt&cursor=not-a-cursor')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('rejects cursor combined with line', async () => {
    await fsp.writeFile(path.join(h.workspace, 'cl.txt'), 'a\nb\nc\n');
    const first = await request(h.app)
      .get('/file?path=cl.txt&limit=1')
      .set('Host', loopbackHost());
    const res = await request(h.app)
      .get(
        `/file?path=cl.txt&line=2&cursor=${encodeURIComponent(first.body.nextCursor)}`,
      )
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('returns a bounded line window for text above MAX_READ_BYTES', async () => {
    const { MAX_READ_BYTES } = await import('../fs/policy.js');
    const lines = Array.from(
      { length: 4_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    const content = lines.join('\n');
    expect(Buffer.byteLength(content)).toBeGreaterThan(MAX_READ_BYTES);
    await fsp.writeFile(path.join(h.workspace, 'large.txt'), content);

    const res = await request(h.app)
      .get('/file?path=large.txt&line=3&limit=20')
      .set('Host', loopbackHost());

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'file',
      path: 'large.txt',
      content: lines.slice(2, 22).join('\n'),
      sizeBytes: Buffer.byteLength(content),
      truncated: true,
      originalLineCount: null,
    });
    expect(res.body.hash).toBeUndefined();
  });

  it('keeps an oversized read without a window behind the snapshot cap', async () => {
    const { MAX_READ_BYTES } = await import('../fs/policy.js');
    await fsp.writeFile(
      path.join(h.workspace, 'large-no-window.txt'),
      'x'.repeat(MAX_READ_BYTES + 1),
    );

    const res = await request(h.app)
      .get('/file?path=large-no-window.txt')
      .set('Host', loopbackHost());

    expect(res.status).toBe(413);
    expect(res.body.errorKind).toBe('file_too_large');
  });

  it('attaches Cache-Control: no-store and X-Content-Type-Options: nosniff', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), 'x');
    const res = await request(h.app)
      .get('/file?path=a.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('returns 400 path_outside_workspace for ".." escapes', async () => {
    const res = await request(h.app)
      .get('/file?path=../escape')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      errorKind: 'path_outside_workspace',
      status: 400,
    });
  });

  it('returns 404 path_not_found for missing files', async () => {
    const res = await request(h.app)
      .get('/file?path=missing.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(404);
    expect(res.body.errorKind).toBe('path_not_found');
  });

  it('returns 422 binary_file when target contains NULs', async () => {
    const buf = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x00, 0x61, 0x01]);
    await fsp.writeFile(path.join(h.workspace, 'bin.dat'), buf);
    const res = await request(h.app)
      .get('/file?path=bin.dat')
      .set('Host', loopbackHost());
    expect(res.status).toBe(422);
    expect(res.body.errorKind).toBe('binary_file');
  });

  it('returns 422 binary_file for large non-UTF-8 text even with a finite limit', async () => {
    const { MAX_READ_BYTES } = await import('../fs/policy.js');
    const body = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中文日志行\n'.repeat(30_000), 'utf16le'),
    ]);
    expect(body.length).toBeGreaterThan(MAX_READ_BYTES);
    await fsp.writeFile(path.join(h.workspace, 'large-utf16.txt'), body);

    const res = await request(h.app)
      .get('/file?path=large-utf16.txt&line=1&limit=20')
      .set('Host', loopbackHost());

    expect(res.status).toBe(422);
    expect(res.body.errorKind).toBe('binary_file');
  });

  it('truncates content above maxBytes and reports truncated=true', async () => {
    await fsp.writeFile(path.join(h.workspace, 'big.txt'), 'a'.repeat(2048));
    const res = await request(h.app)
      .get('/file?path=big.txt&maxBytes=512')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(true);
    expect(res.body.sizeBytes).toBe(2048);
    expect(res.body.returnedBytes).toBeLessThanOrEqual(512);
    expect(res.body.content.length).toBeLessThanOrEqual(512);
  });

  it('rejects malformed maxBytes with parse_error 400', async () => {
    const res = await request(h.app)
      .get('/file?path=a.txt&maxBytes=-1')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('rejects malformed line with parse_error 400', async () => {
    const res = await request(h.app)
      .get('/file?path=a.txt&line=abc')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('requires the path query param', async () => {
    const res = await request(h.app).get('/file').set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('emits one fs.access audit event per successful read', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), 'x');
    await request(h.app).get('/file?path=a.txt').set('Host', loopbackHost());
    const accesses = h.events.filter((e) => e.type === 'fs.access');
    expect(accesses).toHaveLength(1);
    expect(accesses[0].data).toMatchObject({
      intent: 'read',
      route: 'GET /file',
    });
  });
});

describe('GET /file/bytes', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('returns base64 raw bytes and hash for a full-file window', async () => {
    const data = Buffer.from([0, 1, 2, 3, 255]);
    await fsp.writeFile(path.join(h.workspace, 'bin.dat'), data);
    const res = await request(h.app)
      .get('/file/bytes?path=bin.dat')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'file_bytes',
      path: 'bin.dat',
      offset: 0,
      sizeBytes: data.length,
      returnedBytes: data.length,
      truncated: false,
      contentBase64: data.toString('base64'),
      hash: rawHash(data),
    });
  });

  it('returns a partial byte window without hash', async () => {
    await fsp.writeFile(
      path.join(h.workspace, 'window.bin'),
      Buffer.from([1, 2, 3, 4, 5]),
    );
    const res = await request(h.app)
      .get('/file/bytes?path=window.bin&offset=1&maxBytes=2')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      offset: 1,
      returnedBytes: 2,
      truncated: true,
      contentBase64: Buffer.from([2, 3]).toString('base64'),
    });
    expect(res.body.hash).toBeUndefined();
  });

  it('rejects malformed offset and maxBytes with parse_error', async () => {
    const badOffset = await request(h.app)
      .get('/file/bytes?path=x&offset=-1')
      .set('Host', loopbackHost());
    expect(badOffset.status).toBe(400);
    expect(badOffset.body.errorKind).toBe('parse_error');

    const badMax = await request(h.app)
      .get('/file/bytes?path=x&maxBytes=999999999')
      .set('Host', loopbackHost());
    expect(badMax.status).toBe(400);
    expect(badMax.body.errorKind).toBe('parse_error');
  });
});

describe('GET /stat', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('returns metadata for a regular file', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), 'hi');
    const res = await request(h.app)
      .get('/stat?path=a.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'stat',
      path: 'a.txt',
      type: 'file',
      sizeBytes: 2,
    });
    expect(typeof res.body.modifiedMs).toBe('number');
  });

  it('returns metadata for a directory', async () => {
    await fsp.mkdir(path.join(h.workspace, 'sub'));
    const res = await request(h.app)
      .get('/stat?path=sub')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.type).toBe('directory');
  });

  it('returns 404 path_not_found for missing entries', async () => {
    const res = await request(h.app)
      .get('/stat?path=nosuch.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(404);
    expect(res.body.errorKind).toBe('path_not_found');
  });

  it('returns 500 rather than leaking paths when boundWorkspace is missing', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), 'hi');
    delete (h.app.locals as { boundWorkspace?: string }).boundWorkspace;
    const res = await request(h.app)
      .get('/stat?path=a.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(500);
    expect(res.body.errorKind).toBe('internal_error');
    expect(JSON.stringify(res.body)).not.toContain(h.workspace);
  });

  it('returns 400 symlink_escape when target points outside the workspace', async () => {
    const outside = path.join(h.scratch, 'evil.txt');
    await fsp.writeFile(outside, 'x');
    await fsp.symlink(outside, path.join(h.workspace, 'leak.txt'), 'file');
    const res = await request(h.app)
      .get('/stat?path=leak.txt')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('symlink_escape');
  });
});

describe('GET /list', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('lists entries with name + kind + ignored, no path field', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), '');
    await fsp.mkdir(path.join(h.workspace, 'sub'));
    const res = await request(h.app)
      .get('/list?path=.')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.kind).toBe('list');
    expect(res.body.path).toBe('.');
    expect(res.body.truncated).toBe(false);
    const names = (res.body.entries as Array<{ name: string }>)
      .map((e) => e.name)
      .sort();
    expect(names).toEqual(['a.txt', 'sub']);
    for (const e of res.body.entries) {
      expect(e).toHaveProperty('name');
      expect(e).toHaveProperty('kind');
      expect(e).toHaveProperty('ignored');
      expect(e).not.toHaveProperty('path');
    }
  });

  it('drops ignored entries by default and includes them with includeIgnored=1', async () => {
    // Build the Ignore instance manually because `loadIgnoreRules`
    // is invoked at factory construction time — writing a .gitignore
    // file post-construction would be ignored. The test harness
    // resets between specs, so we get a fresh factory here.
    await teardown(h);
    h = await makeHarness({ ignore: new Ignore().add(['secret.txt']) });
    await fsp.writeFile(path.join(h.workspace, 'public.txt'), 'p');
    await fsp.writeFile(path.join(h.workspace, 'secret.txt'), 's');

    const filtered = await request(h.app)
      .get('/list?path=.')
      .set('Host', loopbackHost());
    const filteredNames = (
      filtered.body.entries as Array<{ name: string }>
    ).map((e) => e.name);
    expect(filteredNames).not.toContain('secret.txt');
    expect(filteredNames).toContain('public.txt');

    const all = await request(h.app)
      .get('/list?path=.&includeIgnored=1')
      .set('Host', loopbackHost());
    const allNames = (all.body.entries as Array<{ name: string }>)
      .map((e) => e.name)
      .sort();
    expect(allNames).toContain('secret.txt');
    expect(allNames).toContain('public.txt');
  });

  it('returns 400 parse_error when listing a regular file', async () => {
    await fsp.writeFile(path.join(h.workspace, 'a.txt'), '');
    const res = await request(h.app)
      .get('/list?path=a.txt')
      .set('Host', loopbackHost());
    // ENOTDIR maps to parse_error per fs/errors.ts
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });
});

describe('GET /glob', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('reports an incomplete boundary search even below the result cap', async () => {
    await fsp.writeFile(path.join(h.workspace, 'visible.ts'), '');
    const factory = h.app.locals['fsFactory'] as WorkspaceFileSystemFactory;
    const forRequest = factory.forRequest.bind(factory);
    const visible = await forRequest({ route: 'test' }).resolve(
      'visible.ts',
      'glob',
    );
    const spy = vi.spyOn(factory, 'forRequest').mockImplementation((ctx) => ({
      ...forRequest(ctx),
      glob: async () => Object.assign([visible], { truncated: true }),
    }));
    try {
      const res = await request(h.app)
        .get('/glob?pattern=*.ts&maxResults=10')
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        matches: ['visible.ts'],
        count: 1,
        truncated: true,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('returns workspace-relative match paths', async () => {
    await fsp.writeFile(path.join(h.workspace, 'one.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'two.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'README.md'), '');
    const res = await request(h.app)
      .get('/glob?pattern=*.ts')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.kind).toBe('glob');
    expect(res.body.pattern).toBe('*.ts');
    expect(res.body.matches.sort()).toEqual(['one.ts', 'two.ts']);
    expect(res.body.count).toBe(2);
    for (const m of res.body.matches) {
      expect(path.isAbsolute(m)).toBe(false);
      expect(m.startsWith('..')).toBe(false);
    }
  });

  it('returns 400 parse_error for ".." escape patterns', async () => {
    const res = await request(h.app)
      .get('/glob?pattern=../**')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });

  it('reports truncated=false when match count equals maxResults exactly', async () => {
    // Probe-then-trim: pre-fixup the route inferred `truncated` from
    // `length === maxResults`, false-positive when the workspace
    // happens to hold exactly N matches. After the fixup the
    // boundary probes `cap + 1` so `truncated` is only true when
    // there really were more matches.
    await fsp.writeFile(path.join(h.workspace, 'a.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'b.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'c.ts'), '');
    const res = await request(h.app)
      .get('/glob?pattern=*.ts&maxResults=3')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(3);
    expect(res.body.truncated).toBe(false);
  });

  it('reports truncated=true when boundary saw more matches than maxResults', async () => {
    for (const name of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) {
      await fsp.writeFile(path.join(h.workspace, name), '');
    }
    const res = await request(h.app)
      .get('/glob?pattern=*.ts&maxResults=2')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(2);
    expect(res.body.truncated).toBe(true);
  });

  it('normalizes a root match to "." instead of empty string', async () => {
    // `pattern=.` resolves to the workspace itself; `path.relative`
    // returns "" but the response shape expects "." (matches
    // /file/list/stat). The route uses the shared
    // `workspaceRelative` helper to normalize.
    const res = await request(h.app)
      .get('/glob?pattern=.')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.matches).toContain('.');
    for (const m of res.body.matches) {
      expect(m).not.toBe('');
      expect(typeof m).toBe('string');
    }
  });

  it('drops ignored glob matches by default and includes them with includeIgnored=1', async () => {
    await teardown(h);
    h = await makeHarness({ ignore: new Ignore().add(['secret.ts']) });
    await fsp.writeFile(path.join(h.workspace, 'public.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'secret.ts'), '');

    const filtered = await request(h.app)
      .get('/glob?pattern=*.ts')
      .set('Host', loopbackHost());
    expect(filtered.status).toBe(200);
    expect(filtered.body.matches).toContain('public.ts');
    expect(filtered.body.matches).not.toContain('secret.ts');

    const all = await request(h.app)
      .get('/glob?pattern=*.ts&includeIgnored=1')
      .set('Host', loopbackHost());
    expect(all.status).toBe(200);
    expect(all.body.matches.sort()).toEqual(['public.ts', 'secret.ts']);
  });

  it('scopes glob matches to cwd', async () => {
    await fsp.mkdir(path.join(h.workspace, 'sub'));
    await fsp.writeFile(path.join(h.workspace, 'root.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'sub', 'inside.ts'), '');
    const res = await request(h.app)
      .get('/glob?pattern=*.ts&cwd=sub')
      .set('Host', loopbackHost());
    expect(res.status).toBe(200);
    expect(res.body.cwd).toBe('sub');
    expect(res.body.matches).toEqual(['sub/inside.ts']);
  });

  it('returns 400 parse_error when maxResults is malformed', async () => {
    const res = await request(h.app)
      .get('/glob?pattern=*&maxResults=zero')
      .set('Host', loopbackHost());
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
  });
});

describe('capability advertisement', () => {
  it('advertises workspace file capabilities on /capabilities', async () => {
    const h = await makeHarness();
    try {
      const res = await request(h.app)
        .get('/capabilities')
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('workspace_file_read');
      expect(res.body.features).toContain('workspace_file_bytes');
      expect(res.body.features).toContain('workspace_file_write');
      expect(res.body.features).toContain('workspace_file_upload');
      // The upload byte cap is advertised alongside the feature.
      expect(res.body.limits?.maxWorkspaceFileUploadBytes).toBe(
        50 * 1024 * 1024,
      );
    } finally {
      await teardown(h);
    }
  });
});

// The artifact metadata that `write_file` returns for successful writes names a
// `workspacePath`, and this route later resolves that exact string. Producer and
// consumer live in different packages, each with its own notion of what the path
// is relative to — `write_file` starts from the session cwd, the route resolves
// against the bound workspace root. They agree for an ordinary session and
// drifted apart for a worktree one, where every artifact preview 404'd. Neither
// side's unit tests could catch that: both were internally consistent. These pin
// the round trip instead, over real HTTP.
describe('artifact workspacePath contract (write_file ⇄ GET /file)', () => {
  const ARTIFACT = '<!doctype html><h1>Quarterly Chart</h1>';

  /** The workspacePath emitted by the real producer. */
  function emittedWorkspacePath(sessionCwd: string, filePath: string): string {
    const config = {
      isRecordArtifactEnabled: () => true,
      getTargetDir: () => sessionCwd,
      // An ordinary session injects no text-file IO, so the producer realpaths.
      getFileSystemService: () => ({ textFileIo: undefined }),
    } as unknown as Config;
    const reminder = buildRecordArtifactReminder(config, filePath);
    const match = /workspacePath "([^"]+)"/.exec(reminder ?? '');
    if (!match?.[1]) {
      throw new Error(`no workspacePath in reminder: ${reminder ?? 'null'}`);
    }
    const artifact = buildWorkspaceArtifactMetadata(config, filePath);
    expect(artifact?.workspacePath).toBe(match[1]);
    return match[1];
  }

  it('round-trips an artifact written by an ordinary session', async () => {
    const h = await makeHarness();
    try {
      const filePath = path.join(h.workspace, 'report.html');
      await fsp.writeFile(filePath, ARTIFACT);

      const workspacePath = emittedWorkspacePath(h.workspace, filePath);
      expect(workspacePath).toBe('report.html');

      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
    } finally {
      await teardown(h);
    }
  });

  it('round-trips an artifact written inside a worktree session', async () => {
    const h = await makeHarness();
    try {
      // A worktree session's cwd is <workspace>/.qwen/worktrees/<slug>, but the
      // route only ever resolves against <workspace>. A path relative to the
      // session cwd ("report.html") would resolve to <workspace>/report.html —
      // a different file, or none at all.
      const sessionCwd = path.join(
        h.workspace,
        '.qwen',
        'worktrees',
        'my-feature',
      );
      await fsp.mkdir(sessionCwd, { recursive: true });
      const filePath = path.join(sessionCwd, 'report.html');
      await fsp.writeFile(filePath, ARTIFACT);

      const workspacePath = emittedWorkspacePath(sessionCwd, filePath);
      expect(workspacePath).toBe('.qwen/worktrees/my-feature/report.html');

      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
    } finally {
      await teardown(h);
    }
  });

  it('does not silently read a same-named file at the workspace root', async () => {
    const h = await makeHarness();
    try {
      // The failure this guards is worse than a 404: with an unrelated
      // report.html sitting at the root, a session-cwd-relative path resolves
      // to it and the preview shows the WRONG artifact with a 200.
      await fsp.writeFile(
        path.join(h.workspace, 'report.html'),
        '<!doctype html><h1>UNRELATED ROOT FILE</h1>',
      );
      const sessionCwd = path.join(
        h.workspace,
        '.qwen',
        'worktrees',
        'my-feature',
      );
      await fsp.mkdir(sessionCwd, { recursive: true });
      const filePath = path.join(sessionCwd, 'report.html');
      await fsp.writeFile(filePath, ARTIFACT);

      const res = await request(h.app)
        .get('/file')
        .query({ path: emittedWorkspacePath(sessionCwd, filePath) })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
      expect(res.body.content).not.toContain('UNRELATED ROOT FILE');
    } finally {
      await teardown(h);
    }
  });
});

describe('artifact workspacePath contract (record_artifact ⇄ GET /file)', () => {
  const ARTIFACT = 'name,value\norders,12\n';
  const signal = new AbortController().signal;

  async function recordedWorkspacePath(
    sessionCwd: string,
    workspacePath: string,
  ): Promise<string> {
    const tool = new RecordArtifactTool(
      makeFakeConfig({ targetDir: sessionCwd, cwd: sessionCwd }),
    );
    const result = await tool
      .build({
        title: 'Recorded report',
        workspacePath,
      })
      .execute(signal);
    const recorded = result.artifacts?.[0]?.workspacePath;
    if (!recorded) {
      throw new Error(
        `record_artifact did not return workspacePath: ${String(result.llmContent)}`,
      );
    }
    return recorded;
  }

  it('round-trips a cwd-relative file recorded in an ordinary session', async () => {
    const h = await makeHarness();
    try {
      await fsp.writeFile(path.join(h.workspace, 'report.csv'), ARTIFACT);

      const workspacePath = await recordedWorkspacePath(
        h.workspace,
        'report.csv',
      );
      expect(workspacePath).toBe('report.csv');

      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
    } finally {
      await teardown(h);
    }
  });

  it('round-trips a file recorded inside a worktree session', async () => {
    const h = await makeHarness();
    try {
      const sessionCwd = path.join(
        h.workspace,
        '.qwen',
        'worktrees',
        'my-feature',
      );
      await fsp.mkdir(sessionCwd, { recursive: true });
      await fsp.writeFile(path.join(sessionCwd, 'report.csv'), ARTIFACT);

      const workspacePath = await recordedWorkspacePath(
        sessionCwd,
        'report.csv',
      );
      expect(workspacePath).toBe('.qwen/worktrees/my-feature/report.csv');

      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
    } finally {
      await teardown(h);
    }
  });

  it('round-trips a workspace-absolute file recorded from a worktree session', async () => {
    const h = await makeHarness();
    try {
      await fsp.mkdir(path.join(h.workspace, 'docs'), { recursive: true });
      const abs = path.join(h.workspace, 'docs/review.md');
      await fsp.writeFile(abs, ARTIFACT);
      const sessionCwd = path.join(
        h.workspace,
        '.qwen',
        'worktrees',
        'my-feature',
      );
      await fsp.mkdir(sessionCwd, { recursive: true });

      const workspacePath = await recordedWorkspacePath(sessionCwd, abs);
      expect(workspacePath).toBe('docs/review.md');

      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
    } finally {
      await teardown(h);
    }
  });

  it('does not let a worktree recording open a same-named file at the workspace root', async () => {
    const h = await makeHarness();
    try {
      await fsp.writeFile(
        path.join(h.workspace, 'report.csv'),
        'name,value\nUNRELATED,1\n',
      );
      const sessionCwd = path.join(
        h.workspace,
        '.qwen',
        'worktrees',
        'my-feature',
      );
      await fsp.mkdir(sessionCwd, { recursive: true });
      await fsp.writeFile(path.join(sessionCwd, 'report.csv'), ARTIFACT);

      const workspacePath = await recordedWorkspacePath(
        sessionCwd,
        'report.csv',
      );
      const res = await request(h.app)
        .get('/file')
        .query({ path: workspacePath })
        .set('Host', loopbackHost());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(ARTIFACT);
      expect(res.body.content).not.toContain('UNRELATED');
    } finally {
      await teardown(h);
    }
  });
});

describe('qualified file-read routes with extra workspace directories', () => {
  let scratch: string;
  let workspace: string;
  let extra: string;

  // Response paths always use POSIX separators, even on Windows.
  const posix = (p: string) => p.split(path.sep).join('/');

  beforeEach(async () => {
    scratch = await fsp.realpath(
      await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-extra-dirs-')),
    );
    workspace = path.join(scratch, 'ws');
    extra = path.join(scratch, 'notes');
    await fsp.mkdir(workspace);
    await fsp.mkdir(extra);
    await fsp.writeFile(path.join(extra, 'plan.md'), 'extra plan\n');
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [extra] } }),
    );
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  function makeQualifiedApp(
    trusted = true,
    effectiveEnv: NodeJS.ProcessEnv = process.env,
    events: BridgeEvent[] = [],
  ) {
    const factory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspace],
      trusted,
      emit: (event) => events.push(event),
    });
    const runtime = {
      workspaceId: 'ws-1',
      workspaceCwd: workspace,
      trusted,
      env: {
        mode: 'runtime-overlay',
        overlayKeys: [],
        effectiveEnv,
      },
      routeFileSystemFactory: factory,
    };
    const entry = {
      workspaceId: 'ws-1',
      workspaceCwd: workspace,
      state: 'active',
      current: { runtime },
      primary: true,
      removable: false,
      internal: false,
    };
    const registry = {
      getEntryByWorkspaceId: (id: string) =>
        id === 'ws-1' ? entry : undefined,
      getEntryByWorkspaceCwd: (cwd: string) =>
        cwd === workspace ? entry : undefined,
      listEntries: () => [entry],
      getEntryByWorkspaceIdOrCwd: () => entry,
      primaryEntry: entry,
    };
    const app = express();
    app.use(express.json());
    // Mirror createServeApp's locals so the legacy primary routes see
    // the same factory, bound workspace, and registry.
    app.locals['fsFactory'] = factory;
    app.locals['boundWorkspace'] = workspace;
    app.locals['workspaceRegistry'] = registry;
    registerWorkspaceFileReadRoutes(app, {
      parseClientId: () => undefined,
    });
    registerWorkspaceQualifiedFileReadRoutes(app, {
      workspaceRegistry: registry as never,
      parseClientId: () => undefined,
    });
    registerWorkspaceQualifiedFileWriteRoutes(app, {
      workspaceRegistry: registry as never,
      bridge: {} as never,
      mutate: () => (_req, _res, next) => next(),
      parseClientId: () => undefined,
      safeBody: (req) => req.body as Record<string, unknown>,
    });
    return app;
  }

  it('reads a file in a configured extra directory by absolute path', async () => {
    const app = makeQualifiedApp();
    const target = path.join(extra, 'plan.md');

    const stat = await request(app)
      .get('/workspaces/ws-1/stat')
      .query({ path: target });
    expect(stat.status).toBe(200);
    expect(stat.body).toMatchObject({ kind: 'stat', path: posix(target) });

    const file = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: stat.body.path });
    expect(file.status).toBe(200);
    expect(file.body).toMatchObject({
      path: posix(target),
      content: 'extra plan\n',
    });

    const bytes = await request(app)
      .get('/workspaces/ws-1/file/bytes')
      .query({ path: target });
    expect(bytes.status).toBe(200);
    expect(bytes.body.path).toBe(posix(target));

    const list = await request(app)
      .get('/workspaces/ws-1/list')
      .query({ path: extra });
    expect(list.status).toBe(200);
    expect(list.body.path).toBe(posix(extra));
    expect(list.body.entries).toContainEqual(
      expect.objectContaining({ name: 'plan.md' }),
    );
  });

  it('serves extra directories on the legacy primary routes', async () => {
    const app = makeQualifiedApp();
    const target = path.join(extra, 'plan.md');

    const stat = await request(app).get('/stat').query({ path: target });
    expect(stat.status).toBe(200);
    expect(stat.body).toMatchObject({ kind: 'stat', path: posix(target) });

    const file = await request(app).get('/file').query({ path: target });
    expect(file.status).toBe(200);
    expect(file.body).toMatchObject({
      path: posix(target),
      content: 'extra plan\n',
    });
  });

  it('globs an extra directory named through cwd', async () => {
    await fsp.writeFile(path.join(extra, 'other.md'), 'other\n');
    const app = makeQualifiedApp();

    const res = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: '*.md', cwd: extra });
    expect(res.status).toBe(200);
    expect(res.body.matches).toEqual(
      expect.arrayContaining([
        posix(path.join(extra, 'plan.md')),
        posix(path.join(extra, 'other.md')),
      ]),
    );

    const absolutePattern = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: posix(path.join(extra, '*.md')) });
    expect(absolutePattern.status).toBe(400);
    expect(absolutePattern.body.errorKind).toBe('parse_error');
  });

  it('reads through a symlinked spelling into an extra directory', async () => {
    await fsp.symlink(extra, path.join(workspace, 'notes-link'), 'dir');
    const events: BridgeEvent[] = [];
    const app = makeQualifiedApp(true, process.env, events);
    const target = path.join(extra, 'plan.md');

    const absolute = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(workspace, 'notes-link', 'plan.md') });
    expect(absolute.status).toBe(200);
    expect(absolute.body).toMatchObject({
      path: posix(target),
      content: 'extra plan\n',
    });

    const relative = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join('notes-link', 'plan.md') });
    expect(relative.status).toBe(200);
    expect(relative.body.content).toBe('extra plan\n');

    // The discarded base attempt must not audit a denial for a read
    // that the widened retry then serves.
    expect(events.filter((event) => event.type === 'fs.denied')).toEqual([]);
  });

  it('keeps checkout metadata under extra roots off-limits', async () => {
    await fsp.mkdir(path.join(extra, '.git'), { recursive: true });
    await fsp.writeFile(path.join(extra, '.git', 'config'), 'secret\n');
    await fsp.writeFile(path.join(extra, '.qwen-session'), 'secret\n');
    await fsp.mkdir(path.join(workspace, '.git'), { recursive: true });
    await fsp.writeFile(path.join(workspace, '.git', 'config'), 'primary\n');
    const app = makeQualifiedApp();

    const file = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(extra, '.git', 'config') });
    expect(file.status).toBe(400);
    expect(file.body.errorKind).toBe('path_outside_workspace');
    expect(file.body.content).toBeUndefined();

    const list = await request(app)
      .get('/workspaces/ws-1/list')
      .query({ path: extra, includeIgnored: '1' });
    expect(list.status).toBe(200);
    const names = (list.body.entries as Array<{ name: string }>).map(
      (entry) => entry.name,
    );
    expect(names).toContain('plan.md');
    expect(names).not.toContain('.git');
    expect(names).not.toContain('.qwen-session');

    // Unscoped primary-root behavior is unchanged.
    const primary = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join('.git', 'config') });
    expect(primary.status).toBe(200);
    expect(primary.body.content).toBe('primary\n');
  });

  it('serves a user-scope includeDirectories entry', async () => {
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [] } }),
    );
    const qwenHome = path.join(scratch, 'qwen-home');
    await fsp.mkdir(qwenHome);
    await fsp.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [extra] } }),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);
    const app = makeQualifiedApp(true, { ...process.env, QWEN_HOME: qwenHome });

    const res = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(extra, 'plan.md') });
    expect(res.status).toBe(200);
    expect(res.body.content).toBe('extra plan\n');
  });

  it('still rejects paths outside the primary and extra directories', async () => {
    const outside = path.join(scratch, 'outside.txt');
    await fsp.writeFile(outside, 'secret\n');
    const app = makeQualifiedApp();

    const res = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: outside });
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('path_outside_workspace');
    expect(res.body.content).toBeUndefined();
  });

  it('rejects a symlink in an extra directory that escapes it', async () => {
    const outside = path.join(scratch, 'outside.txt');
    await fsp.writeFile(outside, 'secret\n');
    await fsp.symlink(outside, path.join(extra, 'leak.txt'));
    const app = makeQualifiedApp();

    const res = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(extra, 'leak.txt') });
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('symlink_escape');
    expect(res.body.content).toBeUndefined();
  });

  it('scoped factory admits absolute extra paths but not absolute primary or metadata paths', async () => {
    await fsp.mkdir(path.join(extra, '.git'), { recursive: true });
    await fsp.writeFile(path.join(extra, '.git', 'config'), 'x\n');
    await fsp.writeFile(path.join(workspace, 'a.txt'), 'a\n');
    const factory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspace],
      trusted: true,
      emit: () => {},
    });
    const scoped = factory.forFileScope!(workspace, [extra]).forRequest({
      route: 'GET /workspaces/:workspace/files/stat',
    });

    await expect(
      scoped.resolve(path.join(extra, 'plan.md'), 'stat'),
    ).resolves.toBe(path.join(extra, 'plan.md'));
    await expect(
      scoped.resolve(path.join(workspace, 'a.txt'), 'stat'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
    await expect(
      scoped.resolve(path.join(extra, '.git', 'config'), 'stat'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
    await expect(scoped.resolve('a.txt', 'stat')).resolves.toBe(
      path.join(workspace, 'a.txt'),
    );
  });

  it('does not extend the boundary for an untrusted workspace', async () => {
    // A user-scope entry stays visible in merged settings even when the
    // workspace is untrusted, so this pins the trust gate itself rather
    // than the workspace layer being skipped.
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [] } }),
    );
    const qwenHome = path.join(scratch, 'qwen-home');
    await fsp.mkdir(qwenHome);
    await fsp.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [extra] } }),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);
    const app = makeQualifiedApp(false, {
      ...process.env,
      QWEN_HOME: qwenHome,
    });

    const res = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(extra, 'plan.md') });
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('path_outside_workspace');
    expect(res.body.content).toBeUndefined();

    const legacy = await request(app)
      .get('/file')
      .query({ path: path.join(extra, 'plan.md') });
    expect(legacy.status).toBe(400);
    expect(legacy.body.errorKind).toBe('path_outside_workspace');
  });

  it('serves an extra directory that contains the primary root', async () => {
    const shared = path.join(scratch, 'shared');
    await fsp.mkdir(shared);
    await fsp.writeFile(path.join(shared, 'plan.md'), 'shared plan\n');
    await fsp.writeFile(path.join(workspace, 'a.txt'), 'a\n');
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ context: { includeDirectories: [scratch] } }),
    );
    const app = makeQualifiedApp();

    const stat = await request(app)
      .get('/workspaces/ws-1/stat')
      .query({ path: path.join(shared, 'plan.md') });
    expect(stat.status).toBe(200);
    expect(stat.body.path).toBe(posix(path.join(shared, 'plan.md')));

    const file = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: path.join(shared, 'plan.md') });
    expect(file.status).toBe(200);
    expect(file.body.content).toBe('shared plan\n');

    // Primary paths keep their relative response form.
    const primary = await request(app)
      .get('/workspaces/ws-1/file')
      .query({ path: 'a.txt' });
    expect(primary.status).toBe(200);
    expect(primary.body.path).toBe('a.txt');

    const glob = await request(app)
      .get('/workspaces/ws-1/glob')
      .query({ pattern: 'shared/*.md', cwd: scratch });
    expect(glob.status).toBe(200);
    expect(glob.body.matches).toContain(posix(path.join(shared, 'plan.md')));

    // Writes stay primary-only even under an ancestor extra root.
    const write = await request(app)
      .post('/workspaces/ws-1/file/write')
      .send({
        path: path.join(shared, 'new.md'),
        content: 'nope\n',
        mode: 'create',
      });
    expect(write.status).toBe(400);
    expect(write.body.errorKind).toBe('path_outside_workspace');
  });

  it('keeps write routes primary-only', async () => {
    const app = makeQualifiedApp();
    const target = path.join(extra, 'new.md');

    const res = await request(app)
      .post('/workspaces/ws-1/file/write')
      .send({ path: target, content: 'nope\n', mode: 'create' });
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('path_outside_workspace');
    await expect(fsp.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
