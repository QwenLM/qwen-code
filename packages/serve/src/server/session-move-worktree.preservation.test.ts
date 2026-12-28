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
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKTREE_SESSION_FILE } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionMoveError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  readWorktreeSession,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { moveDaemonSession, sessionMoveIds } from './session-archive.js';
import {
  finalizeWorktreeSessionMove,
  preflightWorktreeSessionMove,
  stageWorktreeSessionMove,
} from './session-move-worktree.js';
import {
  SESSION_ID,
  git,
  initRepo,
  linkWorktreeSession,
  makeIdleBridge,
  runMove,
  seedWorktreeSession,
  writeSessionTranscript,
} from './session-move-worktree.test-support.js';

function readFirstCwd(service: SessionService, sessionId: string): string {
  const first = JSON.parse(
    readFileSync(service.getSessionTranscriptPath(sessionId), 'utf8').split(
      '\n',
    )[0]!,
  ) as { cwd: string };
  return first.cwd;
}

describe('session-move-worktree preservation', () => {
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
    root = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), 'qwen-move-wt-preserve-')),
    );
    runtimeBaseDir = path.join(root, 'runtime');
    mkdirSync(runtimeBaseDir, { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function prepareBuildMove(repo: string) {
    const baseCommit = git(repo, ['rev-parse', 'HEAD']);
    const sibling = path.join(root, 'sibling');
    git(repo, ['worktree', 'add', '-b', 'sibling', sibling, 'main']);
    const { srcWtPath, branch } = await linkWorktreeSession({
      repo,
      slug: 'build',
      baseCommit,
    });
    const source = await seedSource(repo, srcWtPath, branch, baseCommit);
    const target = new SessionService(sibling, { runtimeBaseDir });
    return { srcWtPath, source, target };
  }

  it('migrates build output ignored only by the global Git config', async () => {
    const repo = path.join(root, 'repo');
    initRepo(repo);
    const { srcWtPath, source, target } = await prepareBuildMove(repo);
    mkdirSync(path.join(srcWtPath, 'dist'));
    writeFileSync(path.join(srcWtPath, 'dist/bundle.js'), 'build');
    const excludes = path.join(root, 'excludes');
    const config = path.join(root, 'gitconfig');
    writeFileSync(excludes, 'dist/*.js\n');
    git(repo, ['config', '--file', config, 'core.excludesFile', excludes]);
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);

    const result = await runMove(source, target);
    expect(result.worktreeOutcome).toBe('migrated');
    expect(existsSync(srcWtPath)).toBe(false);
    expect(existsSync(path.join(result.worktree!.path, 'dist/bundle.js'))).toBe(
      false,
    );
  });

  it('preserves a symlink mixed with ignored build output during migration', async () => {
    const repo = path.join(root, 'repo');
    initRepo(repo);
    writeFileSync(path.join(repo, '.gitignore'), '**/dist/**\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-m', 'ignore build output']);
    const { srcWtPath, source, target } = await prepareBuildMove(repo);
    const assets = path.join(srcWtPath, 'pkg/dist/assets');
    mkdirSync(assets, { recursive: true });
    writeFileSync(path.join(assets, 'app.js'), 'build');
    const link = path.join(assets, 'report-link');
    symlinkSync('../../../README.md', link);
    expect(
      git(srcWtPath, ['status', '--porcelain', '--ignored=matching']),
    ).toContain('!! pkg/dist/assets/');

    await expect(runMove(source, target)).rejects.toMatchObject({
      reason: 'worktree_conflict',
    });
    expect(readlinkSync(link)).toBe('../../../README.md');
  });

  it.each([
    ['dist/*.js', 'dist/bundle.js', 'migrated'],
    ['dist/**', 'dist/assets/app.js', 'detached_cleaned_source'],
    ['*.csv', 'dist/report.csv', 'worktree_conflict'],
  ])('checks %s for %s during a move', async (rule, file, outcome) => {
    const repo = path.join(root, 'repo');
    const destination = path.join(root, 'destination');
    initRepo(repo);
    writeFileSync(path.join(repo, '.gitignore'), rule + '\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-m', 'ignore output']);
    const baseCommit = git(repo, ['rev-parse', 'HEAD']);
    if (outcome === 'detached_cleaned_source') {
      initRepo(destination);
    } else {
      git(repo, ['worktree', 'add', '-b', 'sibling', destination, 'main']);
    }
    const { srcWtPath, branch } = await linkWorktreeSession({
      repo,
      slug: 'build',
      baseCommit,
    });
    const output = path.join(srcWtPath, file);
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, 'content');
    const source = await seedSource(repo, srcWtPath, branch, baseCommit);
    const target = new SessionService(destination, { runtimeBaseDir });

    if (outcome === 'worktree_conflict') {
      await expect(runMove(source, target)).rejects.toMatchObject({
        reason: outcome,
      });
      expect(readFileSync(output, 'utf8')).toBe('content');
    } else {
      expect((await runMove(source, target)).worktreeOutcome).toBe(outcome);
      expect(existsSync(srcWtPath)).toBe(false);
    }
  });

  it('refuses same-repo migration when the source worktree has an ignored file', async () => {
    const repoA = path.join(root, 'ignored-same');
    initRepo(repoA, 'ignored-same-seed');
    writeFileSync(path.join(repoA, '.gitignore'), '.env.local\n');
    git(repoA, ['add', '.gitignore']);
    git(repoA, ['commit', '-m', 'ignore env']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const sibling = path.join(root, 'ignored-same-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);

    const { srcWtPath, branch } = await linkWorktreeSession({
      repo: repoA,
      slug: 'ignored-wt',
      baseCommit,
      branch: 'worktree-ignored-wt',
    });
    writeFileSync(path.join(srcWtPath, '.env.local'), 'SECRET=1\n');

    const target = new SessionService(sibling, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, branch, baseCommit);

    await expect(runMove(source, target)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionMoveError && err.reason === 'worktree_conflict',
    );
    expect(existsSync(srcWtPath)).toBe(true);
    expect(readFileSync(path.join(srcWtPath, '.env.local'), 'utf8')).toBe(
      'SECRET=1\n',
    );
    expect(
      existsSync(path.join(sibling, '.qwen', 'worktrees', 'ignored-wt')),
    ).toBe(false);
    expect(existsSync(source.getSessionTranscriptPath(SESSION_ID))).toBe(true);
  });

  it('keeps a cross-repo source worktree whose only work is an ignored file', async () => {
    const repoA = path.join(root, 'ignored-cross');
    initRepo(repoA, 'ignored-cross-seed');
    writeFileSync(path.join(repoA, '.gitignore'), '.env.local\n');
    git(repoA, ['add', '.gitignore']);
    git(repoA, ['commit', '-m', 'ignore env']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const repoOther = path.join(root, 'ignored-cross-other');
    initRepo(repoOther, 'ignored-cross-other-seed');

    const { srcWtPath } = await linkWorktreeSession({
      repo: repoA,
      slug: 'ignored-cross-wt',
      baseCommit,
      branch: '',
    });
    writeFileSync(path.join(srcWtPath, '.env.local'), 'KEEP=1\n');

    const target = new SessionService(repoOther, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, '', baseCommit);

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_kept_source');
    expect(result.preservedWorktreePath).toBe(srcWtPath);
    expect(existsSync(srcWtPath)).toBe(true);
    expect(readFileSync(path.join(srcWtPath, '.env.local'), 'utf8')).toBe(
      'KEEP=1\n',
    );
    expect(existsSync(path.join(srcWtPath, WORKTREE_SESSION_FILE))).toBe(false);
    expect(readFirstCwd(target, SESSION_ID)).toBe(repoOther);
  });

  it('refuses same-repo migration when the source worktree has a hidden-index edit', async () => {
    const repoA = path.join(root, 'hidden-same');
    const baseCommit = initRepo(repoA, 'hidden-same-seed');
    const sibling = path.join(root, 'hidden-same-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);

    const { srcWtPath, branch } = await linkWorktreeSession({
      repo: repoA,
      slug: 'hidden-wt',
      baseCommit,
      branch: 'worktree-hidden-wt',
    });
    writeFileSync(path.join(srcWtPath, 'README.md'), 'hidden edit\n');
    git(srcWtPath, ['update-index', '--assume-unchanged', 'README.md']);

    const target = new SessionService(sibling, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, branch, baseCommit);

    await expect(runMove(source, target)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionMoveError && err.reason === 'worktree_conflict',
    );
    expect(existsSync(srcWtPath)).toBe(true);
    expect(readFileSync(path.join(srcWtPath, 'README.md'), 'utf8')).toBe(
      'hidden edit\n',
    );
  });

  it('keeps a cross-repo source worktree whose only work is a hidden-index edit', async () => {
    const repoA = path.join(root, 'hidden-cross');
    const baseCommit = initRepo(repoA, 'hidden-cross-seed');
    const repoOther = path.join(root, 'hidden-cross-other');
    initRepo(repoOther, 'hidden-cross-other-seed');

    const { srcWtPath } = await linkWorktreeSession({
      repo: repoA,
      slug: 'hidden-cross-wt',
      baseCommit,
      branch: '',
    });
    writeFileSync(path.join(srcWtPath, 'README.md'), 'hidden cross edit\n');
    git(srcWtPath, ['update-index', '--assume-unchanged', 'README.md']);

    const target = new SessionService(repoOther, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, '', baseCommit);

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('detached_kept_source');
    expect(result.preservedWorktreePath).toBe(srcWtPath);
    expect(readFileSync(path.join(srcWtPath, 'README.md'), 'utf8')).toBe(
      'hidden cross edit\n',
    );
  });

  it('relocates descendant sessions of a migrated worktree into the target worktree', async () => {
    const repoA = path.join(root, 'group-descendant');
    const baseCommit = initRepo(repoA, 'group-descendant-seed');
    const sibling = path.join(root, 'group-descendant-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const childId = '550e8400-e29b-41d4-a716-446655440779';

    const { srcWtPath, branch } = await linkWorktreeSession({
      repo: repoA,
      slug: 'parent-wt',
      baseCommit,
      branch: 'worktree-parent-wt',
    });

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    writeSessionTranscript(source, childId, srcWtPath, SESSION_ID);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'parent-wt',
      worktreePath: srcWtPath,
      worktreeBranch: branch,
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

    expect(result.worktreeOutcome).toBe('migrated');
    const dstWtPath = result.worktree!.path;
    expect(
      dstWtPath.endsWith(path.join('.qwen', 'worktrees', 'parent-wt')),
    ).toBe(true);
    expect(readFirstCwd(target, SESSION_ID)).toBe(dstWtPath);
    expect(readFirstCwd(target, childId)).toBe(dstWtPath);
  });

  it('migrates a worktree session into a same-repo subdirectory workspace', async () => {
    const repoA = path.join(root, 'subdir-repo');
    initRepo(repoA, 'subdir-repo-seed');
    mkdirSync(path.join(repoA, 'sub'));
    writeFileSync(path.join(repoA, 'sub', 'keep.txt'), 'keep\n');
    git(repoA, ['add', 'sub/keep.txt']);
    git(repoA, ['commit', '-m', 'add sub']);
    const baseCommit = git(repoA, ['rev-parse', 'HEAD']);
    const workspace = path.join(repoA, 'sub');

    const { srcWtPath, branch } = await linkWorktreeSession({
      repo: repoA,
      slug: 'nested-wt',
      baseCommit,
      branch: 'worktree-nested-wt',
    });

    const target = new SessionService(workspace, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, branch, baseCommit);

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    const dstWtPath = result.worktree!.path;
    expect(dstWtPath).toBe(
      path.join(workspace, '.qwen', 'worktrees', 'nested-wt'),
    );
    expect(result.worktree?.slug).toBe('nested-wt');
    expect(readFirstCwd(target, SESSION_ID)).toBe(dstWtPath);
    const dstSidecar = await readWorktreeSession(
      target.getWorktreeSessionPath(SESSION_ID),
    );
    expect(dstSidecar?.workspaceCwd).toBe(workspace);
    expect(dstSidecar?.originalCwd).toBe(workspace);
    expect(dstSidecar?.worktreeBranch).toBe(branch);
    expect(
      (await target.listSessions()).items.map((item) => item.sessionId),
    ).toEqual([SESSION_ID]);
  });

  it('rejects staging when the source branch moves after preflight', async () => {
    const repoA = path.join(root, 'stage-race');
    const baseCommit = initRepo(repoA, 'stage-race-seed');
    const sibling = path.join(root, 'stage-race-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const { srcWtPath, branch } = await linkWorktreeSession({
      repo: repoA,
      slug: 'race-wt',
      baseCommit,
      branch: 'worktree-race-wt',
    });

    const target = new SessionService(sibling, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, branch, baseCommit);

    const plan = await preflightWorktreeSessionMove({
      sessionId: SESSION_ID,
      persistedSessionId: SESSION_ID,
      source,
      target,
    });
    writeFileSync(path.join(srcWtPath, 'race.txt'), 'race\n');
    git(srcWtPath, ['add', 'race.txt']);
    git(srcWtPath, ['commit', '-m', 'race commit']);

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
    expect(
      existsSync(path.join(sibling, '.qwen', 'worktrees', 'race-wt')),
    ).toBe(false);
    expect(existsSync(srcWtPath)).toBe(true);
  });

  it('preserves the source and leaves the migrated worktree detached when the source branch moves before finalize', async () => {
    const repoA = path.join(root, 'finalize-race');
    const baseCommit = initRepo(repoA, 'finalize-race-seed');
    const sibling = path.join(root, 'finalize-race-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const { srcWtPath, branch } = await linkWorktreeSession({
      repo: repoA,
      slug: 'finalize-wt',
      baseCommit,
      branch: 'worktree-finalize-wt',
    });

    const target = new SessionService(sibling, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, branch, baseCommit);

    const plan = await preflightWorktreeSessionMove({
      sessionId: SESSION_ID,
      persistedSessionId: SESSION_ID,
      source,
      target,
    });
    const staged = await stageWorktreeSessionMove({
      sessionId: SESSION_ID,
      persistedSessionId: SESSION_ID,
      plan,
    });
    const dstWtPath = staged.targetWorktreePath!;
    expect(existsSync(dstWtPath)).toBe(true);

    writeFileSync(path.join(srcWtPath, 'race.txt'), 'race\n');
    git(srcWtPath, ['add', 'race.txt']);
    git(srcWtPath, ['commit', '-m', 'race commit']);
    const raceHead = git(srcWtPath, ['rev-parse', 'HEAD']);

    const result = await finalizeWorktreeSessionMove({
      staged,
      persistedSessionId: SESSION_ID,
      target,
    });

    expect(result.worktreeOutcome).toBe('migrated');
    expect(result.preservedWorktreePath).toBe(srcWtPath);
    expect(result.worktree?.branch).toBe('');
    expect(git(dstWtPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');
    expect(git(dstWtPath, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    expect(git(repoA, ['rev-parse', `refs/heads/${branch}`])).toBe(raceHead);
    const sidecar = await readWorktreeSession(
      target.getWorktreeSessionPath(SESSION_ID),
    );
    expect(sidecar?.worktreeBranch).toBe('');
    expect(existsSync(srcWtPath)).toBe(true);
    expect(git(srcWtPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(branch);
    expect(existsSync(path.join(srcWtPath, WORKTREE_SESSION_FILE))).toBe(false);
  });

  it('reports the preserved path when a child session owns the dirty worktree', async () => {
    const repoA = path.join(root, 'child-preserved');
    const baseCommit = initRepo(repoA, 'child-preserved-seed');
    const repoOther = path.join(root, 'child-preserved-other');
    initRepo(repoOther, 'child-preserved-other-seed');
    const childId = '550e8400-e29b-41d4-a716-446655440780';

    const { srcWtPath } = await linkWorktreeSession({
      repo: repoA,
      slug: 'child-dirty-wt',
      baseCommit,
      branch: '',
      sessionId: childId,
    });
    writeFileSync(path.join(srcWtPath, 'wip.txt'), 'child work\n');

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(repoOther, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, repoA);
    writeSessionTranscript(source, childId, srcWtPath, SESSION_ID);
    await writeWorktreeSession(source.getWorktreeSessionPath(childId), {
      slug: 'child-dirty-wt',
      worktreePath: srcWtPath,
      worktreeBranch: '',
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

    expect(result.worktree).toBeUndefined();
    expect(result.worktreeOutcome).toBeUndefined();
    expect(result.preservedWorktreePath).toBe(srcWtPath);
    expect(readFileSync(path.join(srcWtPath, 'wip.txt'), 'utf8')).toBe(
      'child work\n',
    );
  });

  it('rolls back the staged target worktree when publication throws before publishing', async () => {
    const repoA = path.join(root, 'publish-fail');
    const baseCommit = initRepo(repoA, 'publish-fail-seed');
    const sibling = path.join(root, 'publish-fail-sib');
    git(repoA, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const { srcWtPath, branch } = await linkWorktreeSession({
      repo: repoA,
      slug: 'rollback-wt',
      baseCommit,
      branch: 'worktree-rollback-wt',
    });

    const target = new SessionService(sibling, { runtimeBaseDir });
    const source = await seedSource(repoA, srcWtPath, branch, baseCommit);

    git(srcWtPath, ['commit', '--allow-empty', '-m', 'exclusive']);
    const sourceHead = git(srcWtPath, ['rev-parse', 'HEAD']);
    const refs = () =>
      git(repoA, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
    const branches = refs();
    const publishSpy = vi
      .spyOn(source, 'moveSessionsToProject')
      .mockRejectedValueOnce(new Error('publish boom'));
    try {
      await expect(runMove(source, target)).rejects.toThrow('publish boom');
      expect(git(repoA, ['rev-parse', 'refs/heads/' + branch])).toBe(
        sourceHead,
      );
      expect(refs()).toBe(branches);
      expect(
        existsSync(path.join(sibling, '.qwen', 'worktrees', 'rollback-wt')),
      ).toBe(false);
      expect(existsSync(srcWtPath)).toBe(true);
      expect(existsSync(path.join(srcWtPath, WORKTREE_SESSION_FILE))).toBe(
        true,
      );
    } finally {
      publishSpy.mockRestore();
    }
  });
});
