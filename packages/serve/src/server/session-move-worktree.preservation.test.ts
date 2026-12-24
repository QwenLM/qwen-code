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
  makeIdleBridge,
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

async function linkWorktreeSession(params: {
  repo: string;
  slug: string;
  baseCommit: string;
  branch?: string;
  sessionId?: string;
}): Promise<{ srcWtPath: string; branch: string }> {
  const { repo, slug, baseCommit, branch, sessionId = SESSION_ID } = params;
  const sourceWtService = new GitWorktreeService(repo);
  const created = await sourceWtService.createUserWorktree(slug, baseCommit, {
    detached: branch === undefined,
  });
  expect(created.success).toBe(true);
  const srcWtPath = created.worktree!.path;
  const recordedBranch = branch ?? created.worktree!.branch;
  await createWorktreeSessionMarkerExclusive(srcWtPath, sessionId);
  return { srcWtPath, branch: recordedBranch };
}

describe('session-move-worktree preservation', () => {
  let root: string;
  let runtimeBaseDir: string;

  beforeEach(() => {
    root = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), 'qwen-move-wt-preserve-')),
    );
    runtimeBaseDir = path.join(root, 'runtime');
    mkdirSync(runtimeBaseDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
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

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'ignored-wt',
      worktreePath: srcWtPath,
      worktreeBranch: branch,
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });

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

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(repoOther, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'ignored-cross-wt',
      worktreePath: srcWtPath,
      worktreeBranch: '',
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });

    const result = await moveDaemonSession({
      sessionIds: [SESSION_ID],
      source,
      target,
      bridge: makeIdleBridge(),
      assertCanMutate: () => {},
    });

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

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'hidden-wt',
      worktreePath: srcWtPath,
      worktreeBranch: branch,
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });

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

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(repoOther, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'hidden-cross-wt',
      worktreePath: srcWtPath,
      worktreeBranch: '',
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });

    const result = await moveDaemonSession({
      sessionIds: [SESSION_ID],
      source,
      target,
      bridge: makeIdleBridge(),
      assertCanMutate: () => {},
    });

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

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(workspace, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'nested-wt',
      worktreePath: srcWtPath,
      worktreeBranch: branch,
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });

    const result = await moveDaemonSession({
      sessionIds: [SESSION_ID],
      source,
      target,
      bridge: makeIdleBridge(),
      assertCanMutate: () => {},
    });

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

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'race-wt',
      worktreePath: srcWtPath,
      worktreeBranch: branch,
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });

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

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'finalize-wt',
      worktreePath: srcWtPath,
      worktreeBranch: branch,
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });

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

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'rollback-wt',
      worktreePath: srcWtPath,
      worktreeBranch: branch,
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });

    const publishSpy = vi
      .spyOn(source, 'moveSessionsToProject')
      .mockRejectedValueOnce(new Error('publish boom'));
    try {
      await expect(
        moveDaemonSession({
          sessionIds: [SESSION_ID],
          source,
          target,
          bridge: makeIdleBridge(),
          assertCanMutate: () => {},
        }),
      ).rejects.toThrow('publish boom');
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
