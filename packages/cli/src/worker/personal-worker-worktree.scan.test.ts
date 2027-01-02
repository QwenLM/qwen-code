/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { sanitizedGitEnv } from './personal-worker-git-layout.js';
import { workspaceIdentity } from './personal-worker-git-legacy.js';
import { handleWorkspaceWorktree } from './personal-worker-worktree.js';

async function fixture() {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'wt-index-')));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'linked');
  const git = (args: string[], input?: string) =>
    execFileSync(
      'git',
      [
        '-c',
        `core.hooksPath=${devNull}`,
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.org',
        ...args,
      ],
      { cwd: dir, input, env: sanitizedGitEnv(), maxBuffer: 12 * 1024 * 1024 },
    );
  git(['init', '-q', '-b', 'main']);
  git(['commit', '-qm', 'seed', '--allow-empty']);
  git(['worktree', 'add', '-q', root]);
  const { markerId } = await workspaceIdentity(root);
  const call = (operation: string, force = false) =>
    handleWorkspaceWorktree(
      {
        method: 'POST',
        kind: 'WORKSPACE_WORKTREE',
        requestId: 'scan',
        headers: {},
        path: '/workspace-worktree',
        body: JSON.stringify({ operation, force, path: root, markerId }),
      },
      [dir],
    );
  return { root, git, call };
}

it('checks the tail of a large index even when both dirty listings overflow', async () => {
  const { root, git, call } = await fixture();
  const blob = git(['hash-object', '-w', '--stdin'], 'x').toString().trim();
  const commit = git(['rev-parse', 'HEAD']).toString().trim();
  const prefix = `${'a'.repeat(180)}/`;
  const rows = Array.from(
    { length: 23000 },
    (_, i) => `100644 ${blob}\t${prefix}${i}\n`,
  );
  rows.push(`160000 ${commit}\tzz-link\n`);
  git(['-C', root, 'update-index', '--index-info'], rows.join(''));
  const cap = 4 * 1024 * 1024;
  expect(
    git(['-C', root, 'ls-files', '--stage', '-z']).indexOf('160000 '),
  ).toBeGreaterThan(cap);
  expect(git(['-C', root, 'ls-files', '-v', '-z']).length).toBeGreaterThan(cap);
  expect(
    git(['-C', root, 'status', '--porcelain=v1', '-z']).length,
  ).toBeGreaterThan(cap);
  const blocked = await call('remove', true);
  expect(blocked.errorCode).toBe('worktree_submodule_unsupported');
  expect(blocked.body['scanComplete']).toBe(false);
  expect(existsSync(root)).toBe(true);
  git(['-C', root, 'update-index', '--force-remove', 'zz-link']);
  const pre = await call('preflightRemove');
  expect(pre.body).toMatchObject({
    scanComplete: false,
    forceOverridable: true,
    blockers: [{ code: 'worktree_dirty', overridable: true }],
  });
  expect((await call('remove')).status).toBe(409);
  expect((await call('remove', true)).body['worktreeRemoved']).toBe(true);
  expect(existsSync(root)).toBe(false);
}, 30000);

it('does not authorize forced removal if index safety cannot be verified', async () => {
  const { root, git, call } = await fixture();
  const gitDir = git(['-C', root, 'rev-parse', '--absolute-git-dir'])
    .toString()
    .trim();
  await writeFile(path.join(gitDir, 'index'), 'truncated');
  const result = await call('remove', true);
  expect(result.status).toBe(409);
  expect(result.errorCode).toBe('workspace_git_unavailable');
  expect(result.body['scanComplete']).toBe(false);
  expect(existsSync(root)).toBe(true);
});
