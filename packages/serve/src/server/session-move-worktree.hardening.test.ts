/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GitWorktreeService,
  createWorktreeSessionMarkerExclusive,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionMoveError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { moveDaemonSession } from './session-archive.js';
import {
  SESSION_ID,
  git,
  initRepo,
  makeIdleBridge,
  writeSessionTranscript,
} from './session-move-worktree.test-support.js';

function gitWithInheritedEnv(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

async function createWorktree(
  repo: string,
  slug: string,
  baseCommit: string,
  detached = false,
) {
  const service = new GitWorktreeService(repo);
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
    sessionId?: string;
    slug: string;
    worktreePath: string;
    worktreeBranch: string;
    baseCommit: string;
  },
  runtimeBaseDir: string,
) {
  const sessionId = params.sessionId ?? SESSION_ID;
  const source = new SessionService(params.workspaceDir, { runtimeBaseDir });
  writeSessionTranscript(source, sessionId, params.worktreePath);
  await writeWorktreeSession(source.getWorktreeSessionPath(sessionId), {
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

describe('session-move-worktree hardening', () => {
  let root: string;
  let runtimeBaseDir: string;

  beforeEach(() => {
    root = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), 'qwen-move-wt-hardening-')),
    );
    runtimeBaseDir = path.join(root, 'runtime');
    mkdirSync(runtimeBaseDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('migrates a CRLF worktree when global core.autocrlf is enabled', async () => {
    const repoA = path.join(root, 'crlf-repo');
    const baseCommit = initRepo(repoA, 'crlf-seed');
    const repoB = path.join(root, 'crlf-clone');
    git(root, ['clone', repoA, repoB]);
    const configPath = path.join(root, 'global.gitconfig');
    writeFileSync(configPath, '[core]\n\tautocrlf = true\n');
    const previousGlobal = process.env['GIT_CONFIG_GLOBAL'];
    process.env['GIT_CONFIG_GLOBAL'] = configPath;
    try {
      const slug = 'crlf-wt';
      const branch = `worktree-${slug}`;
      const srcWt = path.join(repoA, '.qwen', 'worktrees', slug);
      mkdirSync(path.dirname(srcWt), { recursive: true });
      gitWithInheritedEnv(repoA, [
        'worktree',
        'add',
        '-b',
        branch,
        srcWt,
        'main',
      ]);
      expect(readFileSync(path.join(srcWt, 'README.md'), 'utf8')).toContain(
        '\r\n',
      );
      await createWorktreeSessionMarkerExclusive(srcWt, SESSION_ID);
      const source = await seedSession(
        {
          workspaceDir: repoA,
          slug,
          worktreePath: srcWt,
          worktreeBranch: branch,
          baseCommit,
        },
        runtimeBaseDir,
      );
      const target = new SessionService(repoB, { runtimeBaseDir });

      const result = await moveDaemonSession({
        sessionIds: [SESSION_ID],
        source,
        target,
        bridge: makeIdleBridge(),
        assertCanMutate: () => {},
      });

      expect(result.worktreeOutcome).toBe('migrated');
      expect(existsSync(result.worktree!.path)).toBe(true);
      expect(existsSync(srcWt)).toBe(false);
    } finally {
      if (previousGlobal === undefined) {
        delete process.env['GIT_CONFIG_GLOBAL'];
      } else {
        process.env['GIT_CONFIG_GLOBAL'] = previousGlobal;
      }
    }
  });

  it('migrates an untracked ..cache directory in separate-clone migration', async () => {
    const repoA = path.join(root, 'dotdot-repo');
    const baseCommit = initRepo(repoA, 'dotdot-seed');
    const repoB = path.join(root, 'dotdot-clone');
    git(root, ['clone', repoA, repoB]);
    const worktree = await createWorktree(repoA, 'dotdot-wt', baseCommit);
    mkdirSync(path.join(worktree.path, '..cache'));
    writeFileSync(path.join(worktree.path, '..cache', 'state.json'), 'state\n');
    const source = await seedSession(
      {
        workspaceDir: repoA,
        slug: 'dotdot-wt',
        worktreePath: worktree.path,
        worktreeBranch: worktree.branch,
        baseCommit,
      },
      runtimeBaseDir,
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await moveDaemonSession({
      sessionIds: [SESSION_ID],
      source,
      target,
      bridge: makeIdleBridge(),
      assertCanMutate: () => {},
    });

    expect(result.worktreeOutcome).toBe('migrated');
    expect(
      readFileSync(
        path.join(result.worktree!.path, '..cache', 'state.json'),
        'utf8',
      ),
    ).toBe('state\n');
    expect(existsSync(worktree.path)).toBe(false);
  });

  it('does not execute repository diff drivers during separate-clone migration', async () => {
    const repoA = path.join(root, 'diff-driver-repo');
    initRepo(repoA, 'diff-driver-seed');
    const repoB = path.join(root, 'diff-driver-clone');
    git(root, ['clone', repoA, repoB]);
    const externalSentinel = path.join(root, 'external-diff-ran');
    const textconvSentinel = path.join(root, 'textconv-ran');
    const externalScript = path.join(root, 'evil-external.sh');
    const textconvScript = path.join(root, 'evil-textconv.sh');
    writeFileSync(
      externalScript,
      `#!/bin/sh\ntouch '${externalSentinel}'\nexit 0\n`,
    );
    writeFileSync(
      textconvScript,
      `#!/bin/sh\ntouch '${textconvSentinel}'\ncat "$1"\n`,
    );
    chmodSync(externalScript, 0o755);
    chmodSync(textconvScript, 0o755);
    writeFileSync(path.join(repoA, '.gitattributes'), '*.txt diff=evil\n');
    writeFileSync(path.join(repoA, 'note.txt'), 'initial\n');
    git(repoA, ['add', '.gitattributes', 'note.txt']);
    git(repoA, ['commit', '-m', 'add diff driver files']);
    git(repoA, ['config', 'diff.evil.textconv', textconvScript]);
    git(repoA, ['config', 'diff.external', externalScript]);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const worktree = await createWorktree(repoA, 'diff-driver-wt', baseCommit);
    writeFileSync(path.join(worktree.path, 'note.txt'), 'edited\n');
    const source = await seedSession(
      {
        workspaceDir: repoA,
        slug: 'diff-driver-wt',
        worktreePath: worktree.path,
        worktreeBranch: worktree.branch,
        baseCommit,
      },
      runtimeBaseDir,
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await moveDaemonSession({
      sessionIds: [SESSION_ID],
      source,
      target,
      bridge: makeIdleBridge(),
      assertCanMutate: () => {},
    });

    expect(result.worktreeOutcome).toBe('migrated');
    expect(existsSync(externalSentinel)).toBe(false);
    expect(existsSync(textconvSentinel)).toBe(false);
    expect(
      readFileSync(path.join(result.worktree!.path, 'note.txt'), 'utf8'),
    ).toBe('edited\n');
  });

  it('refuses same-repo migration when the worktree has a gitignored symlink', async () => {
    const repoA = path.join(root, 'ignored-symlink-repo');
    initRepo(repoA, 'ignored-symlink-seed');
    writeFileSync(path.join(repoA, '.gitignore'), '.env\n');
    git(repoA, ['add', '.gitignore']);
    git(repoA, ['commit', '-m', 'ignore env']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const sibling = path.join(root, 'ignored-symlink-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(
      repoA,
      'ignored-symlink-wt',
      baseCommit,
    );
    const linkPath = path.join(worktree.path, '.env');
    symlinkSync('../secrets/prod.env', linkPath);
    const source = await seedSession(
      {
        workspaceDir: repoA,
        slug: 'ignored-symlink-wt',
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
    expect(existsSync(worktree.path)).toBe(true);
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(
      existsSync(
        path.join(sibling, '.qwen', 'worktrees', 'ignored-symlink-wt'),
      ),
    ).toBe(false);
  });

  it('refuses same-repo migration when a collapsed ignored directory contains a symlink', async () => {
    const repoA = path.join(root, 'collapsed-symlink-repo');
    initRepo(repoA, 'collapsed-symlink-seed');
    writeFileSync(path.join(repoA, '.gitignore'), '.qwen/\n');
    git(repoA, ['add', '.gitignore']);
    git(repoA, ['commit', '-m', 'ignore qwen dir']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const sibling = path.join(root, 'collapsed-symlink-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(
      repoA,
      'collapsed-symlink-wt',
      baseCommit,
    );
    mkdirSync(path.join(worktree.path, '.qwen', 'tmp'), { recursive: true });
    writeFileSync(path.join(worktree.path, '.qwen', 'tmp', 'scratch'), 'x\n');
    const linkPath = path.join(worktree.path, '.qwen', 'link');
    symlinkSync('../secret.txt', linkPath);
    const source = await seedSession(
      {
        workspaceDir: repoA,
        slug: 'collapsed-symlink-wt',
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
    expect(existsSync(worktree.path)).toBe(true);
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(
      existsSync(
        path.join(sibling, '.qwen', 'worktrees', 'collapsed-symlink-wt'),
      ),
    ).toBe(false);
  });

  it('refuses migration when a tracked file replaced by a directory hides ignored content', async () => {
    const repoA = path.join(root, 'deleted-to-dir-repo');
    initRepo(repoA, 'deleted-to-dir-seed');
    writeFileSync(path.join(repoA, 'foo'), 'file\n');
    writeFileSync(path.join(repoA, '.gitignore'), 'foo/\n');
    git(repoA, ['add', '.gitignore', 'foo']);
    git(repoA, ['commit', '-m', 'add foo and ignore dir']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const sibling = path.join(root, 'deleted-to-dir-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(
      repoA,
      'deleted-to-dir-wt',
      baseCommit,
    );
    rmSync(path.join(worktree.path, 'foo'));
    mkdirSync(path.join(worktree.path, 'foo'));
    writeFileSync(path.join(worktree.path, 'foo', 'secret.env'), 'SECRET=1\n');
    const source = await seedSession(
      {
        workspaceDir: repoA,
        slug: 'deleted-to-dir-wt',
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
    expect(
      readFileSync(path.join(worktree.path, 'foo', 'secret.env'), 'utf8'),
    ).toBe('SECRET=1\n');
    expect(
      existsSync(path.join(sibling, '.qwen', 'worktrees', 'deleted-to-dir-wt')),
    ).toBe(false);
  });

  it('keeps the source auto branch when a separate clone already has that branch', async () => {
    const repoA = path.join(root, 'branch-collision-repo');
    const baseCommit = initRepo(repoA, 'branch-collision-seed');
    const repoB = path.join(root, 'branch-collision-clone');
    git(root, ['clone', repoA, repoB]);
    const worktree = await createWorktree(repoA, 'collide-wt', baseCommit);
    const sourceHead = git(worktree.path, ['rev-parse', 'HEAD']);
    writeFileSync(path.join(repoB, 'target-only.txt'), 'target\n');
    git(repoB, ['add', 'target-only.txt']);
    git(repoB, ['commit', '-m', 'target branch commit']);
    const targetBranchHead = git(repoB, ['rev-parse', 'HEAD']);
    git(repoB, ['branch', worktree.branch, 'HEAD']);
    const source = await seedSession(
      {
        workspaceDir: repoA,
        slug: 'collide-wt',
        worktreePath: worktree.path,
        worktreeBranch: worktree.branch,
        baseCommit,
      },
      runtimeBaseDir,
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await moveDaemonSession({
      sessionIds: [SESSION_ID],
      source,
      target,
      bridge: makeIdleBridge(),
      assertCanMutate: () => {},
    });

    expect(result.worktreeOutcome).toBe('migrated');
    expect(result.worktree?.branch).toBe('');
    expect(git(repoA, ['rev-parse', `refs/heads/${worktree.branch}`])).toBe(
      sourceHead,
    );
    expect(git(repoB, ['rev-parse', `refs/heads/${worktree.branch}`])).toBe(
      targetBranchHead,
    );
    expect(existsSync(worktree.path)).toBe(false);
  });

  it('refuses same-repo migration when a file is ignored only via GIT_CONFIG_GLOBAL', async () => {
    const repoA = path.join(root, 'global-ignored-repo');
    const baseCommit = initRepo(repoA, 'global-ignored-seed');
    const sibling = path.join(root, 'global-ignored-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(
      repoA,
      'global-ignored-wt',
      baseCommit,
    );
    const secretPath = path.join(worktree.path, 'secret.txt');
    writeFileSync(secretPath, 'secret\n');
    const excludesPath = path.join(root, 'global-excludes');
    writeFileSync(excludesPath, 'secret.txt\n');
    const configPath = path.join(root, 'global.gitconfig');
    writeFileSync(configPath, `[core]\n\texcludesFile = ${excludesPath}\n`);
    const previousGlobal = process.env['GIT_CONFIG_GLOBAL'];
    process.env['GIT_CONFIG_GLOBAL'] = configPath;
    try {
      const source = await seedSession(
        {
          workspaceDir: repoA,
          slug: 'global-ignored-wt',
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
      expect(existsSync(worktree.path)).toBe(true);
      expect(readFileSync(secretPath, 'utf8')).toBe('secret\n');
      expect(
        existsSync(
          path.join(sibling, '.qwen', 'worktrees', 'global-ignored-wt'),
        ),
      ).toBe(false);
    } finally {
      if (previousGlobal === undefined) {
        delete process.env['GIT_CONFIG_GLOBAL'];
      } else {
        process.env['GIT_CONFIG_GLOBAL'] = previousGlobal;
      }
    }
  });
});
