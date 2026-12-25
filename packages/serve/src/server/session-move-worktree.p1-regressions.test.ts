/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GitWorktreeService,
  WORKTREE_SESSION_FILE,
  createWorktreeSessionMarkerExclusive,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionMoveError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { moveDaemonSession } from './session-archive.js';
import {
  preflightWorktreeSessionMove,
  stageWorktreeSessionMove,
} from './session-move-worktree.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  SESSION_ID,
  git,
  initRepo,
  makeIdleBridge,
  writeSessionTranscript,
} from './session-move-worktree.test-support.js';

const OTHER_SESSION_ID = '660e8400-e29b-41d4-a716-446655440888';

async function createWorktree(
  repo: string,
  slug: string,
  baseCommit: string,
  detached = false,
  worktreeRoot?: string,
) {
  const service = new GitWorktreeService(
    repo,
    worktreeRoot ? { worktreeRoot } : undefined,
  );
  const created = await service.createUserWorktree(slug, baseCommit, {
    detached,
  });
  expect(created.success).toBe(true);
  const worktree = created.worktree!;
  await createWorktreeSessionMarkerExclusive(worktree.path, SESSION_ID);
  return worktree;
}

async function seedSession(
  params: {
    workspaceDir: string;
    slug: string;
    worktreePath: string;
    worktreeBranch: string;
    baseCommit: string;
  },
  runtimeBaseDir: string,
) {
  const source = new SessionService(params.workspaceDir, { runtimeBaseDir });
  writeSessionTranscript(source, SESSION_ID, params.worktreePath);
  await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
    slug: params.slug,
    worktreePath: params.worktreePath,
    worktreeBranch: params.worktreeBranch,
    originalCwd: params.workspaceDir,
    workspaceCwd: params.workspaceDir,
    originalBranch: 'main',
    originalHeadCommit: params.baseCommit,
    worktreeBase: params.baseCommit,
  });
  return source;
}

