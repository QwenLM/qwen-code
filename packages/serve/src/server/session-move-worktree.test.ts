/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { moveDaemonSession, sessionMoveIds } from './session-archive.js';
import {
  classifyRepoRelationship,
  normalizeGitRemoteUrl,
} from './session-move-worktree.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440777';

function git(cwd: string, args: string[]): string {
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

function initRepo(dir: string, seed = path.basename(dir)): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  writeFileSync(path.join(dir, 'README.md'), `initial ${seed}\n`);
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', `init ${seed}`]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function writeSessionTranscript(
  service: SessionService,
  sessionId: string,
  cwd: string,
  parentSessionId?: string,
): string {
  const filePath = service.getSessionTranscriptPath(sessionId);
  mkdirSync(path.dirname(filePath), { recursive: true });
  const userRecord = {
    uuid: 'u1',
    parentUuid: null,
    sessionId,
    timestamp: '2026-12-23T00:00:00.000Z',
    type: 'user',
    cwd,
    version: '0.31.0',
    message: { role: 'user', parts: [{ text: 'move this worktree session' }] },
  };
  const assistantRecord = {
    uuid: 'a1',
    parentUuid: 'u1',
    sessionId,
    timestamp: '2026-12-23T00:00:01.000Z',
    type: 'assistant',
    cwd,
    version: '0.31.0',
    message: { role: 'model', parts: [{ text: 'ready' }] },
  };
  const records: Array<Record<string, unknown>> = [userRecord, assistantRecord];
  if (parentSessionId !== undefined) {
    records.push({
      uuid: 'p1',
      parentUuid: 'a1',
      sessionId,
      timestamp: '2026-12-23T00:00:02.000Z',
      type: 'system',
      subtype: 'parent_session',
      systemPayload: { parentSessionId },
      cwd,
      version: '0.31.0',
    });
  }
  writeFileSync(
    filePath,
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
  );
  return filePath;
}

function makeIdleBridge() {
  return {
    closeSession: vi.fn(async () => {
      throw new SessionNotFoundError(SESSION_ID);
    }),
    getSessionSummary: vi.fn(() => {
      throw new SessionNotFoundError(SESSION_ID);
    }),
    hasSessionAttachments: vi.fn(async () => false),
    listWorkspaceSessions: vi.fn(() => []),
  };
}

