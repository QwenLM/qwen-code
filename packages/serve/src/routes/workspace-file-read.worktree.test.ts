/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createServeApp } from '../server.js';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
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

describe('linked git worktree relative path resolution (GET /stat, /file, /file/bytes, /list)', () => {
  let scratch: string;
  let workspace: string;
  let worktree: string;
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
    const fsFactory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspace],
      trusted: true,
      emit: () => {},
    });
    app = createServeApp({ ...baseOpts, workspace }, undefined, { fsFactory });
    git(workspace, 'init', '-q');
    git(workspace, 'commit', '--allow-empty', '-qm', 'init');
    worktree = path.join(workspace, '.qwen', 'worktrees', 'feat-a');
    git(workspace, 'worktree', 'add', '-q', '--detach', worktree);
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('serves a relative path present only in a linked worktree via /stat, /file, /file/bytes, and /list', async () => {
    const wtDir = path.join(worktree, 'docs', 'plans');
    await fsp.mkdir(wtDir, { recursive: true });
    await fsp.writeFile(path.join(wtDir, 'foo.md'), 'worktree plan\n');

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
});
