/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WORKTREE_SESSION_FILE } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionMoveError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { readWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';

import {
  finalizeWorktreeSessionMove,
  preflightWorktreeSessionMove,
  stageWorktreeSessionMove,
} from './session-move-worktree.js';
import {
  SESSION_ID,
  createWorktree,
  git,
  initRepo,
  runMove,
  seedWorktreeSession,
} from './session-move-worktree.test-support.js';

describe('session-move-worktree integrity', () => {
  let root: string;
  let runtimeBaseDir: string;

  beforeEach(() => {
    root = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), 'qwen-move-wt-integrity-')),
    );
    runtimeBaseDir = path.join(root, 'runtime');
    mkdirSync(runtimeBaseDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('preserves staged-only (MM) content in linked worktree migration', async () => {
    const repoMain = path.join(root, 'staged-repo');
    const baseCommit = initRepo(repoMain, 'staged-seed');
    const sibling = path.join(root, 'staged-sib');
    git(repoMain, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(repoMain, 'staged-wt', baseCommit);
    const original = readFileSync(
      path.join(worktree.path, 'README.md'),
      'utf8',
    );
    writeFileSync(path.join(worktree.path, 'README.md'), 'staged content\n');
    git(worktree.path, ['add', 'README.md']);
    writeFileSync(path.join(worktree.path, 'README.md'), original);
    expect(git(worktree.path, ['status', '--porcelain'])).toContain(
      'MM README.md',
    );

    const source = await seedWorktreeSession(
      repoMain,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'staged-wt', sessionId: SESSION_ID },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    const result = await runMove(source, target);

    expect(result.worktreeOutcome).toBe('migrated');
    const dst = result.worktree!.path;
    expect(git(dst, ['show', ':README.md'])).toBe('staged content');
    expect(readFileSync(path.join(dst, 'README.md'), 'utf8')).toBe(original);
    expect(git(dst, ['status', '--porcelain'])).toContain('MM README.md');
    expect(existsSync(worktree.path)).toBe(false);
  });

  it('refuses linked migration when an untracked file cannot be copied', async () => {
    if (process.getuid?.() === 0) return;
    const repoMain = path.join(root, 'unreadable-linked-repo');
    const baseCommit = initRepo(repoMain, 'unreadable-linked-seed');
    const sibling = path.join(root, 'unreadable-linked-sib');
    git(repoMain, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(
      repoMain,
      'unreadable-linked-wt',
      baseCommit,
    );
    const unreadable = path.join(worktree.path, 'unreadable.txt');
    writeFileSync(unreadable, 'secret\n');
    chmodSync(unreadable, 0o000);

    const source = await seedWorktreeSession(
      repoMain,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'unreadable-linked-wt', sessionId: SESSION_ID },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });
    try {
      await expect(runMove(source, target)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SessionMoveError && err.reason === 'worktree_conflict',
      );
      expect(existsSync(worktree.path)).toBe(true);
      expect(existsSync(unreadable)).toBe(true);
      expect(
        existsSync(
          path.join(sibling, '.qwen', 'worktrees', 'unreadable-linked-wt'),
        ),
      ).toBe(false);
    } finally {
      chmodSync(unreadable, 0o600);
    }
  });

  it('refuses linked migration when an untracked nested git repository is present', async () => {
    const repoMain = path.join(root, 'nested-repo');
    const baseCommit = initRepo(repoMain, 'nested-seed');
    const sibling = path.join(root, 'nested-sib');
    git(repoMain, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(repoMain, 'nested-wt', baseCommit);
    const inner = path.join(worktree.path, 'inner');
    mkdirSync(inner);
    git(inner, ['init', '-b', 'main']);
    writeFileSync(path.join(inner, 'draft.txt'), 'draft\n');
    git(inner, ['add', 'draft.txt']);
    git(inner, ['commit', '-m', 'inner commit']);
    const innerHead = git(inner, ['rev-parse', 'HEAD']);
    writeFileSync(path.join(worktree.path, 'notes.txt'), 'notes\n');

    const source = await seedWorktreeSession(
      repoMain,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'nested-wt', sessionId: SESSION_ID },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    await expect(runMove(source, target)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionMoveError && err.reason === 'worktree_conflict',
    );
    expect(existsSync(worktree.path)).toBe(true);
    expect(readFileSync(path.join(inner, 'draft.txt'), 'utf8')).toBe('draft\n');
    expect(git(inner, ['rev-parse', 'HEAD'])).toBe(innerHead);
    expect(readFileSync(path.join(worktree.path, 'notes.txt'), 'utf8')).toBe(
      'notes\n',
    );
    expect(
      existsSync(path.join(sibling, '.qwen', 'worktrees', 'nested-wt')),
    ).toBe(false);
  });

  it('rejects moving a worktree session when the target workspace is the source worktree', async () => {
    const repoMain = path.join(root, 'target-inside-repo');
    const baseCommit = initRepo(repoMain, 'target-inside-seed');
    const worktree = await createWorktree(
      repoMain,
      'target-inside-wt',
      baseCommit,
    );
    writeFileSync(path.join(worktree.path, 'notes.txt'), 'notes\n');
    const source = await seedWorktreeSession(
      repoMain,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'target-inside-wt', sessionId: SESSION_ID },
    );
    const target = new SessionService(worktree.path, { runtimeBaseDir });

    await expect(runMove(source, target)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionMoveError && err.reason === 'worktree_conflict',
    );
    expect(existsSync(worktree.path)).toBe(true);
    expect(readFileSync(path.join(worktree.path, 'notes.txt'), 'utf8')).toBe(
      'notes\n',
    );
    expect(existsSync(path.join(worktree.path, '.qwen', 'worktrees'))).toBe(
      false,
    );
    expect(existsSync(source.getWorktreeSessionPath(SESSION_ID))).toBe(true);
  });

  it('rejects moving a worktree session when the target workspace is inside the source worktree', async () => {
    const repoMain = path.join(root, 'target-nested-repo');
    const baseCommit = initRepo(repoMain, 'target-nested-seed');
    const worktree = await createWorktree(
      repoMain,
      'target-nested-wt',
      baseCommit,
    );
    writeFileSync(path.join(worktree.path, 'notes.txt'), 'notes\n');
    const nestedWorkspace = path.join(worktree.path, 'pkg');
    mkdirSync(nestedWorkspace);
    const source = await seedWorktreeSession(
      repoMain,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'target-nested-wt', sessionId: SESSION_ID },
    );
    const target = new SessionService(nestedWorkspace, { runtimeBaseDir });

    await expect(runMove(source, target)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SessionMoveError && err.reason === 'worktree_conflict',
    );
    expect(existsSync(worktree.path)).toBe(true);
    expect(existsSync(nestedWorkspace)).toBe(true);
    expect(readFileSync(path.join(worktree.path, 'notes.txt'), 'utf8')).toBe(
      'notes\n',
    );
    expect(existsSync(path.join(worktree.path, '.qwen', 'worktrees'))).toBe(
      false,
    );
  });

  it('preserves a source worktree that contains another protected workspace', async () => {
    const repoMain = path.join(root, 'protected-repo');
    const baseCommit = initRepo(repoMain, 'protected-seed');
    const sibling = path.join(root, 'protected-sib');
    git(repoMain, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(repoMain, 'protected-wt', baseCommit);
    const nestedWorkspace = path.join(worktree.path, 'nested-ws');
    mkdirSync(nestedWorkspace);
    const source = await seedWorktreeSession(
      repoMain,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'protected-wt', sessionId: SESSION_ID },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });

    const result = await runMove(source, target, {
      protectedWorkspaceCwds: [nestedWorkspace],
    });

    expect(result.worktreeOutcome).toBe('migrated');
    expect(result.preservedWorktreePath).toBe(worktree.path);
    expect(result.worktree?.branch).toBe('');
    expect(existsSync(worktree.path)).toBe(true);
    expect(existsSync(nestedWorkspace)).toBe(true);
    expect(existsSync(path.join(worktree.path, WORKTREE_SESSION_FILE))).toBe(
      false,
    );
    const targetSidecar = await readWorktreeSession(
      target.getWorktreeSessionPath(SESSION_ID),
    );
    expect(targetSidecar?.worktreeBranch).toBe('');
    expect(existsSync(result.worktree!.path)).toBe(true);
  });

  it('preserves the source when late changes appear after staging and before cleanup', async () => {
    const repoMain = path.join(root, 'late-change-repo');
    const baseCommit = initRepo(repoMain, 'late-change-seed');
    const sibling = path.join(root, 'late-change-sib');
    git(repoMain, ['worktree', 'add', '-b', 'sib', sibling, 'main']);
    const worktree = await createWorktree(
      repoMain,
      'late-change-wt',
      baseCommit,
    );
    const source = await seedWorktreeSession(
      repoMain,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'late-change-wt', sessionId: SESSION_ID },
    );
    const target = new SessionService(sibling, { runtimeBaseDir });
    const originalReadme = readFileSync(
      path.join(worktree.path, 'README.md'),
      'utf8',
    );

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
    writeFileSync(path.join(worktree.path, 'late.txt'), 'late\n');
    writeFileSync(path.join(worktree.path, 'README.md'), 'late staged\n');
    git(worktree.path, ['add', 'README.md']);

    const result = await finalizeWorktreeSessionMove({
      staged,
      persistedSessionId: SESSION_ID,
      target,
    });

    expect(result.worktreeOutcome).toBe('migrated');
    expect(result.preservedWorktreePath).toBe(worktree.path);
    expect(result.worktree?.branch).toBe('');
    expect(existsSync(worktree.path)).toBe(true);
    expect(readFileSync(path.join(worktree.path, 'late.txt'), 'utf8')).toBe(
      'late\n',
    );
    expect(readFileSync(path.join(worktree.path, 'README.md'), 'utf8')).toBe(
      'late staged\n',
    );
    expect(existsSync(path.join(worktree.path, WORKTREE_SESSION_FILE))).toBe(
      false,
    );
    expect(git(worktree.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(
      worktree.branch,
    );
    const dst = staged.targetWorktreePath!;
    expect(readFileSync(path.join(dst, 'README.md'), 'utf8')).toBe(
      originalReadme,
    );
    expect(existsSync(path.join(dst, 'late.txt'))).toBe(false);
    const targetSidecar = await readWorktreeSession(
      target.getWorktreeSessionPath(SESSION_ID),
    );
    expect(targetSidecar?.worktreeBranch).toBe('');
  });

  it('preserves a separate-clone source branch that gains a late commit before cleanup', async () => {
    const repoMain = path.join(root, 'late-commit-repo');
    const baseCommit = initRepo(repoMain, 'late-commit-seed');
    const repoB = path.join(root, 'late-commit-clone');
    git(root, ['clone', repoMain, repoB]);
    const worktree = await createWorktree(
      repoMain,
      'late-commit-wt',
      baseCommit,
    );
    const source = await seedWorktreeSession(
      repoMain,
      worktree.path,
      worktree.branch,
      baseCommit,
      runtimeBaseDir,
      { slug: 'late-commit-wt', sessionId: SESSION_ID },
    );
    const target = new SessionService(repoB, { runtimeBaseDir });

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
    writeFileSync(path.join(worktree.path, 'late-commit.txt'), 'late\n');
    git(worktree.path, ['add', 'late-commit.txt']);
    git(worktree.path, ['commit', '-m', 'late commit']);
    const lateHead = git(worktree.path, ['rev-parse', 'HEAD']);

    const result = await finalizeWorktreeSessionMove({
      staged,
      persistedSessionId: SESSION_ID,
      target,
    });

    expect(result.worktreeOutcome).toBe('migrated');
    expect(result.preservedWorktreePath).toBe(worktree.path);
    expect(existsSync(worktree.path)).toBe(true);
    expect(existsSync(path.join(worktree.path, WORKTREE_SESSION_FILE))).toBe(
      false,
    );
    expect(git(repoMain, ['rev-parse', `refs/heads/${worktree.branch}`])).toBe(
      lateHead,
    );
    const dst = result.worktree!.path;
    expect(git(dst, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(
      worktree.branch,
    );
    expect(git(dst, ['rev-parse', 'HEAD'])).toBe(baseCommit);
  });
});
