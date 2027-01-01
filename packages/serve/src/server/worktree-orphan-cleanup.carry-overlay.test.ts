/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  GitWorktreeService,
  writeWorktreeSessionMarker,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  readWorktreeSnapshotMeta,
  restoreWorktreeSnapshot,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  executeWorktreeCleanup,
  type WorktreeCleanupPlan,
} from './worktree-orphan-cleanup.js';
import {
  git,
  setupOrphanCleanupFixture,
} from './__tests__/worktree-orphan-cleanup-fixture.js';

describe('executeWorktreeCleanup — carried overlay and checkout guards (#12758)', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });
  let repoParent: string;
  let repoRoot: string;
  const { archives, archiveMetas, planFor, editAtCaptureStart, carriedPlan } =
    setupOrphanCleanupFixture({
      onState: (state) => {
        repoParent = state.repoParent;
        repoRoot = state.repoRoot;
      },
    });
  it('snapshots then deletes a carried-only checkout with no recorded overlay (R9-6 legacy + P6 U3)', async () => {
    // A legacy sidecar names no carriedPaths, so the carried copy reads as
    // the session's own work (the R9-6 exemption does not apply). P6 U3 then
    // snapshots that work and deletes the checkout instead of stranding it.
    const plan = await carriedPlan('carried-legacy', false);

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
  });

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')(
    'preserves a dirty checkout when the snapshot capture fails (P6 U3 fail-closed)',
    async () => {
      // .GIT is real work on a case-sensitive volume, not the git link. It
      // passes the earlier has-work probes but capture refuses a protected
      // case variant, so the preserve comes from the capture refusal itself.
      const plan = await planFor('snapfail');
      fs.writeFileSync(path.join(plan.lockKey, '.GIT'), 'real work\n');

      await executeWorktreeCleanup(plan);

      expect(fs.existsSync(plan.lockKey)).toBe(true);
      expect(fs.readFileSync(path.join(plan.lockKey, '.GIT'), 'utf8')).toBe(
        'real work\n',
      );
      expect(archives('session-snapfail')).toHaveLength(0);
    },
  );

  it('preserves a no-carry checkout whose edit is hidden under assume-unchanged (F6 default path)', async () => {
    const plan = await planFor('hidden-nocarry');
    // A tracked file edited under a hidden index bit: git status omits it, so
    // the base predicate (no carriedEntries) refuses via ls-files -v rather
    // than read clean and delete bare. The hidden version also cannot be
    // faithfully snapshotted, so the capture refuses and the checkout is kept.
    fs.writeFileSync(path.join(plan.lockKey, '.gitignore'), 'hidden-edit\n');
    git(plan.lockKey, 'update-index', '--assume-unchanged', '.gitignore');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(plan.lockKey, '.gitignore'))).toBe(true);
    expect(archives('session-hidden-nocarry').length > 0).toBe(false);
  });

  it('snapshots a session edit to a carried path instead of deleting it bare (F1)', async () => {
    const plan = await carriedPlan('carried-reedit', true);
    // The session keeps editing a carried untracked file: new work the
    // source checkout does not hold. The gate must read it as work, so the
    // reaper snapshots before deleting and the edit survives in the archive.
    fs.writeFileSync(path.join(plan.lockKey, 'carry.txt'), 'session-edit\n');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
    const restored = path.join(repoParent, 'restored-reedit');
    git(repoRoot, 'worktree', 'add', '--detach', restored, 'HEAD');
    const meta = await readWorktreeSnapshotMeta(
      archiveMetas(plan.sessionId)[0],
    );
    await restoreWorktreeSnapshot(archives(plan.sessionId)[0], restored, meta);
    expect(fs.readFileSync(path.join(restored, 'carry.txt'), 'utf8')).toBe(
      'session-edit\n',
    );
  });

  it('preserves a checkout whose staged content differs from the worktree (N1)', async () => {
    const plan = await planFor('mm-preserve');
    // Stage A then edit the worktree to B (status AM/MM): the staged A lives
    // only in the index, which the worktree tar cannot represent. The capture
    // must refuse so the checkout (and its index) is preserved, not deleted.
    fs.writeFileSync(path.join(plan.lockKey, 'file.txt'), 'staged-A\n');
    git(plan.lockKey, 'add', 'file.txt');
    fs.writeFileSync(path.join(plan.lockKey, 'file.txt'), 'worktree-B\n');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(plan.lockKey, 'file.txt'))).toBe(true);
    expect(archives('session-mm-preserve').length > 0).toBe(false);
  });

  it('preserves a checkout with an initialized submodule (P1)', async () => {
    const plan = await planFor('submodule-preserve');
    // A populated gitlink models an initialized submodule whose object database
    // can hold unpushed commits; neither the tar nor the removal preserves it,
    // so the whole checkout must be kept (no snapshot, no deletion).
    const subSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    git(
      plan.lockKey,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${subSha},lib`,
    );
    fs.mkdirSync(path.join(plan.lockKey, 'lib'));
    fs.writeFileSync(path.join(plan.lockKey, 'lib', 'file.txt'), 'sub work\n');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(plan.lockKey, 'lib', 'file.txt'))).toBe(
      true,
    );
    expect(archives('session-submodule-preserve').length > 0).toBe(false);
  });

  it('snapshots a pristine carried-only checkout when the source moved on (R5-2)', async () => {
    const plan = await carriedPlan('carried-source-gone', true);
    // The worktree side is pristine, but the source re-edited the carried
    // untracked file after creation: the worktree now holds the only copy of
    // the carry-time content, so collecting it bare would lose that content.
    fs.writeFileSync(path.join(repoRoot, 'carry.txt'), 'source-moved-on\n');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
    const restored = path.join(repoParent, 'restored-source-gone');
    git(repoRoot, 'worktree', 'add', '--detach', restored, 'HEAD');
    const meta = await readWorktreeSnapshotMeta(
      archiveMetas(plan.sessionId)[0],
    );
    await restoreWorktreeSnapshot(archives(plan.sessionId)[0], restored, meta);
    expect(fs.readFileSync(path.join(restored, 'carry.txt'), 'utf8')).toBe(
      'carried-untracked\n',
    );
  });

  it('verifies the recorded carry source, not originalCwd, when they differ (R5-14)', async () => {
    // A session /cd'd into a sibling checkout: the carry comes from the
    // sibling (carriedFrom) while originalCwd stays the workspace root. The
    // workspace root is a decoy that still holds the carry-time content, so
    // verifying IT would wrongly authorize the no-archive delete after the
    // true source moved on — the worktree holds the overlay's last copy.
    fs.writeFileSync(path.join(repoRoot, 'carry.txt'), 'carried-untracked\n');
    fs.appendFileSync(path.join(repoRoot, '.gitignore'), 'extra-rule\n');
    const sibling = path.join(repoParent, 'sibling');
    git(repoRoot, 'worktree', 'add', '--detach', sibling, 'HEAD');
    fs.writeFileSync(path.join(sibling, 'carry.txt'), 'carried-untracked\n');
    fs.appendFileSync(path.join(sibling, '.gitignore'), 'extra-rule\n');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(
      'carried-divergent',
      'main',
      {
        detached: true,
        carryDirtyState: true,
        dirtyStateSource: sibling,
      },
    );
    expect(result.success).toBe(true);
    const worktreePath = fs.realpathSync(result.worktree!.path);
    const sessionId = 'session-carried-divergent';
    await writeWorktreeSessionMarker(worktreePath, sessionId);
    const plan: WorktreeCleanupPlan = {
      sessionId,
      sidecar: {
        slug: 'carried-divergent',
        worktreePath,
        worktreeBranch: '',
        originalCwd: repoRoot,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repoRoot,
          encoding: 'utf8',
        }).trim(),
        carriedFrom: sibling,
        carriedEntries: result.carriedEntries!,
      },
      sidecarPath: path.join(repoParent, `${sessionId}.worktree.json`),
      lockKey: worktreePath,
    };
    // The true source moves on; the decoy workspace root still matches.
    fs.writeFileSync(path.join(sibling, 'carry.txt'), 'sibling-moved-on\n');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
    const restored = path.join(repoParent, 'restored-divergent');
    git(repoRoot, 'worktree', 'add', '--detach', restored, 'HEAD');
    const meta = await readWorktreeSnapshotMeta(
      archiveMetas(plan.sessionId)[0],
    );
    await restoreWorktreeSnapshot(archives(plan.sessionId)[0], restored, meta);
    expect(fs.readFileSync(path.join(restored, 'carry.txt'), 'utf8')).toBe(
      'carried-untracked\n',
    );
  });

  it('snapshots when the session deleted a carried untracked file (R5-8)', async () => {
    const plan = await carriedPlan('carried-del-untracked', true);
    // An untracked deletion leaves no status record; only the content-only
    // verification catches it, so the reaper must snapshot rather than read
    // the checkout clean and delete it bare.
    fs.rmSync(path.join(plan.lockKey, 'carry.txt'));

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
  });

  it('preserves a checkout whose submodule was initialized then deinited (R5-3)', async () => {
    // A real submodule: init inside the worktree leaves its object database
    // under the per-worktree <git-dir>/modules even after deinit empties the
    // working directory. That store can hold the only copy of unpushed
    // commits, so the whole checkout must be kept (no snapshot, no deletion).
    const subRoot = path.join(repoParent, 'subrepo');
    fs.mkdirSync(subRoot);
    git(subRoot, 'init', '-q');
    git(subRoot, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(subRoot, 'config', 'user.email', 't@e.com');
    git(subRoot, 'config', 'user.name', 't');
    git(subRoot, 'config', 'commit.gpgsign', 'false');
    git(subRoot, 'commit', '-qm', 'sub', '--allow-empty', '--no-verify');
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        subRoot,
        'lib',
      ],
      { cwd: repoRoot, stdio: 'pipe' },
    );
    git(repoRoot, 'commit', '-qm', 'add submodule', '--no-verify');
    const plan = await planFor('deinit-preserve');
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'update',
        '--init',
        '-q',
        'lib',
      ],
      { cwd: plan.lockKey, stdio: 'pipe' },
    );
    git(plan.lockKey, 'submodule', 'deinit', '-q', '-f', 'lib');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(archives('session-deinit-preserve').length > 0).toBe(false);
  });

  it('preserves a checkout with a paused merge and a clean status (P1)', async () => {
    git(repoRoot, 'checkout', '-q', '-b', 'topic');
    git(repoRoot, 'commit', '-qm', 'empty', '--allow-empty', '--no-verify');
    git(repoRoot, 'checkout', '-q', 'main');
    const slug = 'merge-autostash';
    const plan = await planFor(slug);
    // --no-commit pauses with MERGE_HEAD and no working-tree changes: only
    // the pending-operation gate can preserve this checkout.
    execFileSync('git', ['merge', '--no-commit', '--no-ff', 'topic'], {
      cwd: plan.lockKey,
      stdio: 'pipe',
    });
    expect(
      execFileSync('git', ['status', '--porcelain'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }),
    ).toBe('');
    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(
      execFileSync('git', ['rev-parse', 'MERGE_HEAD'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }).trim(),
    ).not.toBe('');
    expect(archives(plan.sessionId).length).toBe(0);
  });

  it('preserves same-path untracked and ignored rewrites during capture without running textconv (R8-1/R8-2)', async () => {
    const plan = await planFor('late-save');
    // Both files already exist before the first digest: seeing their names is
    // not enough. secret.env is ignored but NOT disposable, so it is part of
    // the archive and its rewritten bytes must participate in the digest.
    fs.writeFileSync(path.join(plan.lockKey, 'late.txt'), 'before\n');
    fs.writeFileSync(path.join(plan.lockKey, 'secret.env'), 'before\n');
    // The old status+`git diff HEAD` implementation could execute an external
    // diff driver. Keep the sentinel outside the checkout being removed.
    const textconvRan = path.join(repoParent, 'textconv-ran');
    const textconvScript = path.join(repoParent, 'textconv.cjs');
    fs.writeFileSync(
      textconvScript,
      `require('node:fs').writeFileSync(${JSON.stringify(textconvRan)}, 'ran');\n`,
    );
    git(
      plan.lockKey,
      'config',
      'diff.trap.textconv',
      `"${process.execPath}" "${textconvScript}"`,
    );
    fs.writeFileSync(
      path.join(plan.lockKey, '.gitattributes'),
      '.gitignore diff=trap\n',
    );
    fs.appendFileSync(path.join(plan.lockKey, '.gitignore'), 'tracked-edit\n');
    // Positive control: the configured driver really runs when textconv is
    // requested. Clear its marker before the production path so the final
    // absence pins the implementation rather than a malformed configuration.
    execFileSync('git', ['diff', '--textconv', 'HEAD'], {
      cwd: plan.lockKey,
      stdio: 'pipe',
    });
    expect(fs.existsSync(textconvRan)).toBe(true);
    fs.rmSync(textconvRan);
    // Incompressible payload keeps the tar window open long enough for an
    // editor autosave to land mid-capture.
    fs.writeFileSync(
      path.join(plan.lockKey, 'payload.bin'),
      randomBytes(256 * 1024 * 1024),
    );
    const lateEdit = editAtCaptureStart(plan.sessionId, () => {
      fs.writeFileSync(
        path.join(plan.lockKey, 'late.txt'),
        'after-untracked\n',
      );
      fs.writeFileSync(
        path.join(plan.lockKey, 'secret.env'),
        'after-ignored\n',
      );
    });
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      lateEdit.stop();
    }
    // Removal is conditional on the checkout still matching the capture:
    // late bytes must force preservation, and no diff driver may have run.
    expect(lateEdit.edited()).toBe(true);
    expect(archives(plan.sessionId)).toHaveLength(1);
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.readFileSync(path.join(plan.lockKey, 'late.txt'), 'utf8')).toBe(
      'after-untracked\n',
    );
    expect(fs.readFileSync(path.join(plan.lockKey, 'secret.env'), 'utf8')).toBe(
      'after-ignored\n',
    );
    expect(fs.existsSync(textconvRan)).toBe(false);
  }, 60_000);
});