describe('session-move-worktree', () => {
  let root: string;
  let runtimeBaseDir: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'qwen-move-wt-'));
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
      'github.com/QwenLM/qwen-code',
    );
    expect(normalizeGitRemoteUrl('https://github.com/QwenLM/qwen-code/')).toBe(
      'github.com/QwenLM/qwen-code',
    );
  });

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

    const sourceWtService = new GitWorktreeService(repoMain);
    const created = await sourceWtService.createUserWorktree(
      'feat-move',
      baseCommit,
      { detached: false },
    );
    expect(created.success).toBe(true);
    const srcWtPath = created.worktree!.path;
    const srcBranch = created.worktree!.branch;
    await createWorktreeSessionMarkerExclusive(srcWtPath, SESSION_ID);

    // Exclusive commit + unstaged edit + untracked file
    writeFileSync(path.join(srcWtPath, 'committed.txt'), 'committed work\n');
    git(srcWtPath, ['add', 'committed.txt']);
    git(srcWtPath, ['commit', '-m', 'exclusive work']);
    const headCommit = git(srcWtPath, ['rev-parse', 'HEAD']);
    writeFileSync(path.join(srcWtPath, 'README.md'), 'edited locally\n');
    writeFileSync(path.join(srcWtPath, 'notes.txt'), 'untracked note\n');

    const source = new SessionService(repoMain, { runtimeBaseDir });
    const target = new SessionService(siblingWorkspace, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'feat-move',
      worktreePath: srcWtPath,
      worktreeBranch: srcBranch,
      originalCwd: repoMain,
      workspaceCwd: repoMain,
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
    expect(result.worktree).toBeDefined();
    expect(result.worktree?.branch).toBe(srcBranch);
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

    const sourceWtService = new GitWorktreeService(repoA);
    const created = await sourceWtService.createUserWorktree(
      'separate-wt',
      baseCommit,
      { detached: true },
    );
    expect(created.success).toBe(true);
    const srcWtPath = created.worktree!.path;
    git(srcWtPath, ['checkout', '-b', 'feat/cross-clone']);
    await createWorktreeSessionMarkerExclusive(srcWtPath, SESSION_ID);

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

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(repoB, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'separate-wt',
      worktreePath: srcWtPath,
      worktreeBranch: 'feat/cross-clone',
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

    const sourceWtService = new GitWorktreeService(repoA);
    const created = await sourceWtService.createUserWorktree(
      'clean-wt',
      baseCommit,
      { detached: true },
    );
    const srcWtPath = created.worktree!.path;
    await createWorktreeSessionMarkerExclusive(srcWtPath, SESSION_ID);

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(repoOther, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'clean-wt',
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

    const sourceWtService = new GitWorktreeService(repoA);
    const created = await sourceWtService.createUserWorktree(
      'dirty-wt',
      baseCommit,
      { detached: true },
    );
    const srcWtPath = created.worktree!.path;
    await createWorktreeSessionMarkerExclusive(srcWtPath, SESSION_ID);
    writeFileSync(path.join(srcWtPath, 'wip.txt'), 'do not lose me\n');

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(plainDir, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'dirty-wt',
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

    const result = await moveDaemonSession({
      sessionIds: [SESSION_ID],
      source,
      target,
      bridge: makeIdleBridge(),
      assertCanMutate: () => {},
    });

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

    const sourceWtService = new GitWorktreeService(repoA);
    const created = await sourceWtService.createUserWorktree(
      'rollback-wt',
      baseCommit,
      { detached: true },
    );
    const srcWtPath = created.worktree!.path;
    await createWorktreeSessionMarkerExclusive(srcWtPath, SESSION_ID);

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

    const sourceWtService = new GitWorktreeService(repoA);
    const created = await sourceWtService.createUserWorktree(
      'conflict-branch-wt',
      baseCommit,
      { detached: true },
    );
    const srcWtPath = created.worktree!.path;
    git(srcWtPath, ['checkout', '-b', 'feat/same-name']);
    await createWorktreeSessionMarkerExclusive(srcWtPath, SESSION_ID);
    writeFileSync(path.join(srcWtPath, 'source-work.txt'), 'source commit\n');
    git(srcWtPath, ['add', 'source-work.txt']);
    git(srcWtPath, ['commit', '-m', 'source branch commit']);
    const sourceHead = git(srcWtPath, ['rev-parse', 'HEAD']);

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(repoB, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'conflict-branch-wt',
      worktreePath: srcWtPath,
      worktreeBranch: 'feat/same-name',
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

    const sourceWtService = new GitWorktreeService(repoA);
    const created = await sourceWtService.createUserWorktree(
      'merge-conflict-wt',
      baseCommit,
      { detached: false },
    );
    const srcWtPath = created.worktree!.path;
    await createWorktreeSessionMarkerExclusive(srcWtPath, SESSION_ID);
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
      worktreeBranch: created.worktree!.branch,
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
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
    expect(existsSync(source.getSessionTranscriptPath(SESSION_ID))).toBe(true);
  });

  it('treats removeWorktree failure as "kept" during cross-repository detach', async () => {
    const repoA = path.join(root, 'repo-rmfail');
    const baseCommit = initRepo(repoA, 'rmfail-seed');
    const repoOther = path.join(root, 'repo-rmfail-other');
    initRepo(repoOther, 'rmfail-other');
    const sourceWtService = new GitWorktreeService(repoA);
    const created = await sourceWtService.createUserWorktree(
      'rmfail-wt',
      baseCommit,
      { detached: true },
    );
    const srcWtPath = created.worktree!.path;
    await createWorktreeSessionMarkerExclusive(srcWtPath, SESSION_ID);

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(repoOther, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'rmfail-wt',
      worktreePath: srcWtPath,
      worktreeBranch: '',
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });

    const originalRemove = GitWorktreeService.prototype.removeWorktree;
    const removeSpy = vi
      .spyOn(GitWorktreeService.prototype, 'removeWorktree')
      .mockImplementation(async function (
        this: GitWorktreeService,
        worktreePath: string,
        signal?: AbortSignal,
      ) {
        if (worktreePath === srcWtPath) {
          return { success: false, error: 'simulated removal failure' };
        }
        return originalRemove.call(this, worktreePath, signal);
      });
    try {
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

    const sourceWtService = new GitWorktreeService(repoA);
    const created = await sourceWtService.createUserWorktree(
      'untracked-wt',
      baseCommit,
      { detached: true },
    );
    const srcWtPath = created.worktree!.path;
    await createWorktreeSessionMarkerExclusive(srcWtPath, SESSION_ID);
    const unreadablePath = path.join(srcWtPath, 'unreadable.txt');
    writeFileSync(unreadablePath, 'secret\n');
    chmodSync(unreadablePath, 0o000);

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(repoB, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'untracked-wt',
      worktreePath: srcWtPath,
      worktreeBranch: '',
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });

    try {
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

    const sourceWtService = new GitWorktreeService(repoA);
    const created = await sourceWtService.createUserWorktree(
      'postpub-wt',
      baseCommit,
      { detached: false },
    );
    const srcWtPath = created.worktree!.path;
    await createWorktreeSessionMarkerExclusive(srcWtPath, SESSION_ID);

    const source = new SessionService(repoA, { runtimeBaseDir });
    const target = new SessionService(sibling, { runtimeBaseDir });
    writeSessionTranscript(source, SESSION_ID, srcWtPath);
    await writeWorktreeSession(source.getWorktreeSessionPath(SESSION_ID), {
      slug: 'postpub-wt',
      worktreePath: srcWtPath,
      worktreeBranch: created.worktree!.branch,
      originalCwd: repoA,
      workspaceCwd: repoA,
      originalBranch: 'main',
      originalHeadCommit: baseCommit,
      worktreeBase: baseCommit,
    });

    const prototype = SessionService.prototype as unknown as {
      removeSessionOrganization: (...args: unknown[]) => Promise<void>;
    };
    const cleanupSpy = vi
      .spyOn(prototype, 'removeSessionOrganization')
      .mockRejectedValueOnce(new Error('simulated post-publish failure'));
    try {
      await expect(
        moveDaemonSession({
          sessionIds: [SESSION_ID],
          source,
          target,
          bridge: makeIdleBridge(),
          assertCanMutate: () => {},
        }),
      ).rejects.toThrow('simulated post-publish failure');
      expect(existsSync(target.getSessionTranscriptPath(SESSION_ID))).toBe(
        true,
      );
      const targetSidecar = await readWorktreeSession(
        target.getWorktreeSessionPath(SESSION_ID),
      );
      expect(targetSidecar?.worktreePath).toBeDefined();
      expect(existsSync(targetSidecar!.worktreePath)).toBe(true);
      expect(existsSync(srcWtPath)).toBe(true);
    } finally {
      cleanupSpy.mockRestore();
    }
  });
});
