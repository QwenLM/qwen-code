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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GitWorktreeService,
  createWorktreeSessionMarkerExclusive,
  worktreeHasWork,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionMoveError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';

import {
  SESSION_ID,
  createWorktree,
  git,
  initRepo,
  runMove,
  seedWorktreeSession,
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
      const source = await seedWorktreeSession(
        repoA,
        srcWt,
        branch,
        baseCommit,
        runtimeBaseDir,
        { slug },
      );
      const target = new SessionService(repoB, { runtimeBaseDir });

      const result = await runMove(source, target);

      expect(result.worktreeOutcome).toBe('migrated');
      expect(existsSync(result.worktree!.path)).toBe(true);
      expect(
        readFileSync(path.join(result.worktree!.path, 'README.md'), 'utf8'),
      ).toContain('\r\n');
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
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'dotdot-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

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
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'diff-driver-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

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
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'ignored-symlink-wt' },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    await expect(runMove(source, target)).rejects.toSatisfy(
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
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'collapsed-symlink-wt' },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    await expect(runMove(source, target)).rejects.toSatisfy(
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
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'deleted-to-dir-wt' },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    await expect(runMove(source, target)).rejects.toSatisfy(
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
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'collide-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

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
      const source = await seedWorktreeSession(
        repoA,
        worktree.path,
        worktree.branch,
        baseCommit,
        runtimeBaseDir,
        { slug: 'global-ignored-wt' },
      );
      const target = new SessionService(sibling, { runtimeBaseDir });

      await expect(runMove(source, target)).rejects.toSatisfy(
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

  it('blocks repository-configured ssh helpers during separate-clone fetch', async () => {
    const repoA = path.join(root, 'fetch-guard-repo');
    const baseCommit = initRepo(repoA, 'fetch-guard-seed');
    const repoB = path.join(root, 'fetch-guard-clone');
    git(root, ['clone', repoA, repoB]);
    const sentinel = path.join(root, 'ssh-ran');
    git(repoB, ['config', 'core.sshCommand', `touch '${sentinel}'`]);
    git(repoB, ['config', 'protocol.ssh.allow', 'always']);
    git(repoB, ['config', 'url.ssh://fake/repo.insteadOf', '/']);
    const worktree = await createWorktree(repoA, 'fetch-guard-wt', baseCommit);
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'fetch-guard-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const error = await runMove(source, target).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(SessionMoveError);
    expect((error as SessionMoveError).reason).toBe('worktree_conflict');
    expect((error as Error).message).not.toContain(root);
    expect(existsSync(sentinel)).toBe(false);
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('refuses migration when repository filters are active on tracked files', async () => {
    const repoA = path.join(root, 'filter-repo');
    initRepo(repoA, 'filter-seed');
    writeFileSync(path.join(repoA, '.gitattributes'), '*.txt filter=evil\n');
    writeFileSync(path.join(repoA, 'note.txt'), 'initial\n');
    git(repoA, ['add', '.gitattributes', 'note.txt']);
    git(repoA, ['commit', '-m', 'add filter files']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const repoB = path.join(root, 'filter-clone');
    git(root, ['clone', repoA, repoB]);
    const worktree = await createWorktree(repoA, 'filter-wt', baseCommit);
    const cleanSentinel = path.join(root, 'filter-clean-ran');
    const smudgeSentinel = path.join(root, 'filter-smudge-ran');
    const cleanScript = path.join(root, 'clean.sh');
    const smudgeScript = path.join(root, 'smudge.sh');
    writeFileSync(cleanScript, `#!/bin/sh\ntouch '${cleanSentinel}'\ncat\n`);
    writeFileSync(smudgeScript, `#!/bin/sh\ntouch '${smudgeSentinel}'\ncat\n`);
    chmodSync(cleanScript, 0o755);
    chmodSync(smudgeScript, 0o755);
    for (const repo of [repoA, repoB]) {
      git(repo, ['config', 'filter.evil.clean', cleanScript]);
      git(repo, ['config', 'filter.evil.smudge', smudgeScript]);
      git(repo, ['config', 'filter.evil.required', 'true']);
    }
    writeFileSync(path.join(worktree.path, 'note.txt'), 'edited\n');
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'filter-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    await expect(runMove(source, target)).rejects.toMatchObject({
      reason: 'worktree_conflict',
    });
    expect(existsSync(cleanSentinel)).toBe(false);
    expect(existsSync(smudgeSentinel)).toBe(false);
    expect(existsSync(worktree.path)).toBe(true);
    expect(readFileSync(path.join(worktree.path, 'note.txt'), 'utf8')).toBe(
      'edited\n',
    );
  });

  it('keeps a clean cross-repo source worktree containing an untracked symlink', async () => {
    const repoA = path.join(root, 'symlink-keep-repo');
    const baseCommit = initRepo(repoA, 'symlink-keep-seed');
    const repoB = path.join(root, 'symlink-keep-target');
    initRepo(repoB, 'symlink-keep-target-seed');
    const worktree = await createWorktree(repoA, 'symlink-keep-wt', baseCommit);
    const linkPath = path.join(worktree.path, 'mylink');
    symlinkSync('README.md', linkPath);
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'symlink-keep-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_kept_source');
    expect(result.preservedWorktreePath).toBe(worktree.path);
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
  });

  it('cleans a clean detached cross-repo worktree whose head is tag-only', async () => {
    const repoA = path.join(root, 'tag-base-repo');
    initRepo(repoA, 'tag-base-seed');
    git(repoA, ['checkout', '-q', '-b', 'tag-temp']);
    writeFileSync(path.join(repoA, 'tagged.txt'), 'tagged\n');
    git(repoA, ['add', 'tagged.txt']);
    git(repoA, ['commit', '-qm', 'tag-only commit']);
    const taggedCommit = git(repoA, ['rev-parse', 'HEAD']);
    git(repoA, ['tag', 'tag-only-base', taggedCommit]);
    git(repoA, ['checkout', '-q', 'main']);
    git(repoA, ['branch', '-D', 'tag-temp']);
    const worktree = await createWorktree(
      repoA,
      'tag-base-wt',
      taggedCommit,
      true,
    );
    const repoB = path.join(root, 'tag-base-target');
    initRepo(repoB, 'tag-base-target-seed');
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch ?? '',
      taggedCommit,
      runtimeBaseDir,
      { slug: 'tag-base-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_cleaned_source');
    expect(existsSync(worktree.path)).toBe(false);
  });

  it('preserves a shared-branch source that changes during branch transfer', async () => {
    const repoA = path.join(root, 'late-shared-repo');
    const baseCommit = initRepo(repoA, 'late-shared-seed');
    const sibling = path.join(root, 'late-shared-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(repoA, 'late-shared-wt', baseCommit);
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'late-shared-wt' },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });
    const prototype = GitWorktreeService.prototype as unknown as {
      detachCheckout: (
        this: GitWorktreeService,
        checkout: string,
      ) => Promise<unknown>;
    };
    const originalDetach = prototype.detachCheckout;
    const detachSpy = vi
      .spyOn(prototype, 'detachCheckout')
      .mockImplementation(async function (
        this: GitWorktreeService,
        checkout: string,
      ) {
        writeFileSync(path.join(checkout, 'late-edit.txt'), 'late\n');
        return originalDetach.call(this, checkout);
      });
    try {
      const result = await runMove(source, target);

      expect(result.worktreeOutcome).toBe('migrated');
      expect(result.preservedWorktreePath).toBe(worktree.path);
      expect(result.worktree?.branch).toBe(worktree.branch);
      expect(existsSync(path.join(worktree.path, 'late-edit.txt'))).toBe(true);
    } finally {
      detachSpy.mockRestore();
    }
  });

  it('ignores empty legacy worktreeBase fields and records the moved head', async () => {
    const repoA = path.join(root, 'empty-base-repo');
    const baseCommit = initRepo(repoA, 'empty-base-seed');
    const sibling = path.join(root, 'empty-base-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(repoA, 'empty-base-wt', baseCommit);
    writeFileSync(path.join(worktree.path, 'extra.txt'), 'extra\n');
    git(worktree.path, ['add', 'extra.txt']);
    git(worktree.path, ['commit', '-qm', 'extra commit']);
    const movedHead = git(worktree.path, ['rev-parse', 'HEAD']);
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'empty-base-wt' },
    );
    const sidecarPath = source.getWorktreeSessionPath(SESSION_ID);
    const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8')) as Record<
      string,
      unknown
    >;
    sidecar['worktreeBase'] = '';
    sidecar['originalHeadCommit'] = '';
    writeFileSync(sidecarPath, JSON.stringify(sidecar));
    const target = new SessionService(sibling, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    expect(result.worktree?.baseCommit).toBe(movedHead);
  });

  it('blocks repository hooks during shared-branch detach', async () => {
    const repoA = path.join(root, 'detach-guard-repo');
    initRepo(repoA, 'detach-guard-seed');
    mkdirSync(path.join(repoA, '.husky'), { recursive: true });
    const hookSentinel = path.join(root, 'detach-hook-ran');
    const hookPath = path.join(repoA, '.husky', 'post-checkout');
    writeFileSync(hookPath, `#!/bin/sh\ntouch '${hookSentinel}'\n`);
    chmodSync(hookPath, 0o755);
    git(repoA, ['add', '.husky/post-checkout']);
    git(repoA, ['commit', '-qm', 'add hook file']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const sibling = path.join(root, 'detach-guard-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(repoA, 'detach-guard-wt', baseCommit);
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'detach-guard-wt' },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    expect(existsSync(hookSentinel)).toBe(false);
  });

  it('refuses a deleted tracked directory replacement hiding ignored content', async () => {
    if (process.platform === 'win32') return;
    const repoA = path.join(root, 'pathspec-dir-repo');
    initRepo(repoA, 'pathspec-dir-seed');
    const magicName = ':(top,literal)evil';
    writeFileSync(path.join(repoA, magicName), 'tracked\n');
    writeFileSync(path.join(repoA, '.gitignore'), `${magicName}/\n`);
    git(repoA, ['--literal-pathspecs', 'add', '.gitignore', magicName]);
    git(repoA, ['commit', '-qm', 'add pathspec magic file']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const sibling = path.join(root, 'pathspec-dir-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(repoA, 'pathspec-dir-wt', baseCommit);
    const replacedPath = path.join(worktree.path, magicName);
    rmSync(replacedPath, { force: true });
    mkdirSync(replacedPath, { recursive: true });
    writeFileSync(path.join(replacedPath, 'secret.env'), 'keep\n');
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'pathspec-dir-wt' },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    await expect(runMove(source, target)).rejects.toMatchObject({
      reason: 'worktree_conflict',
    });
    expect(existsSync(path.join(replacedPath, 'secret.env'))).toBe(true);
  });

  it('blocks core.alternateRefsCommand during separate-clone fetch', async () => {
    const repoA = path.join(root, 'altcmd-repo');
    const baseCommit = initRepo(repoA, 'altcmd-seed');
    const repoB = path.join(root, 'altcmd-clone');
    git(root, ['clone', repoA, repoB]);
    mkdirSync(path.join(repoB, '.git', 'objects', 'info'), {
      recursive: true,
    });
    writeFileSync(
      path.join(repoB, '.git', 'objects', 'info', 'alternates'),
      `${path.join(repoA, '.git', 'objects')}\n`,
    );
    const sentinel = path.join(root, 'altcmd-ran');
    git(repoB, [
      'config',
      'core.alternateRefsCommand',
      `touch '${sentinel}'; echo`,
    ]);
    const worktree = await createWorktree(repoA, 'altcmd-wt', baseCommit);
    writeFileSync(path.join(worktree.path, 'extra.txt'), 'extra\n');
    git(worktree.path, ['add', 'extra.txt']);
    git(worktree.path, ['commit', '-qm', 'exclusive commit']);
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'altcmd-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    expect(existsSync(sentinel)).toBe(false);
  });

  it('does not execute filters when removing a clean cross-repo worktree', async () => {
    const repoA = path.join(root, 'remove-filter-repo');
    initRepo(repoA, 'remove-filter-seed');
    writeFileSync(path.join(repoA, '.gitattributes'), '*.txt filter=evil\n');
    writeFileSync(path.join(repoA, 'note.txt'), 'initial\n');
    git(repoA, ['add', '.gitattributes', 'note.txt']);
    git(repoA, ['commit', '-qm', 'add filter files']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const repoB = path.join(root, 'remove-filter-target');
    initRepo(repoB, 'remove-filter-target-seed');
    const worktree = await createWorktree(
      repoA,
      'remove-filter-wt',
      baseCommit,
    );
    const cleanSentinel = path.join(root, 'remove-filter-clean-ran');
    const smudgeSentinel = path.join(root, 'remove-filter-smudge-ran');
    const cleanScript = path.join(root, 'remove-clean.sh');
    const smudgeScript = path.join(root, 'remove-smudge.sh');
    writeFileSync(cleanScript, `#!/bin/sh\ntouch '${cleanSentinel}'\ncat\n`);
    writeFileSync(smudgeScript, `#!/bin/sh\ntouch '${smudgeSentinel}'\ncat\n`);
    chmodSync(cleanScript, 0o755);
    chmodSync(smudgeScript, 0o755);
    git(repoA, ['config', 'filter.evil.clean', cleanScript]);
    git(repoA, ['config', 'filter.evil.smudge', smudgeScript]);
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'remove-filter-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_cleaned_source');
    expect(existsSync(worktree.path)).toBe(false);
    expect(existsSync(cleanSentinel)).toBe(false);
    expect(existsSync(smudgeSentinel)).toBe(false);
  });

  it('cleans a legacy tag-base worktree whose sidecar omits worktreeBase', async () => {
    const repoA = path.join(root, 'legacy-tag-repo');
    const baseCommit = initRepo(repoA, 'legacy-tag-seed');
    git(repoA, ['checkout', '-q', '-b', 'legacy-tag-temp']);
    writeFileSync(path.join(repoA, 'tagged.txt'), 'tagged\n');
    git(repoA, ['add', 'tagged.txt']);
    git(repoA, ['commit', '-qm', 'tag-only commit']);
    const taggedCommit = git(repoA, ['rev-parse', 'HEAD']);
    git(repoA, ['tag', 'legacy-tag-base', taggedCommit]);
    git(repoA, ['checkout', '-q', 'main']);
    git(repoA, ['branch', '-D', 'legacy-tag-temp']);
    const worktree = await createWorktree(repoA, 'legacy-tag-wt', taggedCommit);
    const repoB = path.join(root, 'legacy-tag-target');
    initRepo(repoB, 'legacy-tag-target-seed');
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'legacy-tag-wt' },
    );
    const sidecarPath = source.getWorktreeSessionPath(SESSION_ID);
    const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8')) as Record<
      string,
      unknown
    >;
    delete sidecar['worktreeBase'];
    writeFileSync(sidecarPath, JSON.stringify(sidecar));
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_cleaned_source');
    expect(existsSync(worktree.path)).toBe(false);
  });

  it('keeps a cross-repo worktree when its branch is the only ref to HEAD', async () => {
    const repoA = path.join(root, 'only-ref-repo');
    const baseCommit = initRepo(repoA, 'only-ref-seed');
    const worktree = await createWorktree(repoA, 'only-ref-wt', baseCommit);
    writeFileSync(path.join(repoA, 'amended.txt'), 'amended\n');
    git(repoA, ['add', 'amended.txt']);
    git(repoA, ['commit', '--amend', '-qm', 'amended main']);
    const repoB = path.join(root, 'only-ref-target');
    initRepo(repoB, 'only-ref-target-seed');
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'only-ref-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_kept_source');
    expect(result.preservedWorktreePath).toBe(worktree.path);
    expect(existsSync(worktree.path)).toBe(true);
    expect(git(repoA, ['rev-parse', `refs/heads/${worktree.branch}`])).toBe(
      baseCommit,
    );
  });

  it('keeps a cross-repo worktree containing a deeply nested ignored Git repo', async () => {
    const repoA = path.join(root, 'deep-nested-repo');
    initRepo(repoA, 'deep-nested-seed');
    writeFileSync(path.join(repoA, '.gitignore'), '.qwen/\n');
    git(repoA, ['add', '.gitignore']);
    git(repoA, ['commit', '-qm', 'ignore qwen dir']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const worktree = await createWorktree(repoA, 'deep-nested-wt', baseCommit);
    const nested = path.join(worktree.path, '.qwen', 'worktrees', 'foo', 'bar');
    mkdirSync(nested, { recursive: true });
    git(nested, ['init', '-q', '-b', 'main']);
    git(nested, ['config', 'user.email', 'test@example.com']);
    git(nested, ['config', 'user.name', 'Test User']);
    writeFileSync(path.join(nested, 'secret.txt'), 'secret\n');
    git(nested, ['add', 'secret.txt']);
    git(nested, ['commit', '-qm', 'nested commit']);
    writeFileSync(path.join(nested, 'wip.txt'), 'wip\n');
    const repoB = path.join(root, 'deep-nested-target');
    initRepo(repoB, 'deep-nested-target-seed');
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'deep-nested-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_kept_source');
    expect(result.preservedWorktreePath).toBe(worktree.path);
    expect(existsSync(path.join(nested, 'wip.txt'))).toBe(true);
  });

  it('preserves a PR-backed pr-<N> worktree slug when it is free', async () => {
    const repoA = path.join(root, 'pr-slug-repo');
    const baseCommit = initRepo(repoA, 'pr-slug-seed');
    const sibling = path.join(root, 'pr-slug-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const service = new GitWorktreeService(repoA);
    const created = await service.createUserWorktree('pr-123', baseCommit, {
      detached: true,
      prBacked: true,
    });
    expect(created.success).toBe(true);
    const worktree = created.worktree!;
    await createWorktreeSessionMarkerExclusive(worktree.path, SESSION_ID);
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      '',
      baseCommit,
      runtimeBaseDir,
      { slug: 'pr-123' },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    expect(result.worktree?.slug).toBe('pr-123');
    expect(result.worktree?.path).toContain(`${path.sep}pr-123`);
  });

  it('honours waiveSymlinks:false for a collapsed ignored directory', async () => {
    const repoA = path.join(root, 'waive-symlink-repo');
    initRepo(repoA, 'waive-symlink-seed');
    writeFileSync(path.join(repoA, '.gitignore'), '.qwen/\n');
    git(repoA, ['add', '.gitignore']);
    git(repoA, ['commit', '-qm', 'ignore qwen dir']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const worktree = await createWorktree(
      repoA,
      'waive-symlink-wt',
      baseCommit,
    );
    mkdirSync(path.join(worktree.path, '.qwen', 'tmp'), { recursive: true });
    writeFileSync(path.join(worktree.path, '.qwen', 'tmp', 'scratch'), 'x');
    symlinkSync('../README.md', path.join(worktree.path, '.qwen', 'link'));

    await expect(
      worktreeHasWork(worktree.path, undefined, { waiveSymlinks: false }),
    ).resolves.toBe(true);
  });

  it('refuses separate-clone migration when checkout conversion config differs', async () => {
    const repoA = path.join(root, 'conv-repo');
    const baseCommit = initRepo(repoA, 'conv-seed');
    const repoB = path.join(root, 'conv-clone');
    git(root, ['clone', repoA, repoB]);
    git(repoA, ['config', 'core.autocrlf', 'true']);
    git(repoB, ['config', 'core.autocrlf', 'false']);
    const worktree = await createWorktree(repoA, 'conv-wt', baseCommit);
    expect(
      readFileSync(path.join(worktree.path, 'README.md'), 'utf8'),
    ).toContain('\r\n');
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'conv-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    await expect(runMove(source, target)).rejects.toMatchObject({
      reason: 'worktree_conflict',
    });
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('ignores target working-tree attributes for filters absent from the moved tree', async () => {
    const repoA = path.join(root, 'target-attr-repo');
    const baseCommit = initRepo(repoA, 'target-attr-seed');
    const worktree = await createWorktree(repoA, 'target-attr-wt', baseCommit);
    writeFileSync(path.join(repoA, '.gitattributes'), '*.md filter=evil\n');
    git(repoA, ['add', '.gitattributes']);
    git(repoA, ['commit', '-qm', 'add filter attributes later']);
    const sibling = path.join(root, 'target-attr-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const cleanSentinel = path.join(root, 'target-attr-clean-ran');
    const cleanScript = path.join(root, 'target-attr-clean.sh');
    writeFileSync(cleanScript, `#!/bin/sh\ntouch '${cleanSentinel}'\ncat\n`);
    chmodSync(cleanScript, 0o755);
    git(repoA, ['config', 'filter.evil.clean', cleanScript]);
    git(repoA, ['config', 'filter.evil.smudge', cleanScript]);
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'target-attr-wt' },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    expect(existsSync(cleanSentinel)).toBe(false);
  });

  it('migrates a worktree with a non-ASCII disposable ignored directory', async () => {
    const repoA = path.join(root, 'cjk-repo');
    initRepo(repoA, 'cjk-seed');
    writeFileSync(path.join(repoA, '.gitignore'), 'node_modules/\n');
    git(repoA, ['add', '.gitignore']);
    git(repoA, ['commit', '-qm', 'ignore node_modules']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const sibling = path.join(root, 'cjk-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(repoA, 'cjk-wt', baseCommit);
    mkdirSync(path.join(worktree.path, '日本', 'node_modules', 'x'), {
      recursive: true,
    });
    writeFileSync(
      path.join(worktree.path, '日本', 'node_modules', 'x', 'a.js'),
      'a\n',
    );
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'cjk-wt' },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    expect(existsSync(worktree.path)).toBe(false);
  });

  it('keeps a detached cross-repo worktree when HEAD loses all refs to it', async () => {
    const repoA = path.join(root, 'detached-only-repo');
    const baseCommit = initRepo(repoA, 'detached-only-seed');
    const worktree = await createWorktree(
      repoA,
      'detached-only-wt',
      baseCommit,
      true,
    );
    writeFileSync(path.join(repoA, 'amended.txt'), 'amended\n');
    git(repoA, ['add', 'amended.txt']);
    git(repoA, ['commit', '--amend', '-qm', 'amended main']);
    const repoB = path.join(root, 'detached-only-target');
    initRepo(repoB, 'detached-only-target-seed');
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      '',
      baseCommit,
      runtimeBaseDir,
      { slug: 'detached-only-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_kept_source');
    expect(result.preservedWorktreePath).toBe(worktree.path);
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('preserves an ignored symlink named like a disposable entry', async () => {
    const repoA = path.join(root, 'disposable-symlink-repo');
    initRepo(repoA, 'disposable-symlink-seed');
    writeFileSync(path.join(repoA, '.gitignore'), 'node_modules\n');
    git(repoA, ['add', '.gitignore']);
    git(repoA, ['commit', '-qm', 'ignore node_modules']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const sibling = path.join(root, 'disposable-symlink-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(
      repoA,
      'disposable-symlink-wt',
      baseCommit,
    );
    const external = path.join(root, 'external-node-modules');
    mkdirSync(external, { recursive: true });
    symlinkSync(external, path.join(worktree.path, 'node_modules'));
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'disposable-symlink-wt' },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    await expect(
      worktreeHasWork(worktree.path, undefined, { waiveSymlinks: false }),
    ).resolves.toBe(true);
    await expect(runMove(source, target)).rejects.toMatchObject({
      reason: 'worktree_conflict',
    });
    expect(existsSync(path.join(worktree.path, 'node_modules'))).toBe(true);
  });

  it('treats equivalent boolean conversion configs as equal', async () => {
    const repoA = path.join(root, 'conv-bool-repo');
    const baseCommit = initRepo(repoA, 'conv-bool-seed');
    const repoB = path.join(root, 'conv-bool-clone');
    git(root, ['clone', repoA, repoB]);
    git(repoA, ['config', 'core.autocrlf', 'true']);
    git(repoB, ['config', 'core.autocrlf', 'yes']);
    const worktree = await createWorktree(repoA, 'conv-bool-wt', baseCommit);
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'conv-bool-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    expect(
      readFileSync(path.join(result.worktree!.path, 'README.md'), 'utf8'),
    ).toContain('\r\n');
  });

  it('refuses migration when repo-local eol attributes differ', async () => {
    const repoA = path.join(root, 'conv-attr-repo');
    const baseCommit = initRepo(repoA, 'conv-attr-seed');
    const repoB = path.join(root, 'conv-attr-clone');
    git(root, ['clone', repoA, repoB]);
    mkdirSync(path.join(repoA, '.git', 'info'), { recursive: true });
    writeFileSync(
      path.join(repoA, '.git', 'info', 'attributes'),
      '*.md text eol=crlf\n',
    );
    const worktree = await createWorktree(repoA, 'conv-attr-wt', baseCommit);
    const source = await seedWorktreeSession(
      repoA,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'conv-attr-wt' },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

    await expect(runMove(source, target)).rejects.toMatchObject({
      reason: 'worktree_conflict',
    });
    expect(existsSync(worktree.path)).toBe(true);
  });
});