describe('session-move-worktree P1 review regressions', () => {
  let root: string;
  let runtimeBaseDir: string;

  beforeEach(() => {
    root = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), 'qwen-move-wt-p1-')),
    );
    runtimeBaseDir = path.join(root, 'runtime');
    mkdirSync(runtimeBaseDir, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['linked', 'separate-clone'] as const)(
    'applies staged and unstaged patches to exact paths when diff.noprefix is true (%s)',
    async (mode) => {
      const repoA = path.join(root, `noprefix-${mode}`);
      mkdirSync(path.join(repoA, 'pkg'), { recursive: true });
      writeFileSync(path.join(repoA, 'README.md'), 'base content\n');
      writeFileSync(path.join(repoA, 'pkg', 'README.md'), 'base content\n');
      git(repoA, ['init', '-b', 'main']);
      git(repoA, ['add', '.']);
      git(repoA, ['commit', '-m', 'init identical readmes']);
      const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
      git(repoA, ['config', 'diff.noprefix', 'true']);
      const targetRepo = path.join(root, `noprefix-target-${mode}`);
      if (mode === 'linked') {
        git(repoA, ['worktree', 'add', '-b', 'sib', targetRepo, 'main']);
      } else {
        git(root, ['clone', repoA, targetRepo]);
      }
      git(targetRepo, ['config', 'diff.noprefix', 'true']);
      const worktree = await createWorktree(
        repoA,
        `noprefix-${mode}`,
        baseCommit,
      );
      writeFileSync(
        path.join(worktree.path, 'pkg', 'README.md'),
        'staged line\n',
      );
      git(worktree.path, ['add', 'pkg/README.md']);
      writeFileSync(
        path.join(worktree.path, 'pkg', 'README.md'),
        'staged line\nunstaged line\n',
      );
      writeFileSync(path.join(worktree.path, 'pkg', 'new.md'), 'new file\n');
      git(worktree.path, ['add', 'pkg/new.md']);
      const source = await seedSession(
        {
          workspaceDir: repoA,
          slug: `noprefix-${mode}`,
          worktreePath: worktree.path,
          worktreeBranch: worktree.branch,
          baseCommit,
        },
        runtimeBaseDir,
      );
      const target = new SessionService(targetRepo, { runtimeBaseDir });

      const result = await moveDaemonSession({
        sessionIds: [SESSION_ID],
        source,
        target,
        bridge: makeIdleBridge(),
        assertCanMutate: () => {},
      });

      expect(result.worktreeOutcome).toBe('migrated');
      expect(result.preservedWorktreePath).toBeUndefined();
      expect(existsSync(worktree.path)).toBe(false);
      const dst = result.worktree!.path;
      expect(readFileSync(path.join(dst, 'pkg', 'README.md'), 'utf8')).toBe(
        'staged line\nunstaged line\n',
      );
      expect(readFileSync(path.join(dst, 'README.md'), 'utf8')).toBe(
        'base content\n',
      );
      expect(git(dst, ['show', ':pkg/README.md'])).toBe('staged line');
      expect(git(dst, ['show', ':pkg/new.md'])).toBe('new file');
      expect(existsSync(path.join(dst, 'new.md'))).toBe(false);
      const cachedPaths = git(dst, [
        '-c',
        'diff.noprefix=false',
        'diff',
        '--cached',
        '--name-only',
      ]);
      expect(cachedPaths.split('\n').sort()).toEqual([
        'pkg/README.md',
        'pkg/new.md',
      ]);
    },
  );

  it('keeps a source worktree containing another session nested worktree on same-repo migration', async () => {
    const repo = path.join(root, 'nested-same-repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(path.join(repo, '.gitignore'), '.qwen/\n');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-m', 'ignore qwen']);
    const baseCommit = git(repo, ['rev-parse', 'HEAD']);
    const sibling = path.join(root, 'nested-same-sib');
    git(repo, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(repo, 'outer-wt', baseCommit);
    const innerCreated = await new GitWorktreeService(
      worktree.path,
    ).createUserWorktree('other', baseCommit, { detached: true });
    expect(innerCreated.success).toBe(true);
    const innerPath = innerCreated.worktree!.path;
    await createWorktreeSessionMarkerExclusive(innerPath, OTHER_SESSION_ID);
    writeFileSync(path.join(innerPath, 'draft.txt'), 'inner draft\n');
    const source = await seedSession(
      {
        workspaceDir: repo,
        slug: 'outer-wt',
        worktreePath: worktree.path,
        worktreeBranch: worktree.branch,
        baseCommit,
      },
      runtimeBaseDir,
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    const result = await moveDaemonSession({
      sessionIds: [SESSION_ID],
      source,
      target,
      bridge: makeIdleBridge(),
      assertCanMutate: () => {},
    });

    expect(result.worktreeOutcome).toBe('migrated');
    expect(result.preservedWorktreePath).toBe(worktree.path);
    expect(readFileSync(path.join(innerPath, 'draft.txt'), 'utf8')).toBe(
      'inner draft\n',
    );
    expect(existsSync(path.join(innerPath, WORKTREE_SESSION_FILE))).toBe(true);
    expect(existsSync(path.join(worktree.path, WORKTREE_SESSION_FILE))).toBe(
      false,
    );
  });

  it('keeps a source worktree containing a nested worktree on cross-repo detach', async () => {
    const repo = path.join(root, 'nested-cross-repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(path.join(repo, '.gitignore'), '.qwen/\n');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-m', 'ignore qwen']);
    const baseCommit = git(repo, ['rev-parse', 'HEAD']);
    const plainDir = path.join(root, 'nested-plain-target');
    mkdirSync(plainDir, { recursive: true });
    const worktree = await createWorktree(repo, 'outer-detach', baseCommit);
    const innerCreated = await new GitWorktreeService(
      worktree.path,
    ).createUserWorktree('other', baseCommit, { detached: true });
    expect(innerCreated.success).toBe(true);
    const innerPath = innerCreated.worktree!.path;
    await createWorktreeSessionMarkerExclusive(innerPath, OTHER_SESSION_ID);
    writeFileSync(path.join(innerPath, 'draft.txt'), 'inner draft\n');
    const source = await seedSession(
      {
        workspaceDir: repo,
        slug: 'outer-detach',
        worktreePath: worktree.path,
        worktreeBranch: worktree.branch,
        baseCommit,
      },
      runtimeBaseDir,
    );
    const target = new SessionService(plainDir, { runtimeBaseDir });

    const result = await moveDaemonSession({
      sessionIds: [SESSION_ID],
      source,
      target,
      bridge: makeIdleBridge(),
      assertCanMutate: () => {},
    });

    expect(result.worktreeOutcome).toBe('detached_kept_source');
    expect(result.preservedWorktreePath).toBe(worktree.path);
    expect(readFileSync(path.join(innerPath, 'draft.txt'), 'utf8')).toBe(
      'inner draft\n',
    );
    expect(existsSync(path.join(innerPath, WORKTREE_SESSION_FILE))).toBe(true);
  });

  it('migrates a branch whose name collides with a tag name', async () => {
    const repo = path.join(root, 'tag-collide-repo');
    const baseCommit = initRepo(repo, 'tag-collide-seed');
    const sibling = path.join(root, 'tag-collide-sib');
    git(repo, ['worktree', 'add', '-b', 'tag-sib', sibling, 'main']);
    const worktree = await createWorktree(repo, 'tag-collide', baseCommit);
    git(worktree.path, ['tag', worktree.branch]);
    expect(
      git(worktree.path, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    ).toBe(`heads/${worktree.branch}`);
    const source = await seedSession(
      {
        workspaceDir: repo,
        slug: 'tag-collide',
        worktreePath: worktree.path,
        worktreeBranch: worktree.branch,
        baseCommit,
      },
      runtimeBaseDir,
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    const result = await moveDaemonSession({
      sessionIds: [SESSION_ID],
      source,
      target,
      bridge: makeIdleBridge(),
      assertCanMutate: () => {},
    });

    expect(result.worktreeOutcome).toBe('migrated');
    expect(result.preservedWorktreePath).toBeUndefined();
    expect(result.worktree?.branch).toBe(worktree.branch);
    expect(git(result.worktree!.path, ['symbolic-ref', 'HEAD'])).toBe(
      `refs/heads/${worktree.branch}`,
    );
    expect(existsSync(worktree.path)).toBe(false);
  });

  it('refuses same-repo migration at preflight when worktree has intent-to-add files', async () => {
    const repo = path.join(root, 'ita-repo');
    const baseCommit = initRepo(repo, 'ita-seed');
    const sibling = path.join(root, 'ita-sib');
    git(repo, ['worktree', 'add', '-b', 'ita-sib', sibling, 'main']);
    const worktree = await createWorktree(repo, 'ita-wt', baseCommit);
    writeFileSync(path.join(worktree.path, 'ita.txt'), 'intent to add\n');
    git(worktree.path, ['add', '-N', 'ita.txt']);
    const source = await seedSession(
      {
        workspaceDir: repo,
        slug: 'ita-wt',
        worktreePath: worktree.path,
        worktreeBranch: worktree.branch,
        baseCommit,
      },
      runtimeBaseDir,
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    await expect(
      moveDaemonSession({
        sessionIds: [SESSION_ID],
        source,
        target,
        bridge: makeIdleBridge(),
        assertCanMutate: () => {},
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionMoveError && err.reason === 'worktree_conflict',
    );
    expect(readFileSync(path.join(worktree.path, 'ita.txt'), 'utf8')).toBe(
      'intent to add\n',
    );
    expect(git(worktree.path, ['status', '--porcelain'])).toBe('A ita.txt');
    expect(existsSync(path.join(sibling, '.qwen', 'worktrees', 'ita-wt'))).toBe(
      false,
    );
  });

  it('rejects staging when HEAD advances between branch check and snapshot', async () => {
    const repoA = path.join(root, 'head-race-repo');
    const baseCommit = initRepo(repoA, 'head-race-seed');
    const repoB = path.join(root, 'head-race-clone');
    git(root, ['clone', repoA, repoB]);
    const worktree = await createWorktree(repoA, 'race-wt', baseCommit);
    const source = await seedSession(
      {
        workspaceDir: repoA,
        slug: 'race-wt',
        worktreePath: worktree.path,
        worktreeBranch: worktree.branch,
        baseCommit,
      },
      runtimeBaseDir,
    );
    const target = new SessionService(repoB, { runtimeBaseDir });
    const plan = await preflightWorktreeSessionMove({
      sessionId: SESSION_ID,
      persistedSessionId: SESSION_ID,
      source,
      target,
    });
    if (plan.kind !== 'migrate_same_repo') {
      throw new Error('Expected same-repo plan');
    }

    writeFileSync(path.join(worktree.path, 'commit-b.txt'), 'commit B\n');
    git(worktree.path, ['add', 'commit-b.txt']);
    git(worktree.path, ['commit', '-m', 'commit B']);
    const commitB = git(worktree.path, ['rev-parse', 'HEAD']);
    expect(commitB).not.toBe(baseCommit);

    const spy = vi
      .spyOn(GitWorktreeService.prototype, 'getRegisteredWorktreeBranch')
      .mockResolvedValueOnce({
        branch: worktree.branch,
        headCommit: baseCommit,
      });

    await expect(
      stageWorktreeSessionMove({
        sessionId: SESSION_ID,
        persistedSessionId: SESSION_ID,
        plan,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionMoveError && err.reason === 'worktree_conflict',
    );
    spy.mockRestore();

    expect(git(worktree.path, ['rev-parse', 'HEAD'])).toBe(commitB);
    expect(
      git(worktree.path, ['for-each-ref', '--contains', commitB]),
    ).toContain(`refs/heads/${worktree.branch}`);
    expect(git(repoB, ['branch', '--list', worktree.branch])).toBe('');
    const targetWorktrees = git(repoB, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((line) => line.startsWith('worktree '));
    expect(targetWorktrees).toHaveLength(1);
  });

  it('judges detach unmerged commits on the recorded worktree path after worktree.root changes', async () => {
    const repo = path.join(root, 'root-change-repo');
    const baseCommit = initRepo(repo, 'root-change-seed');
    const worktree = await createWorktree(repo, 'feat-move', baseCommit);
    writeFileSync(path.join(worktree.path, 'only-in-b.txt'), 'commit B\n');
    git(worktree.path, ['add', 'only-in-b.txt']);
    git(worktree.path, ['commit', '-m', 'commit B']);
    const commitB = git(worktree.path, ['rev-parse', 'HEAD']);

    mkdirSync(path.join(repo, '.qwen'), { recursive: true });
    writeFileSync(
      path.join(repo, '.qwen', 'settings.json'),
      JSON.stringify({ worktree: { root: '.new-trees' } }),
    );
    const newRootWorktree = await new GitWorktreeService(repo, {
      worktreeRoot: '.new-trees',
    }).createUserWorktree('feat-move', baseCommit, { detached: true });
    expect(newRootWorktree.success).toBe(true);
    expect(newRootWorktree.worktree!.path).not.toBe(worktree.path);

    const source = await seedSession(
      {
        workspaceDir: repo,
        slug: 'feat-move',
        worktreePath: worktree.path,
        worktreeBranch: worktree.branch,
        baseCommit,
      },
      runtimeBaseDir,
    );
    const plainDir = path.join(root, 'root-change-plain-target');
    mkdirSync(plainDir, { recursive: true });
    const target = new SessionService(plainDir, { runtimeBaseDir });
    const sourceRuntime = {
      workspaceCwd: repo,
      trusted: true,
      env: { effectiveEnv: { ...process.env } },
    } as unknown as WorkspaceRuntime;

    const result = await moveDaemonSession({
      sessionIds: [SESSION_ID],
      source,
      target,
      bridge: makeIdleBridge(),
      assertCanMutate: () => {},
      sourceRuntime,
    });

    expect(result.worktreeOutcome).toBe('detached_kept_source');
    expect(result.preservedWorktreePath).toBe(worktree.path);
    expect(existsSync(worktree.path)).toBe(true);
    expect(
      readFileSync(path.join(worktree.path, 'only-in-b.txt'), 'utf8'),
    ).toBe('commit B\n');
    expect(git(repo, ['rev-parse', `refs/heads/${worktree.branch}`])).toBe(
      commitB,
    );
  });
});
