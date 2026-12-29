/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createServeApp } from '../server.js';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
  isFsError,
  type WorkspaceFileSystemFactory,
} from '../fs/index.js';
import type { ServeOptions } from '../types.js';

const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4180,
  mode: 'http-bridge',
};

function loopbackHost(): string {
  return `127.0.0.1:${baseOpts.port}`;
}

function sha256(content: string): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

describe('linked git worktree relative path resolution (GET /stat, /file, /file/bytes, /list)', () => {
  let scratch: string;
  let workspace: string;
  let worktree: string;
  let fsFactory: WorkspaceFileSystemFactory;
  let app: ReturnType<typeof createServeApp>;

  function git(cwd: string, ...args: string[]): void {
    execFileSync(
      'git',
      [
        '-c',
        'user.email=test@example.com',
        '-c',
        'user.name=Test User',
        '-c',
        'commit.gpgsign=false',
        '-c',
        `core.hooksPath=${path.join(scratch, 'empty-hooks')}`,
        ...args,
      ],
      { cwd, stdio: 'pipe' },
    );
  }

  beforeEach(async () => {
    scratch = await fsp.mkdtemp(
      path.join(
        os.tmpdir(),
        `qwen-routes-wt-${randomBytes(4).toString('hex')}-`,
      ),
    );
    const wsDir = path.join(scratch, 'ws');
    await fsp.mkdir(wsDir);
    workspace = canonicalizeWorkspace(wsDir);
    fsFactory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspace],
      trusted: true,
      emit: () => {},
    });
    app = createServeApp({ ...baseOpts, workspace }, undefined, { fsFactory });
    git(workspace, 'init', '-q');
    // Primary `.gitignore` hides `.qwen/*`, matching real repo configs.
    await fsp.writeFile(path.join(workspace, '.gitignore'), '.qwen/*\n');
    git(workspace, 'add', '.gitignore');
    git(workspace, 'commit', '-qm', 'init');
    worktree = path.join(workspace, '.qwen', 'worktrees', 'feat-a');
    git(workspace, 'worktree', 'add', '-q', '--detach', worktree);
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('serves a relative path present only in a linked worktree via /stat, /file, /file/bytes, and /list even when .gitignore ignores .qwen/*', async () => {
    const wtDir = path.join(worktree, 'docs', 'plans');
    await fsp.mkdir(wtDir, { recursive: true });
    await fsp.writeFile(path.join(wtDir, 'foo.md'), 'worktree plan\n');
    await fsp.writeFile(path.join(worktree, '.gitignore'), 'ignored-wt.log\n');
    await fsp.writeFile(path.join(wtDir, 'ignored-wt.log'), 'secret\n');

    const statRes = await request(app)
      .get('/stat?path=docs/plans/foo.md')
      .set('Host', loopbackHost());
    expect(statRes.status).toBe(200);
    expect(statRes.body).toMatchObject({
      kind: 'stat',
      path: '.qwen/worktrees/feat-a/docs/plans/foo.md',
      type: 'file',
      sizeBytes: 14,
    });

    const fileRes = await request(app)
      .get('/file?path=docs/plans/foo.md')
      .set('Host', loopbackHost());
    expect(fileRes.status).toBe(200);
    expect(fileRes.body).toMatchObject({
      kind: 'file',
      path: '.qwen/worktrees/feat-a/docs/plans/foo.md',
      content: 'worktree plan\n',
      matchedIgnore: null,
    });

    const bytesRes = await request(app)
      .get('/file/bytes?path=docs/plans/foo.md')
      .set('Host', loopbackHost());
    expect(bytesRes.status).toBe(200);
    expect(bytesRes.body).toMatchObject({
      kind: 'file_bytes',
      path: '.qwen/worktrees/feat-a/docs/plans/foo.md',
      contentBase64: Buffer.from('worktree plan\n').toString('base64'),
    });

    const listRes = await request(app)
      .get('/list?path=docs/plans')
      .set('Host', loopbackHost());
    expect(listRes.status).toBe(200);
    expect(listRes.body.path).toBe('.qwen/worktrees/feat-a/docs/plans');
    const names = (listRes.body.entries as Array<{ name: string }>).map(
      (e) => e.name,
    );
    expect(names).toContain('foo.md');
    // Worktree's own .gitignore still applies to entries inside the worktree
    expect(names).not.toContain('ignored-wt.log');

    // Requesting the returned worktree path directly still evaluates ignore
    // rules relative to the worktree root rather than primary `.gitignore`.
    const directListRes = await request(app)
      .get(`/list?path=${encodeURIComponent(listRes.body.path as string)}`)
      .set('Host', loopbackHost());
    expect(directListRes.status).toBe(200);
    const directNames = (
      directListRes.body.entries as Array<{ name: string }>
    ).map((e) => e.name);
    expect(directNames).toContain('foo.md');
    expect(directNames).not.toContain('ignored-wt.log');

    const directFileRes = await request(app)
      .get(
        `/file?path=${encodeURIComponent(`${listRes.body.path as string}/foo.md`)}`,
      )
      .set('Host', loopbackHost());
    expect(directFileRes.status).toBe(200);
    expect(directFileRes.body).toMatchObject({
      kind: 'file',
      path: '.qwen/worktrees/feat-a/docs/plans/foo.md',
      content: 'worktree plan\n',
      matchedIgnore: null,
    });
  });

  it('serves linked worktree fallback via qualified /workspaces/:workspace/... routes', async () => {
    const wtDir = path.join(worktree, 'docs', 'plans');
    await fsp.mkdir(wtDir, { recursive: true });
    await fsp.writeFile(path.join(wtDir, 'foo.md'), 'qualified plan\n');
    const prefix = `/workspaces/${encodeURIComponent(workspace)}`;

    const statRes = await request(app)
      .get(`${prefix}/stat?path=docs/plans/foo.md`)
      .set('Host', loopbackHost());
    expect(statRes.status).toBe(200);
    expect(statRes.body).toMatchObject({
      kind: 'stat',
      path: '.qwen/worktrees/feat-a/docs/plans/foo.md',
      type: 'file',
    });

    const fileRes = await request(app)
      .get(`${prefix}/file?path=docs/plans/foo.md`)
      .set('Host', loopbackHost());
    expect(fileRes.status).toBe(200);
    expect(fileRes.body).toMatchObject({
      kind: 'file',
      path: '.qwen/worktrees/feat-a/docs/plans/foo.md',
      content: 'qualified plan\n',
      matchedIgnore: null,
    });

    const bytesRes = await request(app)
      .get(`${prefix}/file/bytes?path=docs/plans/foo.md`)
      .set('Host', loopbackHost());
    expect(bytesRes.status).toBe(200);
    expect(bytesRes.body).toMatchObject({
      kind: 'file_bytes',
      path: '.qwen/worktrees/feat-a/docs/plans/foo.md',
      contentBase64: Buffer.from('qualified plan\n').toString('base64'),
    });

    const listRes = await request(app)
      .get(`${prefix}/list?path=docs/plans`)
      .set('Host', loopbackHost());
    expect(listRes.status).toBe(200);
    expect(listRes.body.path).toBe('.qwen/worktrees/feat-a/docs/plans');
    expect(
      (listRes.body.entries as Array<{ name: string }>).map((e) => e.name),
    ).toContain('foo.md');
  });

  it('resolves to the main checkout when the same relative path exists in both main and a linked worktree', async () => {
    await fsp.mkdir(path.join(workspace, 'docs', 'plans'), {
      recursive: true,
    });
    await fsp.mkdir(path.join(worktree, 'docs', 'plans'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, 'docs', 'plans', 'shared.md'),
      'main content',
    );
    await fsp.writeFile(
      path.join(worktree, 'docs', 'plans', 'shared.md'),
      'worktree content',
    );

    const statRes = await request(app)
      .get('/stat?path=docs/plans/shared.md')
      .set('Host', loopbackHost());
    expect(statRes.status).toBe(200);
    expect(statRes.body.path).toBe('docs/plans/shared.md');

    const fileRes = await request(app)
      .get('/file?path=docs/plans/shared.md')
      .set('Host', loopbackHost());
    expect(fileRes.status).toBe(200);
    expect(fileRes.body.path).toBe('docs/plans/shared.md');
    expect(fileRes.body.content).toBe('main content');
  });

  it('rejects path traversal and symlink escapes inside a linked worktree', async () => {
    const outside = path.join(scratch, 'secret.txt');
    await fsp.writeFile(outside, 'top-secret');
    await fsp.mkdir(path.join(worktree, 'docs'), { recursive: true });
    await fsp.symlink(outside, path.join(worktree, 'docs', 'leak.md'), 'file');

    const traversalRes = await request(app)
      .get('/stat?path=../secret.txt')
      .set('Host', loopbackHost());
    expect(traversalRes.status).toBe(400);
    expect(traversalRes.body.errorKind).toBe('path_outside_workspace');

    const symlinkRes = await request(app)
      .get('/stat?path=docs/leak.md')
      .set('Host', loopbackHost());
    expect(symlinkRes.status).toBe(400);
    expect(symlinkRes.body.errorKind).toBe('symlink_escape');
  });

  it('does not fall back into linked worktrees for POST /file/write create, createDirectory, GET /glob, or default fs.resolve reads', async () => {
    const wtDir = path.join(worktree, 'docs', 'plans');
    await fsp.mkdir(wtDir, { recursive: true });
    await fsp.writeFile(path.join(wtDir, 'existing.md'), 'wt');
    // Remove primary .gitignore and leave a branch-only one in the worktree
    await fsp.rm(path.join(workspace, '.gitignore'));
    await fsp.writeFile(
      path.join(worktree, '.gitignore'),
      'branch-specific-ignore/\n',
    );

    // POST /file/write create must fail path_not_found instead of writing into worktree
    const createRes = await request(app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .send({
        mode: 'create',
        path: 'docs/plans/new.md',
        content: 'should not land in worktree',
      });
    expect(createRes.status).toBe(404);
    expect(createRes.body.errorKind).toBe('path_not_found');
    await expect(fsp.lstat(path.join(wtDir, 'new.md'))).rejects.toThrow();

    // POST /file/write replace must fail path_not_found instead of overwriting worktree file
    const replaceRes = await request(app)
      .post('/file/write')
      .set('Host', loopbackHost())
      .send({
        mode: 'replace',
        path: 'docs/plans/existing.md',
        content: 'should not overwrite worktree',
        expectedHash: sha256('wt'),
      });
    expect(replaceRes.status).toBe(404);
    expect(replaceRes.body.errorKind).toBe('path_not_found');
    expect(await fsp.readFile(path.join(wtDir, 'existing.md'), 'utf8')).toBe(
      'wt',
    );

    // POST /file/edit must fail path_not_found instead of editing worktree file
    const editRes = await request(app)
      .post('/file/edit')
      .set('Host', loopbackHost())
      .send({
        path: 'docs/plans/existing.md',
        oldText: 'wt',
        newText: 'edited',
        expectedHash: sha256('wt'),
      });
    expect(editRes.status).toBe(404);
    expect(editRes.body.errorKind).toBe('path_not_found');
    expect(await fsp.readFile(path.join(wtDir, 'existing.md'), 'utf8')).toBe(
      'wt',
    );

    // WorkspaceFileSystem.createDirectory must fail path_not_found instead of mkdir in worktree
    const fs = fsFactory.forRequest({ route: 'test' });
    const dirErr = await fs.createDirectory!('docs/plans/sub').catch(
      (e: unknown) => e,
    );
    expect(isFsError(dirErr)).toBe(true);
    expect((dirErr as { kind: string }).kind).toBe('path_not_found');
    await expect(fsp.lstat(path.join(wtDir, 'sub'))).rejects.toThrow();

    // GET /glob?cwd=docs/plans must fail path_not_found
    const globRes = await request(app)
      .get('/glob?pattern=*.md&cwd=docs/plans')
      .set('Host', loopbackHost());
    expect(globRes.status).toBe(404);
    expect(globRes.body.errorKind).toBe('path_not_found');

    // Programmatic fs.resolve('.gitignore', 'read') (used by setup-github) must NOT fall back
    const gitignoreErr = await fs
      .resolve('.gitignore', 'read')
      .catch((e: unknown) => e);
    expect(isFsError(gitignoreErr)).toBe(true);
    expect((gitignoreErr as { kind: string }).kind).toBe('path_not_found');
  });

  it('suppresses worktree fallback on a scoped WorkspaceFileSystem even when worktreeFallback is requested', async () => {
    const wtDir = path.join(worktree, 'docs', 'plans');
    await fsp.mkdir(wtDir, { recursive: true });
    const wtFile = path.join(wtDir, 'scoped-check.md');
    await fsp.writeFile(wtFile, 'worktree only');

    // Unscoped fs with explicit worktreeFallback: true resolves the worktree file
    const unscopedFs = fsFactory.forRequest({ route: 'GET /file' });
    expect(
      await unscopedFs.resolve('docs/plans/scoped-check.md', 'read', {
        worktreeFallback: true,
      }),
    ).toBe(wtFile);

    // Scoped fs pinned to workspace root suppresses fallback even when opted in
    const scopedFs = fsFactory.forFileScope!(workspace).forRequest({
      route: 'GET /workspaces/selected/files/file',
    });
    const err = await scopedFs
      .resolve('docs/plans/scoped-check.md', 'read', {
        worktreeFallback: true,
      })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_not_found');
  });
});
