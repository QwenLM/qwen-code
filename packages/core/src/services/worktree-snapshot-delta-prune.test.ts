/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeCarriedIdentities,
  worktreeHasWork,
} from './gitWorktreeService.js';

const unlinkControl = vi.hoisted(() => ({
  enoentPath: undefined as string | undefined,
  eaccesPath: undefined as string | undefined,
  alreadyRemovedPaths: [] as string[],
}));

const scanControl = vi.hoisted(() => ({
  unreadableDirectory: undefined as
    | { dir: string; calls: number; failOnCall: number }
    | undefined,
  unreadableFile: undefined as string | undefined,
}));

const anchorRaceControl = vi.hoisted(() => ({
  enabled: false,
  captureRequested: false,
  pruneOperationStarted: false,
  ref: '',
  refMutations: [] as Array<'delete-anchor' | 'set-anchor'>,
  capture: undefined as (() => Promise<void>) | undefined,
  capturePromise: undefined as Promise<void> | undefined,
}));

vi.mock('../utils/git-branches.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/git-branches.js')>();
  return {
    ...actual,
    runGit: (async (...args: Parameters<typeof actual.runGit>) => {
      if (
        anchorRaceControl.enabled &&
        args[1].includes('update-ref') &&
        args[1].includes(anchorRaceControl.ref)
      ) {
        if (args[1].includes('-d')) {
          const capture = (anchorRaceControl.capturePromise ??=
            anchorRaceControl.capture?.());
          if (!anchorRaceControl.pruneOperationStarted) await capture;
          anchorRaceControl.refMutations.push('delete-anchor');
        } else {
          anchorRaceControl.refMutations.push('set-anchor');
        }
      }
      return actual.runGit(...args);
    }) as typeof actual.runGit,
  };
});

vi.mock('./worktree-snapshot-anchor-lock.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./worktree-snapshot-anchor-lock.js')>();
  return {
    ...actual,
    withWorktreeSnapshotAnchorOp: <T>(
      repoDir: string,
      operation: () => Promise<T>,
    ): Promise<T> => {
      const isTestCapture = anchorRaceControl.captureRequested;
      return actual.withWorktreeSnapshotAnchorOp(repoDir, () => {
        // Reaching the operation body proves that the real repository lock
        // was acquired, not merely that its wrapper was invoked.
        if (anchorRaceControl.enabled && !isTestCapture) {
          anchorRaceControl.pruneOperationStarted = true;
        }
        return operation();
      });
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      const rule = scanControl.unreadableDirectory;
      if (rule && String(args[0]) === rule.dir) {
        rule.calls += 1;
        if (rule.calls === rule.failOnCall) {
          throw Object.assign(new Error('snapshot directory unreadable'), {
            code: 'EACCES',
          });
        }
      }
      return actual.readdir(...args);
    }) as typeof actual.readdir,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      if (String(args[0]) === scanControl.unreadableFile) {
        throw Object.assign(new Error('snapshot member unreadable'), {
          code: 'EACCES',
        });
      }
      return actual.lstat(...args);
    }) as typeof actual.lstat,
    unlink: (async (file: Parameters<typeof actual.unlink>[0]) => {
      if (unlinkControl.alreadyRemovedPaths.includes(String(file))) {
        await actual.unlink(file);
        throw Object.assign(new Error('file removed concurrently'), {
          code: 'ENOENT',
        });
      }
      if (
        unlinkControl.enoentPath !== undefined &&
        String(file) === unlinkControl.enoentPath
      ) {
        return Promise.reject(
          Object.assign(new Error('file removed concurrently'), {
            code: 'ENOENT',
          }),
        );
      }
      if (
        unlinkControl.eaccesPath !== undefined &&
        String(file) === unlinkControl.eaccesPath
      ) {
        return Promise.reject(
          Object.assign(new Error('partial removal denied'), {
            code: 'EACCES',
          }),
        );
      }
      return actual.unlink(file);
    }) as typeof actual.unlink,
  };
});
import {
  LEGACY_FULL_SNAPSHOT_SCHEMA_VERSION,
  WORKTREE_SNAPSHOT_SCHEMA_VERSION,
  WorktreeSnapshotBoundExceededError,
  buildWorktreeSnapshotMeta,
  captureWorktreeSnapshot,
  pruneWorktreeSnapshots,
  readWorktreeSnapshotMeta,
  removeWorktreeSnapshotsForSessionSync,
  restoreWorktreeSnapshot,
  verifyRestoredWorktreeSnapshot,
} from './worktree-snapshot-service.js';
import { writeWorktreeSession } from './worktreeSessionService.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

