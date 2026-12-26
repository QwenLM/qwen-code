/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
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
import {
  readWorktreeSession,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { moveDaemonSession, sessionMoveIds } from './session-archive.js';
import {
  classifyRepoRelationship,
  normalizeGitRemoteUrl,
} from './session-move-worktree.js';
import {
  SESSION_ID,
  createWorktree,
  git,
  initRepo,
  makeIdleBridge,
  runMove,
  seedWorktreeSession,
  writeSessionTranscript,
} from './session-move-worktree.test-support.js';

describe('session-move-worktree', () => {
  let root: string;
  let runtimeBaseDir: string;

  function seedSource(
    repo: string,
    checkout: string,
    branch: string,
    base: string,
  ) {
    return seedWorktreeSession(repo, checkout, branch, base, runtimeBaseDir);
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'qwen-move-wt-')));
    runtimeBaseDir = path.join(root, 'runtime');
    mkdirSync(runtimeBaseDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('classifies shared_common_dir, separate_clone, and different_repo accurately', async () => {
    const repoA = path.join(root, 'repo-a');
    initRepo(repoA);
    const linkedB = path.join(root, 'repo-a-linked');
    git(repoA, ['worktree', 'add', '-b', 'sibling', linkedB, 'main']);

    const cloneC = path.join(root, 'repo-a-clone');
    git(root, ['clone', repoA, cloneC]);

    const repoOther = path.join(root, 'repo-other');
    initRepo(repoOther);

    const plainDir = path.join(root, 'plain');
    mkdirSync(plainDir, { recursive: true });

    await expect(classifyRepoRelationship(repoA, linkedB)).resolves.toBe(
      'shared_common_dir',
    );
    await expect(classifyRepoRelationship(repoA, cloneC)).resolves.toBe(
      'separate_clone',
    );
    await expect(classifyRepoRelationship(repoA, repoOther)).resolves.toBe(
      'different_repo',
    );
    await expect(classifyRepoRelationship(repoA, plainDir)).resolves.toBe(
      'different_repo',
    );
    expect(normalizeGitRemoteUrl('git@github.com:QwenLM/qwen-code.git')).toBe(
      'ssh://git@github.com:22./QwenLM/qwen-code',
    );
    expect(normalizeGitRemoteUrl('https://github.com/QwenLM/qwen-code/')).toBe(
      'https://github.com:443/QwenLM/qwen-code',
    );
    expect(normalizeGitRemoteUrl('ssh://git@example.org:22/a.git')).toBe(
      normalizeGitRemoteUrl('git@example.org:/a.git'),
    );
    expect(normalizeGitRemoteUrl('https://example.org:8443/a.git')).toBe(
      'https://example.org:8443/a',
    );
    expect(normalizeGitRemoteUrl('alice@example.org:repo.git')).not.toBe(
      normalizeGitRemoteUrl('bob@example.org:repo.git'),
    );
    expect(normalizeGitRemoteUrl('http://example.org/team/repo.git')).not.toBe(
      normalizeGitRemoteUrl('https://example.org/team/repo.git'),
    );
    expect(normalizeGitRemoteUrl('git@[::1]:/repo.git')).toBe(
      normalizeGitRemoteUrl('ssh://git@[::1]:22/repo.git'),
    );
    expect(normalizeGitRemoteUrl('git@host:repo')).not.toBe(
      normalizeGitRemoteUrl('git@host:/repo'),
    );
    expect(normalizeGitRemoteUrl('git@host:/repo')).toBe(
      normalizeGitRemoteUrl('ssh://git@host/repo'),
    );
    expect(normalizeGitRemoteUrl('/tmp/bare.git')).not.toBeNull();
    expect(normalizeGitRemoteUrl('/tmp/bare.git')).toBe(
      normalizeGitRemoteUrl('file:///tmp/bare.git'),
    );
    expect(normalizeGitRemoteUrl('/tmp/a.git')).not.toBe(
      normalizeGitRemoteUrl('/tmp/a'),
    );
    expect(normalizeGitRemoteUrl('/tmp/a#b/repo')).not.toBe(
      normalizeGitRemoteUrl('/tmp/a'),
    );
    expect(normalizeGitRemoteUrl('/tmp/a b')).toBe(
      normalizeGitRemoteUrl('file:///tmp/a%20b'),
    );

    git(repoA, ['commit', '--allow-empty', '-qm', 'second commit']);
    const bare = path.join(root, 'local-origin.git');
    git(root, ['clone', '--bare', repoA, bare]);
    const localSource = path.join(root, 'local-source');
    git(root, ['clone', bare, localSource]);
    const localShallow = path.join(root, 'local-shallow');
    git(root, ['clone', '--depth=1', `file://${bare}`, localShallow]);
    git(localShallow, ['remote', 'set-url', 'origin', bare]);
    await expect(
      classifyRepoRelationship(localSource, localShallow),
    ).resolves.toBe('separate_clone');
  });

  it('resolves relative origins from the checkout root for shallow clones', async () => {
    const origin = path.join(root, 'origin.git');
    const source = path.join(root, 'source');
    const dest = path.join(root, 'dest');
    const workspace = path.join(dest, 'pkg');
    const other = path.join(dest, 'origin.git');
    initRepo(origin, 'original');
    git(origin, ['commit', '--allow-empty', '-m', 'second']);
    git(root, ['clone', origin, source]);
    git(root, ['clone', '--no-local', '--depth=1', origin, dest]);
    git(dest, ['remote', 'set-url', 'origin', '../origin.git']);
    mkdirSync(workspace);
    initRepo(other, 'unrelated');
    git(other, ['remote', 'add', 'origin', other]);
    await expect(classifyRepoRelationship(other, workspace)).resolves.toBe(
      'different_repo',
    );
    await expect(classifyRepoRelationship(source, workspace)).resolves.toBe(
      'separate_clone',
    );
    const relocated = path.join(dest, 'mirror.git');
    renameSync(origin, relocated);
    git(source, ['remote', 'set-url', 'origin', relocated]);
    git(dest, ['remote', 'set-url', 'origin', 'mirror.git']);
    await expect(classifyRepoRelationship(source, workspace)).resolves.toBe(
      'separate_clone',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'keeps literal backslashes in POSIX origins',
    () => {
      const origin = normalizeGitRemoteUrl('/tmp/team\\repo.git');
      expect(origin).toBe(normalizeGitRemoteUrl('file:///tmp/team%5Crepo.git'));
      expect(origin).not.toBe(normalizeGitRemoteUrl('/tmp/team/repo.git'));
    },
  );

  it('migrates branch, exclusive commits, dirty edits, and untracked files across linked workspaces sharing .git', async () => {
    const repoMain = path.join(root, 'qwen-code');
    const baseCommit = initRepo(repoMain);
    const siblingWorkspace = path.join(root, 'qwen-code-x1');
    git(repoMain, [
      'worktree',
      'add',
      '-b',
      'x1-main',
      siblingWorkspace,
      'main',
    ]);

    const srcWtPathWt = await createWorktree(
      repoMain,
      'feat-move',
      baseCommit,
      false,
    );
    const srcWtPath = srcWtPathWt.path;
    const srcBranch = srcWtPathWt.branch;

    // Exclusive commit + unstaged edit + untracked file
    writeFileSync(path.join(srcWtPath, 'committed.txt'), 'committed work\n');
    git(srcWtPath, ['add', 'committed.txt']);
    git(srcWtPath, ['commit', '-m', 'exclusive work']);
    const headCommit = git(srcWtPath, ['rev-parse', 'HEAD']);
    writeFileSync(path.join(srcWtPath, 'README.md'), 'edited locally\n');
    writeFileSync(path.join(srcWtPath, 'notes.txt'), 'untracked note\n');

    const target = new SessionService(siblingWorkspace, { runtimeBaseDir });
    const source = await seedSource(repoMain, srcWtPath, srcBranch, baseCommit);

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    expect(result.worktree).toBeDefined();
    expect(result.worktree?.branch).toBe(srcBranch);
    expect(result.worktree?.slug).toBe('feat-move');
    const dstWtPath = result.worktree!.path;
    expect(dstWtPath.startsWith(siblingWorkspace)).toBe(true);
    expect(existsSync(srcWtPath)).toBe(false);
    expect(existsSync(dstWtPath)).toBe(true);

    expect(git(dstWtPath, ['rev-parse', 'HEAD'])).toBe(headCommit);
    expect(git(dstWtPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(
      srcBranch,
    );
    expect(readFileSync(path.join(dstWtPath, 'committed.txt'), 'utf8')).toBe(
      'committed work\n',
    );
    expect(readFileSync(path.join(dstWtPath, 'README.md'), 'utf8')).toBe(
      'edited locally\n',
    );
    expect(readFileSync(path.join(dstWtPath, 'notes.txt'), 'utf8')).toBe(
      'untracked note\n',
    );

    expect(existsSync(source.getWorktreeSessionPath(SESSION_ID))).toBe(false);
    const dstSidecar = await readWorktreeSession(
      target.getWorktreeSessionPath(SESSION_ID),
    );
    expect(dstSidecar?.slug).toBe('feat-move');
    expect(dstSidecar?.worktreePath).toBe(dstWtPath);
    expect(dstSidecar?.worktreeBranch).toBe(srcBranch);
    expect(dstSidecar?.workspaceCwd).toBe(siblingWorkspace);
    const listedTarget = await target.listSessions();
    expect(listedTarget.items.map((item) => item.sessionId)).toEqual([
      SESSION_ID,
    ]);
  });

  it('migrates commits, branch, staged+unstaged edits, and untracked files across separate clones of the same repo', async () => {
    const repoA = path.join(root, 'clone-a');
    const baseCommit = initRepo(repoA);
    const repoB = path.join(root, 'clone-b');
    git(root, ['clone', repoA, repoB]);

    const srcWtPath = (
      await createWorktree(repoA, 'separate-wt', baseCommit, true)
    ).path;
    git(srcWtPath, ['checkout', '-b', 'feat/cross-clone']);

    writeFileSync(path.join(srcWtPath, 'feature.ts'), 'export const x = 1;\n');
    git(srcWtPath, ['add', 'feature.ts']);
    git(srcWtPath, ['commit', '-m', 'add feature']);
    const headCommit = git(srcWtPath, ['rev-parse', 'HEAD']);

    // Staged + unstaged edits on the same file + untracked file
    writeFileSync(path.join(srcWtPath, 'feature.ts'), 'export const x = 2;\n');
    git(srcWtPath, ['add', 'feature.ts']);
    writeFileSync(
      path.join(srcWtPath, 'feature.ts'),
      'export const x = 2;\nexport const y = 3;\n',
    );
    writeFileSync(path.join(srcWtPath, 'scratch.log'), 'hello\n');

    const target = new SessionService(repoB, { runtimeBaseDir });
    const source = await seedSource(
      repoA,
      srcWtPath,
      'feat/cross-clone',
      baseCommit,
    );

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    const dstWtPath = result.worktree!.path;
    expect(result.worktree?.slug).toBe('separate-wt');
    expect(result.worktree?.branch).toBe('feat/cross-clone');
    expect(git(dstWtPath, ['rev-parse', 'HEAD'])).toBe(headCommit);
    expect(git(dstWtPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(
      'feat/cross-clone',
    );
    // Staged content vs working tree content both preserved
    expect(git(dstWtPath, ['show', ':feature.ts'])).toBe('export const x = 2;');
    expect(readFileSync(path.join(dstWtPath, 'feature.ts'), 'utf8')).toBe(
      'export const x = 2;\nexport const y = 3;\n',
    );
    expect(readFileSync(path.join(dstWtPath, 'scratch.log'), 'utf8')).toBe(
      'hello\n',
    );
    expect(existsSync(srcWtPath)).toBe(false);
  });

  it('detaches to target root and removes a clean source worktree when moving to a different repository', async () => {
    const repoA = path.join(root, 'repo-a');
    const baseCommit = initRepo(repoA);
    const repoOther = path.join(root, 'repo-other');
    initRepo(repoOther);

    const srcWtPath = (
      await createWorktree(repoA, 'clean-wt', baseCommit, true)
    ).path;

    const target = new SessionService(repoOther, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, '', baseCommit);

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_cleaned_source');
    expect(result.worktree).toBeUndefined();
    expect(result.preservedWorktreePath).toBeUndefined();
    expect(existsSync(srcWtPath)).toBe(false);
    expect(existsSync(target.getWorktreeSessionPath(SESSION_ID))).toBe(false);
    const firstLine = JSON.parse(
      readFileSync(target.getSessionTranscriptPath(SESSION_ID), 'utf8').split(
        '\n',
      )[0]!,
    ) as { cwd: string };
    expect(firstLine.cwd).toBe(repoOther);
  });

  it('detaches to target root and preserves a dirty source worktree when moving to a different repository', async () => {
    const repoA = path.join(root, 'repo-a');
    const baseCommit = initRepo(repoA);
    const plainDir = path.join(root, 'plain-workspace');
    mkdirSync(plainDir, { recursive: true });

    const srcWtPath = (
      await createWorktree(repoA, 'dirty-wt', baseCommit, true)
    ).path;
    writeFileSync(path.join(srcWtPath, 'wip.txt'), 'do not lose me\n');

    const target = new SessionService(plainDir, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, '', baseCommit);

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_kept_source');
    expect(result.preservedWorktreePath).toBe(srcWtPath);
    expect(existsSync(srcWtPath)).toBe(true);
    expect(readFileSync(path.join(srcWtPath, 'wip.txt'), 'utf8')).toBe(
      'do not lose me\n',
    );
    expect(existsSync(path.join(srcWtPath, WORKTREE_SESSION_FILE))).toBe(false);
    expect(existsSync(target.getWorktreeSessionPath(SESSION_ID))).toBe(false);
  });

  it('moves cleanly to target root when the source worktree was already removed', async () => {
    const repoA = path.join(root, 'repo-a');
    const baseCommit = initRepo(repoA);
    const repoB = path.join(root, 'repo-b');
    initRepo(repoB);

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(repoB, { runtimeBaseDir });
    const missingPath = path.join(repoA, '.qwen', 'worktrees', 'gone-wt');
    writeSessionTranscript(source, SESSION_ID, missingPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'gone-wt',
      worktreePath: missingPath,
      worktreeBranch: '',
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeRemoved: { archiveKey: 'snap-1.worktree-snapshot.tar.gz' },
    });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_missing_source');
    expect(existsSync(source.getWorktreeSessionPath(SESSION_ID))).toBe(false);
    expect(existsSync(target.getWorktreeSessionPath(SESSION_ID))).toBe(false);
  });

  it('refuses when another session owns the worktree marker and leaves both workspaces intact', async () => {
    const repoA = path.join(root, 'repo-a');
    const baseCommit = initRepo(repoA);
    const sibling = path.join(root, 'repo-a-sibling');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);

    const sourceWtService = new GitWorktreeService(repoA);
    const created = await sourceWtService.createUserWorktree(
      'occupied-wt',
      baseCommit,
      { detached: true },
    );
    const srcWtPath = created.worktree!.path;
    await createWorktreeSessionMarkerExclusive(
      srcWtPath,
      '550e8400-e29b-41d4-a716-446655440999',
    );

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'occupied-wt',
      worktreePath: srcWtPath,
      worktreeBranch: '',
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
    });

    await expect(runMove(source, target)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionMoveError && err.reason === 'worktree_occupied',
    );
    expect(existsSync(srcWtPath)).toBe(true);
    expect(existsSync(source.getSessionTranscriptPath(SESSION_ID))).toBe(true);
  });

  it('rolls back the newly created target worktree when target session publication fails', async () => {
    const repoA = path.join(root, 'repo-a');
    const baseCommit = initRepo(repoA);
    const sibling = path.join(root, 'repo-a-sibling');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);

    const srcWtPath = (
      await createWorktree(repoA, 'rollback-wt', baseCommit, true)
    ).path;

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    // Pre-populate conflicting session id in target to trigger target_exists
    writeSessionTranscript(target, SESSION_ID, sibling);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'rollback-wt',
      worktreePath: srcWtPath,
      worktreeBranch: '',
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
    });

    await expect(runMove(source, target)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionMoveError && err.reason === 'target_exists',
    );

    expect(
      existsSync(path.join(sibling, '.qwen', 'worktrees', 'rollback-wt')),
    ).toBe(false);
    expect(existsSync(srcWtPath)).toBe(true);
    expect(existsSync(source.getSessionTranscriptPath(SESSION_ID))).toBe(true);
  });

  it('stays detached without overwriting an existing conflicting branch in a separate clone target', async () => {
    const repoA = path.join(root, 'clone-conflict-a');
    const baseCommit = initRepo(repoA, 'shared-conflict');
    const repoB = path.join(root, 'clone-conflict-b');
    git(root, ['clone', repoA, repoB]);

    // Pre-create a diverging branch with the same name in target
    git(repoB, ['checkout', '-b', 'feat/same-name']);
    writeFileSync(path.join(repoB, 'target-only.txt'), 'keep target branch\n');
    git(repoB, ['add', 'target-only.txt']);
    git(repoB, ['commit', '-m', 'target branch commit']);
    const targetBranchTip = git(repoB, ['rev-parse', 'HEAD']);
    git(repoB, ['checkout', 'main']);

    const srcWtPath = (
      await createWorktree(repoA, 'conflict-branch-wt', baseCommit, true)
    ).path;
    git(srcWtPath, ['checkout', '-b', 'feat/same-name']);
    writeFileSync(path.join(srcWtPath, 'source-work.txt'), 'source commit\n');
    git(srcWtPath, ['add', 'source-work.txt']);
    git(srcWtPath, ['commit', '-m', 'source branch commit']);
    const sourceHead = git(srcWtPath, ['rev-parse', 'HEAD']);

    const target = new SessionService(repoB, { runtimeBaseDir });
    const source = await seedSource(
      repoA,
      srcWtPath,
      'feat/same-name',
      baseCommit,
    );

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    expect(result.worktree?.branch).toBe('');
    expect(git(result.worktree!.path, ['rev-parse', 'HEAD'])).toBe(sourceHead);
    // Target's pre-existing branch tip must remain untouched
    expect(git(repoB, ['rev-parse', 'refs/heads/feat/same-name'])).toBe(
      targetBranchTip,
    );
  });

  it('refuses with worktree_conflict when the source worktree has an unmerged index', async () => {
    const repoA = path.join(root, 'repo-conflict');
    const baseCommit = initRepo(repoA, 'conflict-seed');
    const sibling = path.join(root, 'repo-conflict-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);

    // Create two diverging commits on the same file
    git(repoA, ['checkout', '-b', 'other-branch']);
    writeFileSync(path.join(repoA, 'README.md'), 'from other\n');
    git(repoA, ['add', 'README.md']);
    git(repoA, ['commit', '-m', 'other change']);
    git(repoA, ['checkout', 'main']);

    const mergeWt = await createWorktree(
      repoA,
      'merge-conflict-wt',
      baseCommit,
      false,
    );
    const srcWtPath = mergeWt.path;
    writeFileSync(path.join(srcWtPath, 'README.md'), 'from wt\n');
    git(srcWtPath, ['add', 'README.md']);
    git(srcWtPath, ['commit', '-m', 'wt change']);
    try {
      git(srcWtPath, ['merge', 'other-branch']);
    } catch {
      // Expected merge conflict leaving unmerged index entries
    }

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'merge-conflict-wt',
      worktreePath: srcWtPath,
      worktreeBranch: mergeWt.branch,
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
    });

    await expect(runMove(source, target)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionMoveError && err.reason === 'worktree_conflict',
    );
    expect(existsSync(srcWtPath)).toBe(true);
    expect(existsSync(source.getSessionTranscriptPath(SESSION_ID))).toBe(true);
  });

  it('keeps the checkout if locked after the final cross-repo probe', async () => {
    const repoA = path.join(root, 'repo-rmfail');
    const baseCommit = initRepo(repoA, 'rmfail-seed');
    const repoOther = path.join(root, 'repo-rmfail-other');
    initRepo(repoOther, 'rmfail-other');
    const srcWtPath = (
      await createWorktree(repoA, 'rmfail-wt', baseCommit, true)
    ).path;

    const target = new SessionService(repoOther, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, '', baseCommit);

    const originalRemove = GitWorktreeService.prototype.removeWorktree;
    const removeSpy = vi
      .spyOn(GitWorktreeService.prototype, 'removeWorktree')
      .mockImplementationOnce(async function (
        this: GitWorktreeService,
        ...args: Parameters<GitWorktreeService['removeWorktree']>
      ) {
        git(repoA, ['worktree', 'lock', srcWtPath]);
        return originalRemove.apply(this, args);
      });
    try {
      const result = await runMove(source, target);
      expect(removeSpy).toHaveBeenCalledOnce();
      expect(result.worktreeOutcome).toBe('detached_kept_source');
      expect(result.preservedWorktreePath).toBe(srcWtPath);
      expect(existsSync(srcWtPath)).toBe(true);
      expect(existsSync(path.join(srcWtPath, WORKTREE_SESSION_FILE))).toBe(
        false,
      );
    } finally {
      removeSpy.mockRestore();
    }
  });

  it('aborts separate-clone migration when an untracked file cannot be copied', async () => {
    if (process.getuid?.() === 0) return;
    const repoA = path.join(root, 'repo-untracked-a');
    const baseCommit = initRepo(repoA, 'untracked-seed');
    const repoB = path.join(root, 'repo-untracked-b');
    git(root, ['clone', repoA, repoB]);

    const srcWtPath = (
      await createWorktree(repoA, 'untracked-wt', baseCommit, true)
    ).path;
    const unreadablePath = path.join(srcWtPath, 'unreadable.txt');
    writeFileSync(unreadablePath, 'secret\n');
    chmodSync(unreadablePath, 0o000);

    const target = new SessionService(repoB, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, '', baseCommit);

    try {
      await expect(runMove(source, target)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SessionMoveError && err.reason === 'worktree_conflict',
      );
      expect(
        existsSync(
          new GitWorktreeService(repoB).getUserWorktreePath('untracked-wt'),
        ),
      ).toBe(false);
      expect(existsSync(srcWtPath)).toBe(true);
      expect(existsSync(source.getSessionTranscriptPath(SESSION_ID))).toBe(
        true,
      );
      expect(existsSync(target.getSessionTranscriptPath(SESSION_ID))).toBe(
        false,
      );
    } finally {
      chmodSync(unreadablePath, 0o600);
    }
  });

  it('migrates a worktree child while reporting only the root session worktree in a group move', async () => {
    const repoA = path.join(root, 'repo-group');
    const baseCommit = initRepo(repoA, 'group-seed');
    const sibling = path.join(root, 'repo-group-sibling');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const childId = '550e8400-e29b-41d4-a716-446655440778';

    const sourceWtService = new GitWorktreeService(repoA);
    const created = await sourceWtService.createUserWorktree(
      'child-wt',
      baseCommit,
      { detached: false },
    );
    const srcWtPath = created.worktree!.path;
    const srcBranch = created.worktree!.branch;
    await createWorktreeSessionMarkerExclusive(srcWtPath, childId);

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, repoA);
    writeSessionTranscript(source, childId, srcWtPath, SESSION_ID);
    await writeWorktreeSession(source.getWorktreeSessionPath(childId), {
      slug: 'child-wt',
      worktreePath: srcWtPath,
      worktreeBranch: srcBranch,
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });
    const bridge = makeIdleBridge();
    const sessionIds = await sessionMoveIds(SESSION_ID, source, bridge);
    expect(new Set(sessionIds)).toEqual(new Set([SESSION_ID, childId]));

    const result = await moveDaemonSession({
      sessionIds,
      source,
      target,
      bridge,
      assertCanMutate: () => {},
    });

    // The requested root session has no worktree binding, so no top-level
    // worktree is reported even though its child migrated one.
    expect(result.worktree).toBeUndefined();
    expect(result.worktreeOutcome).toBeUndefined();
    expect(existsSync(srcWtPath)).toBe(false);
    const childSidecar = await readWorktreeSession(
      target.getWorktreeSessionPath(childId),
    );
    expect(childSidecar?.worktreeBranch).toBe(srcBranch);
    expect(existsSync(childSidecar!.worktreePath)).toBe(true);
    const targetList = await target.listSessions();
    expect(new Set(targetList.items.map((item) => item.sessionId))).toEqual(
      new Set([SESSION_ID, childId]),
    );
  });

  it('keeps a staged target worktree when publication succeeds before a cleanup error', async () => {
    const repoA = path.join(root, 'repo-postpub');
    const baseCommit = initRepo(repoA, 'postpub-seed');
    const sibling = path.join(root, 'repo-postpub-sibling');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);

    const postpubWt = await createWorktree(
      repoA,
      'postpub-wt',
      baseCommit,
      false,
    );
    const srcWtPath = postpubWt.path;

    const target = new SessionService(sibling, { runtimeBaseDir });
    const source = await seedSource(
      repoA,
      srcWtPath,
      postpubWt.branch,
      baseCommit,
    );

    const prototype = SessionService.prototype as unknown as {
      removeSessionOrganization: (...args: unknown[]) => Promise<void>;
    };
    const cleanupSpy = vi
      .spyOn(prototype, 'removeSessionOrganization')
      .mockRejectedValueOnce(new Error('simulated post-publish failure'));
    try {
      await expect(runMove(source, target)).rejects.toThrow(
        'simulated post-publish failure',
      );
      expect(existsSync(target.getSessionTranscriptPath(SESSION_ID))).toBe(
        true,
      );
      const targetSidecar = await readWorktreeSession(
        target.getWorktreeSessionPath(SESSION_ID),
      );
      expect(targetSidecar?.worktreePath).toBeDefined();
      expect(targetSidecar?.worktreeBranch).toBe('');
      expect(
        git(targetSidecar!.worktreePath, ['branch', '--show-current']),
      ).toBe('');
      expect(existsSync(targetSidecar!.worktreePath)).toBe(true);
      expect(existsSync(srcWtPath)).toBe(true);
    } finally {
      cleanupSpy.mockRestore();
    }
  });

  it('keeps an ancestor target worktree referenced by a published descendant', async () => {
    const repoA = path.join(root, 'repo-descendant-rollback');
    const baseCommit = initRepo(repoA, 'descendant-rollback-seed');
    const sibling = path.join(root, 'repo-descendant-rollback-sibling');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const secondId = '550e8400-e29b-41d4-a716-446655440778';
    const wtService = new GitWorktreeService(repoA);
    const created = await wtService.createUserWorktree(
      'ancestor-a',
      baseCommit,
      { detached: false },
    );
    const wt = created.worktree!;
    await createWorktreeSessionMarkerExclusive(wt.path, SESSION_ID);
    const childCwd = path.join(wt.path, '..cache');
    mkdirSync(childCwd);
    writeFileSync(path.join(childCwd, 'child.txt'), 'child\n');
    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, wt.path);
    writeSessionTranscript(source, secondId, childCwd, SESSION_ID);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'ancestor-a',
      worktreePath: wt.path,
      worktreeBranch: wt.branch,
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });
    const sourceA = source.getSessionTranscriptPath(SESSION_ID);
    const targetA = target.getSessionTranscriptPath(SESSION_ID);
    const targetB = target.getSessionTranscriptPath(secondId);
    const originalUnlink = fs.unlinkSync.bind(fs);
    let sourceUnlinkFailed = false;
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      const filePath = String(file);
      if (filePath === sourceA && !sourceUnlinkFailed) {
        sourceUnlinkFailed = true;
        throw new Error('simulated source unlink failure');
      }
      if (filePath === targetB && sourceUnlinkFailed) {
        throw new Error('simulated target rollback failure');
      }
      return originalUnlink(file);
    });
    try {
      await expect(
        moveDaemonSession({
          sessionIds: [SESSION_ID, secondId],
          source,
          target,
          bridge: makeIdleBridge(),
          assertCanMutate: () => {},
        }),
      ).rejects.toThrow('Failed to move session file');

      expect(existsSync(targetA)).toBe(false);
      expect(existsSync(targetB)).toBe(true);
      expect(existsSync(sourceA)).toBe(true);
      expect(
        existsSync(path.join(sibling, '.qwen', 'worktrees', 'ancestor-a')),
      ).toBe(true);
      const first = JSON.parse(
        readFileSync(targetB, 'utf8').split('\n')[0]!,
      ) as { cwd: string };
      expect(first.cwd).toContain(
        path.join('.qwen', 'worktrees', 'ancestor-a', '..cache'),
      );
      expect(readFileSync(path.join(first.cwd, 'child.txt'), 'utf8')).toBe(
        'child\n',
      );
    } finally {
      unlinkSpy.mockRestore();
    }
  });

  it('rolls back only the un-published worktree after a partial rollback failure', async () => {
    const repoA = path.join(root, 'repo-partial-rollback');
    const baseCommit = initRepo(repoA, 'partial-rollback-seed');
    const sibling = path.join(root, 'repo-partial-rollback-sibling');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const secondId = '550e8400-e29b-41d4-a716-446655440779';
    const sourceWtService = new GitWorktreeService(repoA);
    const createdA = await sourceWtService.createUserWorktree(
      'rollback-a',
      baseCommit,
      { detached: false },
    );
    const createdB = await sourceWtService.createUserWorktree(
      'rollback-b',
      baseCommit,
      { detached: false },
    );
    const wtA = createdA.worktree!;
    const wtB = createdB.worktree!;
    await createWorktreeSessionMarkerExclusive(wtA.path, SESSION_ID);
    await createWorktreeSessionMarkerExclusive(wtB.path, secondId);
    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, wtA.path);
    writeSessionTranscript(source, secondId, wtB.path, SESSION_ID);
    for (const [id, wt, slug] of [
      [SESSION_ID, wtA, 'rollback-a'],
      [secondId, wtB, 'rollback-b'],
    ] as const) {
      await writeWorktreeSession(source.getWorktreeSessionPath(id), {
        slug,
        worktreePath: wt.path,
        worktreeBranch: wt.branch,
        originalCwd: repoA,
        workspaceCwd: repoA,
        originalBranch: 'main',
        originalHeadCommit: baseCommit,
        worktreeBase: baseCommit,
      });
    }
    const sourceA = source.getSessionTranscriptPath(SESSION_ID);
    const targetA = target.getSessionTranscriptPath(SESSION_ID);
    const targetB = target.getSessionTranscriptPath(secondId);
    const originalUnlink = fs.unlinkSync.bind(fs);
    let sourceUnlinkFailed = false;
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      const filePath = String(file);
      if (filePath === sourceA && !sourceUnlinkFailed) {
        sourceUnlinkFailed = true;
        throw new Error('simulated source unlink failure');
      }
      if (filePath === targetB && sourceUnlinkFailed) {
        throw new Error('simulated target rollback failure');
      }
      return originalUnlink(file);
    });
    try {
      await expect(
        moveDaemonSession({
          sessionIds: [SESSION_ID, secondId],
          source,
          target,
          bridge: makeIdleBridge(),
          assertCanMutate: () => {},
        }),
      ).rejects.toThrow('Failed to move session file');

      expect(existsSync(targetA)).toBe(false);
      expect(existsSync(targetB)).toBe(true);
      expect(
        existsSync(path.join(sibling, '.qwen', 'worktrees', 'rollback-a')),
      ).toBe(false);
      expect(
        existsSync(path.join(sibling, '.qwen', 'worktrees', 'rollback-b')),
      ).toBe(true);
      expect(existsSync(target.getWorktreeSessionPath(SESSION_ID))).toBe(false);
      expect(existsSync(target.getWorktreeSessionPath(secondId))).toBe(true);
      expect(existsSync(wtA.path)).toBe(true);
      expect(existsSync(wtB.path)).toBe(true);
    } finally {
      unlinkSpy.mockRestore();
    }
  });
});
