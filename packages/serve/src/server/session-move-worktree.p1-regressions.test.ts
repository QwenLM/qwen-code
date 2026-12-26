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
  type WorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';

import {
  preflightWorktreeSessionMove,
  stageWorktreeSessionMove,
} from './session-move-worktree.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  SESSION_ID,
  createWorktree,
  git,
  initRepo,
  runMove,
  seedWorktreeSession,
} from './session-move-worktree.test-support.js';

const OTHER_SESSION_ID = '660e8400-e29b-41d4-a716-446655440888';

describe('session-move-worktree P1 review regressions', () => {
  let root: string;
  let runtimeBaseDir: string;

  function seedSource(
    repo: string,
    wt: { path: string; branch: string },
    base: string,
  ) {
    return seedWorktreeSession(repo, wt.path, wt.branch, base, runtimeBaseDir);
  }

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
      const source = await seedSource(repoA, worktree, baseCommit);
      const target = new SessionService(targetRepo, { runtimeBaseDir });

      const result = await runMove(source, target);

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

  it('keeps local work out of an unrelated shallow clone on another port', async () => {
    const repo = path.join(root, 'repo');
    const other = path.join(root, 'other');
    const dest = path.join(root, 'dest');
    const base = initRepo(repo);
    initRepo(other);
    git(root, ['clone', '--no-local', '--depth=1', other, dest]);
    expect(git(dest, ['rev-parse', '--is-shallow-repository'])).toBe('true');
    git(repo, ['remote', 'add', 'origin', 'ssh://git@example.org:2222/a.git']);
    git(dest, [
      'remote',
      'set-url',
      'origin',
      'ssh://git@example.org:3333/a.git',
    ]);
    const wt = await createWorktree(repo, 'local', base);
    git(wt.path, ['commit', '--allow-empty', '-m', 'local only']);
    writeFileSync(path.join(wt.path, 'draft.txt'), 'draft');
    const source = await seedSource(repo, wt, base);
    const target = new SessionService(dest, { runtimeBaseDir });
    const result = await runMove(source, target);
    expect(result.worktreeOutcome).toBe('detached_kept_source');
    expect(result.preservedWorktreePath).toBe(wt.path);
    expect(readFileSync(path.join(wt.path, 'draft.txt'), 'utf8')).toBe('draft');
    expect(git(dest, ['branch', '--list', wt.branch])).toBe('');
    expect(existsSync(target.getWorktreeSessionPath(SESSION_ID))).toBe(false);
  });

  it.each([
    ['linked', 'nested'],
    ['plain', 'nested'],
    ['linked', 'locked'],
    ['plain', 'locked'],
    ['linked', 'owner changed'],
    ['plain', 'owner changed'],
  ])('preserves the source on move to %s when %s', async (mode, reason) => {
    const repo = path.join(root, 'repo');
    const dest = path.join(root, 'dest');
    initRepo(repo);
    writeFileSync(path.join(repo, '.gitignore'), '.qwen/\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-m', 'ignore qwen']);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const linked = mode === 'linked';
    if (linked) git(repo, ['worktree', 'add', '-b', 'sib', dest, 'main']);
    else mkdirSync(dest);
    const wt = await createWorktree(repo, 'outer', base);
    let inner: string | undefined;
    if (reason === 'nested') {
      const created = await new GitWorktreeService(wt.path).createUserWorktree(
        'other',
        base,
        { detached: true },
      );
      expect(created.success).toBe(true);
      inner = created.worktree!.path;
      await createWorktreeSessionMarkerExclusive(inner, OTHER_SESSION_ID);
      writeFileSync(path.join(inner, 'draft.txt'), 'inner draft\n');
    } else if (reason === 'locked') {
      git(repo, [
        'worktree',
        'lock',
        ...(linked ? ['--reason', 'retain'] : []),
        wt.path,
      ]);
    }
    const source = await seedSource(repo, wt, base);
    const target = new SessionService(dest, { runtimeBaseDir });
    const marker = path.join(wt.path, WORKTREE_SESSION_FILE);
    if (reason === 'owner changed') {
      const publish = source.moveSessionsToProject.bind(source);
      vi.spyOn(source, 'moveSessionsToProject').mockImplementationOnce(
        async (...args) => {
          await publish(...args);
          writeFileSync(marker, OTHER_SESSION_ID);
        },
      );
    }
    const result = await runMove(source, target);
    expect(result.worktreeOutcome).toBe(
      linked ? 'migrated' : 'detached_kept_source',
    );
    expect(result.preservedWorktreePath).toBe(wt.path);
    expect(git(wt.path, ['branch', '--show-current'])).toBe(wt.branch);
    if (reason === 'owner changed') {
      expect(readFileSync(marker, 'utf8')).toBe(OTHER_SESSION_ID);
    } else expect(existsSync(marker)).toBe(false);
    if (linked) expect(result.worktree?.branch).toBe('');
    if (inner) {
      expect(readFileSync(path.join(inner, 'draft.txt'), 'utf8')).toBe(
        'inner draft\n',
      );
      expect(existsSync(path.join(inner, WORKTREE_SESSION_FILE))).toBe(true);
    } else if (reason === 'locked') {
      expect(git(repo, ['worktree', 'list', '--porcelain'])).toContain(
        'locked',
      );
    }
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
    const source = await seedSource(repo, worktree, baseCommit);
    const target = new SessionService(sibling, { runtimeBaseDir });

    const result = await runMove(source, target);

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
    const source = await seedSource(repo, worktree, baseCommit);
    const target = new SessionService(sibling, { runtimeBaseDir });

    await expect(runMove(source, target)).rejects.toSatisfy(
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
    const source = await seedSource(repoA, worktree, baseCommit);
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

    const source = await seedSource(repo, worktree, baseCommit);
    const plainDir = path.join(root, 'root-change-plain-target');
    mkdirSync(plainDir, { recursive: true });
    const target = new SessionService(plainDir, { runtimeBaseDir });
    const sourceRuntime = {
      workspaceCwd: repo,
      trusted: true,
      env: { effectiveEnv: { ...process.env } },
    } as unknown as WorkspaceRuntime;

    const result = await runMove(source, target, {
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

  it('never deletes a nested git repository inside a tracked directory', async () => {
    const repo = path.join(root, 'nested-tracked');
    initRepo(repo, 'nested-tracked-seed');
    mkdirSync(path.join(repo, 'pkg'));
    writeFileSync(path.join(repo, 'pkg', 'g.txt'), 'g\n');
    git(repo, ['add', 'pkg/g.txt']);
    git(repo, ['commit', '-m', 'add pkg']);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const sib = path.join(root, 'nested-tracked-sib');
    git(repo, ['worktree', 'add', '-b', 'nt-sib', sib, 'main']);
    const plain = path.join(root, 'nested-tracked-plain');
    mkdirSync(plain, { recursive: true });
    const seedAt = (wt: { path: string; branch: string }, slug: string) =>
      seedWorktreeSession(repo, wt.path, wt.branch, base, runtimeBaseDir, {
        slug,
      });

    const wt1 = await createWorktree(repo, 'nt-same', base);
    git(wt1.path, ['init', '-q', 'pkg']);
    const s1 = await seedAt(wt1, 'nt-same');
    await expect(
      runMove(s1, new SessionService(sib, { runtimeBaseDir })),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof SessionMoveError && e.reason === 'worktree_conflict',
    );
    expect(existsSync(path.join(wt1.path, 'pkg', '.git'))).toBe(true);
    expect(existsSync(path.join(sib, '.qwen', 'worktrees', 'nt-same'))).toBe(
      false,
    );

    const wt2 = await createWorktree(repo, 'nt-cross', base);
    git(wt2.path, ['init', '-q', 'pkg']);
    const s2 = await seedAt(wt2, 'nt-cross');
    const res = await runMove(
      s2,
      new SessionService(plain, { runtimeBaseDir }),
    );
    expect(res.worktreeOutcome).toBe('detached_kept_source');
    expect(res.preservedWorktreePath).toBe(wt2.path);
    expect(existsSync(path.join(wt2.path, 'pkg', '.git'))).toBe(true);
  });

  it('refuses option-like branch names before fetching or creating a target ref', async () => {
    const repo = path.join(root, 'repo');
    const base = initRepo(repo);
    const dest = path.join(root, 'dest');
    git(root, ['clone', repo, dest]);
    const wt = await createWorktree(repo, 'odd', base);
    git(wt.path, ['update-ref', 'refs/heads/--force', base]);
    git(wt.path, ['symbolic-ref', 'HEAD', 'refs/heads/--force']);
    const source = await seedSource(repo, wt, base);
    const target = new SessionService(dest, { runtimeBaseDir });
    await expect(runMove(source, target)).rejects.toMatchObject({
      reason: 'worktree_conflict',
    });
    expect(git(dest, ['branch', '--list', base])).toBe('');
  });

  it('attests sidecar workspace, managed root, linked checkout, and marker', async () => {
    const repo = path.join(root, 'attest');
    const base = initRepo(repo, 'attest-seed');
    const sib = path.join(root, 'attest-sib');
    git(repo, ['worktree', 'add', '-b', 'att-sib', sib, 'main']);
    const other = path.join(root, 'attest-other');
    initRepo(other, 'attest-other-seed');
    writeFileSync(path.join(other, 'keep.txt'), 'keep\n');
    const wt = await createWorktree(repo, 'attest-wt', base);
    const source = await seedSource(repo, wt, base);
    const sidecarPath = source.getWorktreeSessionPath(SESSION_ID);
    const sidecar = (await readWorktreeSession(sidecarPath))!;
    const writeSidecar = (patch: Partial<WorktreeSession>) =>
      writeWorktreeSession(sidecarPath, { ...sidecar, ...patch });
    const target = () => new SessionService(sib, { runtimeBaseDir });
    const expectConflict = (run: Promise<unknown>) =>
      expect(run).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof SessionMoveError && e.reason === 'worktree_conflict',
      );

    await writeSidecar({
      worktreePath: other,
      originalCwd: other,
      workspaceCwd: repo,
    });
    await expectConflict(runMove(source, target()));
    expect(existsSync(path.join(other, 'keep.txt'))).toBe(true);
    await writeSidecar({ workspaceCwd: other });
    await expectConflict(runMove(source, target()));

    const nestedPrimary = path.join(
      repo,
      '.qwen',
      'worktrees',
      'nested-primary',
    );
    initRepo(nestedPrimary, 'nested-primary-seed');
    await writeSidecar({ worktreePath: nestedPrimary });
    await expectConflict(runMove(source, target()));
    const outside = path.join(root, 'attest-outside');
    git(repo, ['worktree', 'add', '-b', 'att-out', outside, 'main']);
    await writeSidecar({ worktreePath: outside });
    await expectConflict(runMove(source, target()));
    expect(existsSync(path.join(outside, '.git'))).toBe(true);

    const manual = path.join(repo, '.qwen', 'worktrees', 'manual-slot');
    git(repo, ['worktree', 'add', '-b', 'manual-slot', manual, 'main']);
    writeFileSync(path.join(manual, 'wip.txt'), 'wip\n');
    await writeSidecar({
      slug: 'manual-slot',
      worktreePath: manual,
      worktreeBranch: 'manual-slot',
    });
    await expect(runMove(source, target())).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof SessionMoveError && e.reason === 'worktree_occupied',
    );
    expect(readFileSync(path.join(manual, 'wip.txt'), 'utf8')).toBe('wip\n');
    await writeSidecar({ workspaceCwd: undefined });
    rmSync(path.join(wt.path, WORKTREE_SESSION_FILE));
    await expect(runMove(source, target())).rejects.toMatchObject({
      reason: 'worktree_occupied',
    });
    expect(existsSync(wt.path)).toBe(true);
  });
});