describe('worktree delta snapshots, disposable subpaths, bounds, and pruning', () => {
  let root: string;
  let repo: string;
  let snapshotDir: string;

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-delta-')),
    );
    repo = path.join(root, 'repo');
    snapshotDir = path.join(root, 'snapshots');
    await fs.mkdir(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    for (let i = 0; i < 10; i++) {
      await fs.writeFile(path.join(repo, `tracked-${i}.txt`), `base-${i}\n`);
    }
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'initial', '--no-verify');
  });

  afterEach(async () => {
    anchorRaceControl.enabled = false;
    anchorRaceControl.captureRequested = false;
    anchorRaceControl.pruneOperationStarted = false;
    anchorRaceControl.ref = '';
    anchorRaceControl.refMutations = [];
    anchorRaceControl.capture = undefined;
    anchorRaceControl.capturePromise = undefined;
    unlinkControl.alreadyRemovedPaths = [];
    await fs.rm(root, { recursive: true, force: true });
  });

  async function listArchiveMembers(archivePath: string): Promise<string[]> {
    const members: string[] = [];
    await tar.t({
      file: archivePath,
      strict: true,
      onReadEntry: (entry) => {
        members.push(entry.path);
      },
    });
    return members;
  }

  it('captures a clean checkout as a tiny root-only archive that verifies and restores', async () => {
    const head = git(repo, 'rev-parse', 'HEAD');
    const meta = await buildWorktreeSnapshotMeta(repo, {
      sessionId: 'sess-clean',
      slug: 'clean',
      baseCommit: head,
    });
    const result = await captureWorktreeSnapshot({
      worktreePath: repo,
      snapshotDir,
      meta,
    });
    expect(result.checkoutMatchesCapture).toBe(true);
    const stat = await fs.stat(result.snapshotPath);
    expect(stat.size).toBeLessThan(512);
    expect(await listArchiveMembers(result.snapshotPath)).toEqual(['./']);

    const readMeta = await readWorktreeSnapshotMeta(result.metaPath);
    expect(readMeta.version).toBe(WORKTREE_SNAPSHOT_SCHEMA_VERSION);
    expect(readMeta.version).toBe(4);

    const restored = path.join(root, 'restored-clean');
    git(repo, 'worktree', 'add', '--detach', restored, head);
    await restoreWorktreeSnapshot(result.snapshotPath, restored, readMeta);
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath: result.snapshotPath,
        meta: { ...readMeta, branch: '' },
      }),
    ).toBe(true);
    // Late edit to an untouched tracked file must fail delta verification.
    await fs.writeFile(path.join(restored, 'tracked-0.txt'), 'tampered\n');
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath: result.snapshotPath,
        meta: { ...readMeta, branch: '' },
      }),
    ).toBe(false);
  });

  it('rejects captured and newly added non-disposable empty directory drift', async () => {
    const capturedEmptyDir = path.join(repo, 'captured-empty');
    await fs.mkdir(capturedEmptyDir);
    const meta = await buildWorktreeSnapshotMeta(repo, {
      sessionId: 'sess-empty-dir-drift',
      slug: 'empty-dir-drift',
      baseCommit: git(repo, 'rev-parse', 'HEAD'),
    });
    const result = await captureWorktreeSnapshot({
      worktreePath: repo,
      snapshotDir,
      meta,
    });
    expect(result.checkoutMatchesCapture).toBe(true);
    const readMeta = await readWorktreeSnapshotMeta(result.metaPath);
    const verify = () =>
      verifyRestoredWorktreeSnapshot({
        worktreePath: repo,
        snapshotPath: result.snapshotPath,
        meta: readMeta,
      });

    await expect(verify()).resolves.toBe(true);
    await fs.rmdir(capturedEmptyDir);
    await expect(verify()).resolves.toBe(false);
    await fs.mkdir(capturedEmptyDir);
    await fs.mkdir(path.join(repo, 'fresh-empty'));
    await expect(verify()).resolves.toBe(false);
  });

  it('archives only changed/untracked files in delta mode and omits untouched tracked files', async () => {
    await fs.writeFile(path.join(repo, 'tracked-3.txt'), 'edited-3\n');
    await fs.writeFile(path.join(repo, 'brand-new.txt'), 'hello\n');
    const head = git(repo, 'rev-parse', 'HEAD');
    const meta = await buildWorktreeSnapshotMeta(repo, {
      sessionId: 'sess-dirty',
      slug: 'dirty',
      baseCommit: head,
    });
    const result = await captureWorktreeSnapshot({
      worktreePath: repo,
      snapshotDir,
      meta,
    });
    expect(result.checkoutMatchesCapture).toBe(true);
    const members = await listArchiveMembers(result.snapshotPath);
    expect(members).toEqual(['./', 'brand-new.txt', 'tracked-3.txt']);

    const readMeta = await readWorktreeSnapshotMeta(result.metaPath);
    const restored = path.join(root, 'restored-dirty');
    git(repo, 'worktree', 'add', '--detach', restored, head);
    await restoreWorktreeSnapshot(result.snapshotPath, restored, readMeta);
    expect(
      await fs.readFile(path.join(restored, 'tracked-0.txt'), 'utf8'),
    ).toBe('base-0\n');
    expect(
      await fs.readFile(path.join(restored, 'tracked-3.txt'), 'utf8'),
    ).toBe('edited-3\n');
    expect(
      await fs.readFile(path.join(restored, 'brand-new.txt'), 'utf8'),
    ).toBe('hello\n');
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath: result.snapshotPath,
        meta: { ...readMeta, branch: '' },
      }),
    ).toBe(true);
  });

  it('waives and excludes ignored .qwen/worktrees, .qwen/tmp, .qwen/cache under both per-child and collapsed .qwen/ ignores while preserving sibling config', async () => {
    // Case A: collapsed whole-directory `.qwen/` ignore with only disposable subtrees.
    await fs.writeFile(path.join(repo, '.gitignore'), '.qwen/\ntarget/\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-qm', 'ignore qwen and target', '--no-verify');

    await fs.mkdir(path.join(repo, '.qwen', 'worktrees', 'nested'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(repo, '.qwen', 'worktrees', 'nested', 'huge.txt'),
      'nested-worktree-data\n',
    );
    await fs.mkdir(path.join(repo, '.qwen', 'tmp'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.qwen', 'tmp', 'scratch.log'),
      'scratch\n',
    );
    await fs.mkdir(path.join(repo, 'target', 'debug'), { recursive: true });
    await fs.writeFile(
      path.join(repo, 'target', 'debug', 'app.o'),
      'object-bytes\n',
    );

    await fs.writeFile(path.join(repo, 'target/CACHEDIR.TAG'), 'cache');
    expect(await worktreeHasWork(repo)).toBe(false);

    const head = git(repo, 'rev-parse', 'HEAD');
    const cleanMeta = await buildWorktreeSnapshotMeta(repo, {
      sessionId: 'sess-qwen-clean',
      slug: 'qwen-clean',
      baseCommit: head,
    });
    const cleanSnap = await captureWorktreeSnapshot({
      worktreePath: repo,
      snapshotDir,
      meta: cleanMeta,
    });
    expect(cleanSnap.checkoutMatchesCapture).toBe(true);
    expect(await listArchiveMembers(cleanSnap.snapshotPath)).toEqual(['./']);

    // Case B: sibling non-disposable config and agent artifacts inside collapsed
    // `.qwen/` fail closed (count as work) and are archived while `.qwen/worktrees`
    // and `.qwen/tmp` remain excluded.
    await fs.writeFile(
      path.join(repo, '.qwen', 'settings.local.json'),
      '{"keep":true}\n',
    );
    await fs.mkdir(path.join(repo, '.qwen', 'pr-drafts'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.qwen', 'pr-drafts', 'draft.md'),
      '# draft\n',
    );
    expect(await worktreeHasWork(repo)).toBe(true);
    await fs.writeFile(path.join(repo, 'target/report.csv'), 'keep');
    const dirtyMeta = await buildWorktreeSnapshotMeta(repo, {
      sessionId: 'sess-qwen-config',
      slug: 'qwen-config',
      baseCommit: head,
    });
    const dirtySnap = await captureWorktreeSnapshot({
      worktreePath: repo,
      snapshotDir,
      meta: dirtyMeta,
    });
    expect(dirtySnap.checkoutMatchesCapture).toBe(true);
    const members = await listArchiveMembers(dirtySnap.snapshotPath);
    expect(members).toContain('.qwen/settings.local.json');
    expect(members).toContain('.qwen/pr-drafts/draft.md');
    expect(members.some((m) => m.includes('worktrees'))).toBe(false);
    expect(members.some((m) => m.includes('.qwen/tmp'))).toBe(false);
    expect(members.some((m) => m.includes('target/debug'))).toBe(false);
    expect(members).not.toContain('target/CACHEDIR.TAG');
    expect(members).toContain('target/report.csv');

    const readMeta = await readWorktreeSnapshotMeta(dirtySnap.metaPath);
    const restored = path.join(root, 'restored-qwen-config');
    git(repo, 'worktree', 'add', '--detach', restored, head);
    await restoreWorktreeSnapshot(dirtySnap.snapshotPath, restored, readMeta);
    expect(
      await fs.readFile(
        path.join(restored, '.qwen', 'settings.local.json'),
        'utf8',
      ),
    ).toBe('{"keep":true}\n');
    expect(
      await fs.readFile(
        path.join(restored, '.qwen', 'pr-drafts', 'draft.md'),
        'utf8',
      ),
    ).toBe('# draft\n');
    await expect(
      fs.access(path.join(restored, '.qwen', 'worktrees')),
    ).rejects.toThrow();

    // Case C: an empty collapsed `.qwen/` directory fails closed as work.
    await fs.rm(path.join(repo, '.qwen'), { recursive: true, force: true });
    await fs.rm(path.join(repo, 'target'), { recursive: true, force: true });
    await fs.mkdir(path.join(repo, '.qwen'));
    expect(await worktreeHasWork(repo)).toBe(true);
  });

  it('produces a strict root-only archive without spurious empty ancestor dirs when disposable subpaths use per-file /** globs', async () => {
    await fs.writeFile(
      path.join(repo, '.gitignore'),
      '.qwen/tmp/**\ntarget/debug/**\n',
    );
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-qm', 'per-file disposable globs', '--no-verify');

    await fs.mkdir(path.join(repo, '.qwen', 'tmp', 'deep'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(repo, '.qwen', 'tmp', 'deep', 'scratch.bin'),
      'scratch-bytes\n',
    );
    await fs.mkdir(path.join(repo, 'target', 'debug', 'deps'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(repo, 'target', 'debug', 'deps', 'lib.rlib'),
      'rlib-bytes\n',
    );

    expect(await worktreeHasWork(repo)).toBe(false);
    const head = git(repo, 'rev-parse', 'HEAD');
    const meta = await buildWorktreeSnapshotMeta(repo, {
      sessionId: 'sess-glob-clean',
      slug: 'glob-clean',
      baseCommit: head,
    });
    const snap = await captureWorktreeSnapshot({
      worktreePath: repo,
      snapshotDir,
      meta,
    });
    expect(snap.checkoutMatchesCapture).toBe(true);
    expect(await listArchiveMembers(snap.snapshotPath)).toEqual(['./']);
    expect((await fs.stat(snap.snapshotPath)).size).toBeLessThan(512);

    const readMeta = await readWorktreeSnapshotMeta(snap.metaPath);
    const restored = path.join(root, 'restored-glob-clean');
    git(repo, 'worktree', 'add', '--detach', restored, head);
    await restoreWorktreeSnapshot(snap.snapshotPath, restored, readMeta);
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath: snap.snapshotPath,
        meta: { ...readMeta, branch: '' },
      }),
    ).toBe(true);
  });

  it.each(['dist/report.csv', 'reports/report.csv', 'dist/archive.zip'])(
    'keeps %s alongside a pristine carry and ignored build output',
    async (report) => {
      await fs.writeFile(
        path.join(repo, '.gitignore'),
        'dist/*.js\n*.csv\n*.zip\nreports/\n',
      );
      git(repo, 'add', '.gitignore');
      git(repo, 'commit', '-qm', 'ignore build files and reports');
      const worktreeRoot = 'reports';
      const worktreePath = path.join(repo, worktreeRoot, 'agent');
      git(repo, 'worktree', 'add', '--detach', worktreePath, 'HEAD');
      await fs.writeFile(path.join(worktreePath, 'carry.txt'), 'unchanged');
      const carried = await computeCarriedIdentities(worktreePath, [
        'carry.txt',
      ]);
      await fs.mkdir(path.join(worktreePath, 'dist'));
      await fs.writeFile(path.join(worktreePath, 'dist/bundle.js'), 'build');
      expect(
        await worktreeHasWork(worktreePath, carried, { worktreeRoot }),
      ).toBe(false);

      const file = path.join(worktreePath, report);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'result\n');
      expect(
        await worktreeHasWork(worktreePath, carried, { worktreeRoot }),
      ).toBe(true);

      const meta = await buildWorktreeSnapshotMeta(worktreePath, {
        sessionId: 'sess-report',
        slug: 'agent',
        baseCommit: git(repo, 'rev-parse', 'HEAD'),
      });
      const snap = await captureWorktreeSnapshot({
        worktreePath,
        worktreeRoot,
        snapshotDir,
        meta,
      });
      expect(snap.checkoutMatchesCapture).toBe(true);
      const members = await listArchiveMembers(snap.snapshotPath);
      expect(members).toContain(report);
      expect(members).not.toContain('dist/bundle.js');

      await fs.writeFile(file, 'changed\n');
      expect(
        await verifyRestoredWorktreeSnapshot({
          worktreePath,
          worktreeRoot,
          snapshotPath: snap.snapshotPath,
          meta: await readWorktreeSnapshotMeta(snap.metaPath),
        }),
      ).toBe(false);
    },
  );

  it('waives and excludes an ignored custom worktreeRoot passed via options', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '.custom-wt/\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-qm', 'ignore custom wt', '--no-verify');
    await fs.mkdir(path.join(repo, '.custom-wt', 'a'), { recursive: true });
    await fs.writeFile(path.join(repo, '.custom-wt', 'a', 'f.txt'), 'x\n');

    expect(await worktreeHasWork(repo)).toBe(true);
    expect(
      await worktreeHasWork(repo, undefined, { worktreeRoot: '.custom-wt' }),
    ).toBe(false);

    const head = git(repo, 'rev-parse', 'HEAD');
    const meta = await buildWorktreeSnapshotMeta(repo, {
      sessionId: 'sess-custom-root',
      slug: 'custom-root',
      baseCommit: head,
    });
    const snap = await captureWorktreeSnapshot({
      worktreePath: repo,
      snapshotDir,
      meta,
      worktreeRoot: '.custom-wt',
    });
    expect(snap.checkoutMatchesCapture).toBe(true);
    expect(await listArchiveMembers(snap.snapshotPath)).toEqual(['./']);
  });

  it('verifies a v3 delta that omitted an ignored report under dist', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.csv\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-qm', 'ignore reports');
    await fs.mkdir(path.join(repo, 'dist'));
    await fs.writeFile(path.join(repo, 'dist/report.csv'), 'report');
    await fs.writeFile(path.join(repo, 'notes.txt'), 'original');
    await fs.mkdir(snapshotDir);
    const snapshotPath = path.join(snapshotDir, 'v3.tar.gz');
    const metaPath = path.join(snapshotDir, 'v3.json');
    await tar.create({ cwd: repo, file: snapshotPath, gzip: true }, [
      'notes.txt',
    ]);
    const head = git(repo, 'rev-parse', 'HEAD');
    await fs.writeFile(
      metaPath,
      JSON.stringify({
        version: 3,
        sessionId: 'sess-v3',
        slug: 'v3',
        baseCommit: head,
        headCommit: head,
        branch: 'main',
        dirty: { tracked: 0, untracked: 1, deleted: [] },
        createdAt: 1000,
      }),
    );
    const options = {
      worktreePath: repo,
      snapshotPath,
      meta: await readWorktreeSnapshotMeta(metaPath),
    };
    await expect(verifyRestoredWorktreeSnapshot(options)).resolves.toBe(true);
    await fs.writeFile(path.join(repo, 'notes.txt'), 'changed');
    await expect(verifyRestoredWorktreeSnapshot(options)).resolves.toBe(false);
  });

  it('remains backward-compatible with legacy v2 full-tree snapshots', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), 'dist/*.js\n');
    await fs.mkdir(path.join(repo, 'dist'));
    await fs.writeFile(path.join(repo, 'tracked-0.txt'), 'v2-edit\n');
    const head = git(repo, 'rev-parse', 'HEAD');
    await fs.mkdir(snapshotDir, { recursive: true });
    const v2Tar = path.join(
      snapshotDir,
      'sess-v2.1000.1.worktree-snapshot.tar.gz',
    );
    const v2Json = path.join(
      snapshotDir,
      'sess-v2.1000.1.worktree-snapshot.json',
    );
    await tar.create(
      {
        cwd: repo,
        file: v2Tar,
        gzip: true,
        portable: true,
        noMtime: true,
        jobs: 1,
        filter: (p) => p !== './.git' && !p.startsWith('./.git/'),
      },
      ['.'],
    );
    await fs.writeFile(
      v2Json,
      JSON.stringify({
        version: LEGACY_FULL_SNAPSHOT_SCHEMA_VERSION,
        sessionId: 'sess-v2',
        slug: 'v2-slug',
        baseCommit: head,
        headCommit: head,
        branch: 'main',
        dirty: { tracked: 1, untracked: 0, deleted: [] },
        createdAt: 1000,
      }),
    );

    const readMeta = await readWorktreeSnapshotMeta(v2Json);
    expect(readMeta.version).toBe(2);

    const restored = path.join(root, 'restored-v2');
    git(repo, 'worktree', 'add', '--detach', restored, head);
    await restoreWorktreeSnapshot(v2Tar, restored, readMeta);
    await fs.writeFile(path.join(restored, 'dist/bundle.js'), 'rebuilt');
    expect(
      await fs.readFile(path.join(restored, 'tracked-0.txt'), 'utf8'),
    ).toBe('v2-edit\n');
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath: v2Tar,
        meta: { ...readMeta, branch: '' },
      }),
    ).toBe(true);
  });

  it('enforces maxFiles and maxTotalBytes bounds before creating any archive and deduplicates hardlinked bytes', async () => {
    const head = git(repo, 'rev-parse', 'HEAD');
    for (let i = 0; i < 4; i++) {
      await fs.writeFile(path.join(repo, `extra-${i}.txt`), '1234567890');
    }
    const meta = await buildWorktreeSnapshotMeta(repo, {
      sessionId: 'sess-bound',
      slug: 'bound',
      baseCommit: head,
    });
    await expect(
      captureWorktreeSnapshot({
        worktreePath: repo,
        snapshotDir,
        meta,
        bounds: { maxFiles: 3 },
      }),
    ).rejects.toThrow(WorktreeSnapshotBoundExceededError);
    await expect(fs.readdir(snapshotDir)).rejects.toThrow();

    await expect(
      captureWorktreeSnapshot({
        worktreePath: repo,
        snapshotDir,
        meta,
        bounds: { maxTotalBytes: 20 },
      }),
    ).rejects.toThrow(/byte bound/);
    await expect(fs.readdir(snapshotDir)).rejects.toThrow();

    // Clean out extra files and verify hardlinked pair counts bytes once.
    for (let i = 0; i < 4; i++) {
      await fs.rm(path.join(repo, `extra-${i}.txt`));
    }
    await fs.writeFile(path.join(repo, 'hl-a.bin'), Buffer.alloc(80, 1));
    await fs.link(path.join(repo, 'hl-a.bin'), path.join(repo, 'hl-b.bin'));
    const hlMeta = await buildWorktreeSnapshotMeta(repo, {
      sessionId: 'sess-hl',
      slug: 'hl',
      baseCommit: head,
    });
    const hlResult = await captureWorktreeSnapshot({
      worktreePath: repo,
      snapshotDir,
      meta: hlMeta,
      bounds: { maxTotalBytes: 100 },
    });
    expect(hlResult.checkoutMatchesCapture).toBe(true);
  });

  it('removes owned session snapshots synchronously and prunes expired/over-quota snapshots safely', async () => {
    const activeDir = path.join(root, 'chats');
    const archivedDir = path.join(root, 'chats', 'archive');
    await fs.mkdir(archivedDir, { recursive: true });

    const writeFakePair = async (
      dir: string,
      sessionId: string,
      stemSuffix: string,
      bytes: number,
      mtimeMs: number,
    ) => {
      const archiveKey = `${sessionId}.${stemSuffix}.worktree-snapshot.tar.gz`;
      const tarPath = path.join(dir, archiveKey);
      const jsonPath = path.join(
        dir,
        `${sessionId}.${stemSuffix}.worktree-snapshot.json`,
      );
      await fs.writeFile(tarPath, Buffer.alloc(bytes, 7));
      await fs.writeFile(jsonPath, '{}');
      const sec = mtimeMs / 1000;
      await fs.utimes(tarPath, sec, sec);
      await fs.utimes(jsonPath, sec, sec);
      return { archiveKey, tarPath, jsonPath };
    };

    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const day = 24 * hour;

    // removeWorktreeSnapshotsForSessionSync removes only target session pairs,
    // without colliding with dotted sibling session ids (e.g. `foo` vs `foo.bar`).
    const delA = await writeFakePair(activeDir, 'foo', '1.1', 50, now);
    const keepDotted = await writeFakePair(
      activeDir,
      'foo.bar',
      '2.1',
      50,
      now,
    );
    const keepB = await writeFakePair(activeDir, 'sess-keep', '2.1', 50, now);
    expect(removeWorktreeSnapshotsForSessionSync(activeDir, 'foo')).toBe(2);
    await expect(fs.access(delA.tarPath)).rejects.toThrow();
    await expect(fs.access(delA.jsonPath)).rejects.toThrow();
    await expect(fs.access(keepDotted.tarPath)).resolves.toBeUndefined();
    await expect(fs.access(keepB.tarPath)).resolves.toBeUndefined();
    await fs.unlink(keepDotted.tarPath);
    await fs.unlink(keepDotted.jsonPath);

    // Pruning respects grace window, removes >30d expired, then enforces cap orphans -> archived -> active.
    const freshOrphan = await writeFakePair(
      activeDir,
      'fresh-orphan',
      '1.1',
      200,
      now - 60_000, // 1 min old (< 10 min grace)
    );
    const expiredActive = await writeFakePair(
      activeDir,
      'expired-active',
      '1.1',
      200,
      now - 35 * day,
    );
    const oldOrphan = await writeFakePair(
      activeDir,
      'old-orphan',
      '1.1',
      300,
      now - 2 * day,
    );
    const archivedRef = await writeFakePair(
      archivedDir,
      'archived-ref',
      '1.1',
      300,
      now - 3 * day,
    );
    const activeRef = await writeFakePair(
      activeDir,
      'active-ref',
      '1.1',
      300,
      now - 4 * day,
    );

    const report = await pruneWorktreeSnapshots({
      directories: [
        { dir: activeDir, archiveState: 'active' },
        { dir: archivedDir, archiveState: 'archived' },
      ],
      referencedArchiveKeys: new Set([
        keepB.archiveKey,
        expiredActive.archiveKey,
        archivedRef.archiveKey,
        activeRef.archiveKey,
      ]),
      maxAgeMs: 30 * day,
      maxTotalBytes: 600,
      graceWindowMs: 10 * 60 * 1000,
      nowMs: now,
    });

    // Expired removed first, then oldOrphan (unreferenced) + archivedRef evicted before activeRef.
    expect(report.removedGroups).toBe(3);
    await expect(fs.access(freshOrphan.tarPath)).resolves.toBeUndefined();
    await expect(fs.access(expiredActive.tarPath)).rejects.toThrow();
    await expect(fs.access(oldOrphan.tarPath)).rejects.toThrow();
    await expect(fs.access(archivedRef.tarPath)).rejects.toThrow();
    await expect(fs.access(activeRef.tarPath)).resolves.toBeUndefined();
  });

  it('does not evict a referenced snapshot after a scanned file disappears before unlink', async () => {
    const chatsDir = path.join(root, 'chats');
    await fs.mkdir(chatsDir, { recursive: true });
    const now = Date.now();
    const oldSec = (now - 20 * 60_000) / 1000;
    const makeGroup = async (id: string, index: number) => {
      const archiveKey = `${id}.${index}.1.worktree-snapshot.tar.gz`;
      const tarPath = path.join(chatsDir, archiveKey);
      const jsonPath = path.join(
        chatsDir,
        archiveKey.replace(/\.tar\.gz$/, '.json'),
      );
      await fs.writeFile(tarPath, Buffer.alloc(200));
      await fs.writeFile(jsonPath, Buffer.alloc(200));
      await fs.utimes(tarPath, oldSec, oldSec);
      await fs.utimes(jsonPath, oldSec, oldSec);
      return { archiveKey, tarPath, jsonPath };
    };
    const orphan = await makeGroup('orphan', 1);
    const active = await makeGroup('referenced-active', 2);
    unlinkControl.enoentPath = orphan.tarPath;
    try {
      const result = await pruneWorktreeSnapshots({
        directories: [{ dir: chatsDir, archiveState: 'active' }],
        referencedArchiveKeys: new Set([active.archiveKey]),
        maxAgeMs: 30 * 86_400_000,
        maxTotalBytes: 500,
        graceWindowMs: 60_000,
        nowMs: now,
      });
      expect(result).toMatchObject({
        removedGroups: 1,
        removedFiles: 1,
        freedBytes: 200,
      });
      await expect(fs.access(active.tarPath)).resolves.toBeUndefined();
      await expect(fs.access(active.jsonPath)).resolves.toBeUndefined();
    } finally {
      unlinkControl.enoentPath = undefined;
    }
  });

  it('tolerates disposable empty shells from a legacy v3 snapshot in the surviving original checkout', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '.qwen/tmp/**\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-qm', 'per-file disposable glob', '--no-verify');
    await fs.mkdir(path.join(repo, '.qwen', 'tmp'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.qwen', 'tmp', 'scratch.bin'),
      'disposable\n',
    );
    const head = git(repo, 'rev-parse', 'HEAD');
    const legacyTar = path.join(snapshotDir, 'legacy-shells.tar.gz');
    await fs.mkdir(snapshotDir, { recursive: true });
    await tar.create(
      {
        cwd: repo,
        file: legacyTar,
        gzip: true,
        portable: true,
        noMtime: true,
        noDirRecurse: true,
      },
      ['.qwen', '.qwen/tmp'],
    );
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: repo,
        snapshotPath: legacyTar,
        meta: {
          sessionId: 'legacy-shells',
          slug: 'legacy-shells',
          baseCommit: head,
          headCommit: head,
          branch: 'main',
          dirty: { tracked: 0, untracked: 0, deleted: [] },
          version: 3,
        },
      }),
    ).toBe(true);
  });

  it('rejects crafted delta archives containing traversal members or unsafe deleted paths during verification', async () => {
    const head = git(repo, 'rev-parse', 'HEAD');
    await fs.mkdir(snapshotDir, { recursive: true });
    const outsideFile = path.join(root, 'outside.txt');
    await fs.writeFile(outsideFile, 'secret\n');
    const badTar = path.join(
      snapshotDir,
      'sess-bad.1.1.worktree-snapshot.tar.gz',
    );
    await tar.create(
      {
        cwd: repo,
        file: badTar,
        gzip: true,
        portable: true,
        preservePaths: true,
      },
      ['../outside.txt'],
    );
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: repo,
        snapshotPath: badTar,
        meta: {
          version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
          sessionId: 'sess-bad',
          slug: 'bad',
          baseCommit: head,
          headCommit: head,
          branch: 'main',
          dirty: { tracked: 0, untracked: 0, deleted: [] },
        },
      }),
    ).toBe(false);

    const cleanMeta = await buildWorktreeSnapshotMeta(repo, {
      sessionId: 'sess-clean-del-check',
      slug: 'clean-del',
      baseCommit: head,
    });
    const cleanSnap = await captureWorktreeSnapshot({
      worktreePath: repo,
      snapshotDir,
      meta: cleanMeta,
    });
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: repo,
        snapshotPath: cleanSnap.snapshotPath,
        meta: {
          ...cleanMeta,
          version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
          dirty: { tracked: 0, untracked: 0, deleted: ['../outside.txt'] },
        },
      }),
    ).toBe(false);
  });

  it('preserves a snapshot whose binding is newer than the caller reference set', async () => {
    const chatsDir = path.join(root, 'chats-current-ref');
    await fs.mkdir(chatsDir, { recursive: true });
    const now = Date.now();
    const oldSec = (now - 20 * 60_000) / 1000;
    const makePair = async (id: string, index: number) => {
      const archiveKey = `${id}.${index}.1.worktree-snapshot.tar.gz`;
      const tarPath = path.join(chatsDir, archiveKey);
      const jsonPath = path.join(
        chatsDir,
        archiveKey.replace(/\.tar\.gz$/, '.json'),
      );
      await fs.writeFile(tarPath, Buffer.alloc(200));
      await fs.writeFile(jsonPath, '{}');
      await fs.utimes(tarPath, oldSec, oldSec);
      await fs.utimes(jsonPath, oldSec, oldSec);
      return { archiveKey, tarPath };
    };
    const orphan = await makePair('orphan-late', 1);
    const bound = await makePair('bound-late', 2);
    const tarPath = bound.tarPath;
    const sidecarPath = path.join(chatsDir, 'bound-late.worktree.json');
    const session = {
      slug: 'bound-late',
      worktreePath: path.join(root, 'wt'),
      worktreeBranch: 'worktree-bound-late',
      originalCwd: root,
      originalBranch: 'main',
      originalHeadCommit: 'abc1234',
      worktreeRemoved: { archiveKey: bound.archiveKey },
    };
    await writeWorktreeSession(sidecarPath, session);

    const options = {
      directories: [{ dir: chatsDir, archiveState: 'active' as const }],
      referencedArchiveKeys: new Set<string>(),
      maxAgeMs: 30 * 86_400_000,
      maxTotalBytes: 250,
      graceWindowMs: 0,
      nowMs: now,
    };
    expect((await pruneWorktreeSnapshots(options)).removedGroups).toBe(1);
    await expect(fs.access(orphan.tarPath)).rejects.toThrow();
    await expect(fs.access(tarPath)).resolves.toBeUndefined();

    const { worktreeRemoved: _removed, ...unbound } = session;
    await writeWorktreeSession(sidecarPath, unbound);
    expect(
      (await pruneWorktreeSnapshots({ ...options, maxTotalBytes: 100 }))
        .removedGroups,
    ).toBe(1);
    await expect(fs.access(tarPath)).rejects.toThrow();
  });

  it('aborts pruning when a sidecar reference is unreadable', async () => {
    const chatsDir = path.join(root, 'chats-unreadable-ref');
    await fs.mkdir(chatsDir, { recursive: true });
    const now = Date.now();
    const oldSec = (now - 20 * 60_000) / 1000;
    const archiveKey = 'orphan.1.1.worktree-snapshot.tar.gz';
    const tarPath = path.join(chatsDir, archiveKey);
    await fs.writeFile(tarPath, Buffer.alloc(200));
    await fs.utimes(tarPath, oldSec, oldSec);
    const badPath = path.join(chatsDir, 'bad.worktree.json');
    await fs.writeFile(badPath, '{not-json');

    await expect(
      pruneWorktreeSnapshots({
        directories: [{ dir: chatsDir, archiveState: 'active' }],
        maxAgeMs: 1,
        graceWindowMs: 0,
        nowMs: now,
      }),
    ).rejects.toThrow(badPath);
    await expect(fs.access(tarPath)).resolves.toBeUndefined();
  });

  it('tolerates a hard-linked crash-residue sidecar (nlink === 2) while preserving its referenced archive (R4-4)', async () => {
    const chatsDir = path.join(root, 'chats-nlink2-residue');
    await fs.mkdir(chatsDir, { recursive: true });
    const now = Date.now();
    const oldSec = (now - 20 * 60_000) / 1000;
    const makePair = async (id: string, index: number) => {
      const archiveKey = `${id}.${index}.1.worktree-snapshot.tar.gz`;
      const tarPath = path.join(chatsDir, archiveKey);
      const jsonPath = path.join(
        chatsDir,
        archiveKey.replace(/\.tar\.gz$/, '.json'),
      );
      await fs.writeFile(tarPath, Buffer.alloc(200));
      await fs.writeFile(jsonPath, '{}');
      await fs.utimes(tarPath, oldSec, oldSec);
      await fs.utimes(jsonPath, oldSec, oldSec);
      return { archiveKey, tarPath };
    };
    const orphan = await makePair('orphan-over-cap', 1);
    const referenced = await makePair('hardlinked-ref', 2);
    const sidecarPath = path.join(chatsDir, 'hardlinked-ref.worktree.json');
    const linkResiduePath = path.join(chatsDir, 'hardlinked-ref.tmp.link');
    await writeWorktreeSession(sidecarPath, {
      slug: 'hardlinked-ref',
      worktreePath: path.join(root, 'wt-hardlink'),
      worktreeBranch: 'worktree-hardlinked-ref',
      originalCwd: root,
      originalBranch: 'main',
      originalHeadCommit: 'abc1234',
      worktreeRemoved: { archiveKey: referenced.archiveKey },
    });
    await fs.link(sidecarPath, linkResiduePath);
    expect((await fs.lstat(sidecarPath)).nlink).toBe(2);

    const report = await pruneWorktreeSnapshots({
      directories: [{ dir: chatsDir, archiveState: 'active' }],
      referencedArchiveKeys: new Set<string>(),
      maxAgeMs: 30 * 86_400_000,
      maxTotalBytes: 250,
      graceWindowMs: 0,
      nowMs: now,
    });
    expect(report.removedGroups).toBe(1);
    await expect(fs.access(orphan.tarPath)).rejects.toThrow();
    await expect(fs.access(referenced.tarPath)).resolves.toBeUndefined();
  });
});
