/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { sanitizedGitEnv } from './personal-worker-git-layout.js';
import { workspaceIdentity } from './personal-worker-git-legacy.js';
import { handleWorkspaceWorktree } from './personal-worker-worktree.js';

const beforeAdd = vi.hoisted(() =>
  vi.fn<(argv: string[]) => void | Promise<void>>(),
);
vi.mock('@qwen-code/serve/workspace-git-read.js', async (load) => {
  const git =
    await load<typeof import('@qwen-code/serve/workspace-git-read.js')>();
  return {
    ...git,
    execGit: async (...args: Parameters<typeof git.execGit>) => {
      if (args[0].includes('worktree') && args[0].includes('add'))
        await beforeAdd(args[0]);
      return git.execGit(...args);
    },
  };
});

function reservedDir(argv: string[]): string {
  return argv[argv.indexOf('--') + 1]!;
}

async function fixture() {
  const parentPath = await realpath(
    await mkdtemp(join(tmpdir(), 'wt-create-')),
  );
  onTestFinished(() => rm(parentPath, { recursive: true, force: true }));
  async function repo(name: string) {
    const path = join(parentPath, name, 'demo');
    await mkdir(path, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=test',
          '-c',
          'user.email=test@example.org',
          '-c',
          `core.hooksPath=${devNull}`,
          ...args,
        ],
        { cwd: path, env: sanitizedGitEnv(), encoding: 'utf8' },
      ).trim();
    git('init', '-q', '-b', 'main');
    await writeFile(join(path, 'owner'), name);
    git('add', 'owner');
    git('commit', '-qm', 'seed');
    const { markerId } = await workspaceIdentity(path);
    const call = (body: Record<string, unknown>) =>
      handleWorkspaceWorktree(
        {
          requestId: name,
          kind: 'WORKSPACE_WORKTREE',
          method: 'POST',
          path: '/workspace-worktree',
          headers: {},
          body: JSON.stringify(body),
        },
        [parentPath],
      );
    const create = (branchName = 'topic') =>
      call({
        operation: 'create',
        path,
        markerId,
        branchName,
        parentPath,
      });
    const remove = (created: Record<string, unknown>, branch: string) =>
      call({
        operation: 'removeWithBranch',
        path: created['canonicalPath'],
        markerId: created['markerId'],
        expectedBranch: branch,
        force: true,
        deleteBranch: true,
        forceDeleteBranch: true,
      });
    return { git, create, remove, name, parentPath };
  }
  return repo;
}

it('removes the branch this request created when add fails', async () => {
  const repo = await fixture();
  const { git, create } = await repo('one');
  beforeAdd.mockImplementationOnce(async (argv) => {
    await writeFile(join(reservedDir(argv), 'blocker'), 'x');
  });
  expect((await create()).errorCode).toBe('worktree_create_failed');
  expect(() => git('rev-parse', '--verify', 'refs/heads/topic')).toThrow();
});

it('keeps a self-created branch that advanced before cleanup', async () => {
  const repo = await fixture();
  const { git, create } = await repo('one');
  const tip = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'advance');
  beforeAdd.mockImplementationOnce(async (argv) => {
    await writeFile(join(reservedDir(argv), 'blocker'), 'x');
    git('update-ref', 'refs/heads/topic', tip);
  });
  expect((await create()).errorCode).toBe('worktree_create_failed');
  expect(git('rev-parse', 'refs/heads/topic')).toBe(tip);
});

it('clears a registered entry left by a killed add before rolling back the ref', async () => {
  const repo = await fixture();
  const { git, create, parentPath } = await repo('one');
  const dst = join(parentPath, '.qwen-worker-worktrees', 'demo', 'topic');
  await mkdir(join(parentPath, '.qwen-worker-worktrees', 'demo'), {
    recursive: true,
  });
  git('worktree', 'add', '-q', '-b', 'stale', dst);
  await rename(dst, `${dst}-away`);
  const reply = await create();
  expect(reply.errorCode).toBe('worktree_create_failed');
  expect(git('worktree', 'list', '--porcelain')).not.toContain(dst);
  expect(() => git('rev-parse', '--verify', 'refs/heads/topic')).toThrow();
});

it('releases the reserved directory when the branch CAS fails', async () => {
  const repo = await fixture();
  const { git, create, parentPath } = await repo('one');
  git('branch', 'taken/nested');
  const reply = await create('taken');
  expect(reply.errorCode).toBe('worktree_branch_conflict');
  expect(() => git('rev-parse', '--verify', 'refs/heads/taken')).toThrow();
  expect(
    existsSync(join(parentPath, '.qwen-worker-worktrees', 'demo', 'taken')),
  ).toBe(false);
});

it('rejects a case-folded packed sibling instead of aliasing it', async () => {
  const repo = await fixture();
  const { git, create } = await repo('one');
  const tip = git('rev-parse', 'HEAD');
  git('branch', 'topic');
  git('pack-refs', '--all');
  expect((await create('Topic')).errorCode).toBe('worktree_branch_conflict');
  expect(git('rev-parse', 'refs/heads/topic')).toBe(tip);
  expect(
    git('for-each-ref', '--format=%(refname)', 'refs/heads'),
  ).not.toContain('refs/heads/Topic');
});

it('refuses to delete a branch that collides by case with another ref', async () => {
  const repo = await fixture();
  const { git, create, remove } = await repo('one');
  const created = (await create()).body as Record<string, unknown>;
  git('pack-refs', '--all');
  git('branch', 'Topic');
  const tip = git('rev-parse', 'refs/heads/Topic');
  const reply = await remove(created, 'topic');
  expect(reply.body['branchDeleted']).toBe(false);
  expect(reply.body['branchDeleteReason']).toBe('branch_retention_unknown');
  expect(git('rev-parse', 'refs/heads/Topic')).toBe(tip);
});

it('keeps successful checkouts when two repositories share a name and parent', async () => {
  const repo = await fixture();
  const repos = await Promise.all([repo('one'), repo('two')]);
  const replies = await Promise.all(repos.map((r) => r.create()));
  expect(replies.some((r) => r.status === 200)).toBe(true);
  for (const [i, reply] of replies.entries()) {
    if (reply.status !== 200) {
      expect(reply.errorCode).toBe('worktree_path_conflict');
      continue;
    }
    const root = String(reply.body['canonicalPath']);
    expect(await readFile(join(root, 'owner'), 'utf8')).toBe(repos[i]!.name);
    expect((await workspaceIdentity(root)).markerId).toBe(
      reply.body['markerId'],
    );
  }
});
