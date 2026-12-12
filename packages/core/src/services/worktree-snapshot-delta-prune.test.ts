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
import { worktreeHasWork } from './gitWorktreeService.js';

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
  anchorDetachedSnapshotCommit,
  buildWorktreeSnapshotMeta,
  captureWorktreeSnapshot,
  pruneWorktreeSnapshots,
  readWorktreeSnapshotMeta,
  removeWorktreeSnapshotsForSessionSync,
  restoreWorktreeSnapshot,
  selectWorktreeSnapshot,
  unanchorDetachedSnapshotCommit,
  verifyRestoredWorktreeSnapshot,
} from './worktree-snapshot-service.js';
import {
  hasWorktreeSnapshotFileForSession,
  isWorktreeSnapshotFileForSessionSync,
} from './worktree-snapshot-prune.js';
import { withWorktreeSnapshotAnchorOp } from './worktree-snapshot-anchor-lock.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

describe('worktree v3 delta snapshots, disposable subpaths, bounds, and pruning', () => {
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

  async function writeExpiredNumericAndLegacyPair(
    sessionId: string,
    numericDir = snapshotDir,
    legacyDir = snapshotDir,
  ) {
    await fs.mkdir(numericDir, { recursive: true });
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(
      path.join(repo, `prune-base-${sessionId}.txt`),
      `base-for-${sessionId}\n`,
    );
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'orphaned snapshot base', '--no-verify');
    const base = git(repo, 'rev-parse', 'HEAD');
    const capturedWorktree = path.join(root, `capture-${sessionId}`);
    git(repo, 'worktree', 'add', '--detach', capturedWorktree, base);
    await fs.writeFile(
      path.join(capturedWorktree, 'tracked-0.txt'),
      `capture-for-${sessionId}\n`,
    );
    const captured = await captureWorktreeSnapshot({
      worktreePath: capturedWorktree,
      snapshotDir: numericDir,
      meta: await buildWorktreeSnapshotMeta(capturedWorktree, {
        sessionId,
        slug: 'mixed-prune',
        baseCommit: base,
      }),
    });
    const expiredTar = path.join(
      numericDir,
      `${sessionId}.1.1.worktree-snapshot.tar.gz`,
    );
    const expiredMeta = path.join(
      numericDir,
      `${sessionId}.1.1.worktree-snapshot.json`,
    );
    await fs.rename(captured.snapshotPath, expiredTar);
    await fs.rename(captured.metaPath, expiredMeta);
    const legacyTar = path.join(
      legacyDir,
      `${sessionId}.older.worktree-snapshot.tar.gz`,
    );
    const legacyMeta = path.join(
      legacyDir,
      `${sessionId}.older.worktree-snapshot.json`,
    );
    await fs.copyFile(expiredTar, legacyTar);
    await fs.copyFile(expiredMeta, legacyMeta);
    const expiredSeconds = (Date.now() - 60_000) / 1000;
    await fs.utimes(expiredTar, expiredSeconds, expiredSeconds);
    await fs.utimes(expiredMeta, expiredSeconds, expiredSeconds);
    git(repo, 'worktree', 'remove', '--force', capturedWorktree);
    git(repo, 'reset', '--hard', 'HEAD~1');
    return { base, expiredTar, expiredMeta, legacyTar, legacyMeta };
  }

  it('keeps exact numeric session ownership ahead of the legacy fallback', async () => {
    const sibling = path.join(
      root,
      'sess-owner.dotted.1.1.worktree-snapshot.tar.gz',
    );
    await fs.writeFile(sibling, 'numeric sibling\n');
    expect(await hasWorktreeSnapshotFileForSession(root, 'sess-owner')).toBe(
      false,
    );
    expect(
      await hasWorktreeSnapshotFileForSession(root, 'sess-owner.dotted'),
    ).toBe(true);

    const legacy = path.join(root, 'sess-owner.older.worktree-snapshot.tar.gz');
    await fs.rename(sibling, legacy);
    expect(await hasWorktreeSnapshotFileForSession(root, 'sess-owner')).toBe(
      true,
    );
  });

  it('attributes only parsed regular files to the requested session', async () => {
    const sessionId = 'sess-owner';
    const metaPath = path.join(
      root,
      `${sessionId}.123.9.worktree-snapshot.json`,
    );
    expect(isWorktreeSnapshotFileForSessionSync(metaPath, sessionId)).toBe(
      false,
    );
    await fs.writeFile(metaPath, '{}\n');
    expect(isWorktreeSnapshotFileForSessionSync(metaPath, sessionId)).toBe(
      true,
    );
    expect(
      isWorktreeSnapshotFileForSessionSync(metaPath, 'other-session'),
    ).toBe(false);

    const otherPath = path.join(
      root,
      'other-session.123.9.worktree-snapshot.json',
    );
    await fs.writeFile(otherPath, '{}\n');
    expect(isWorktreeSnapshotFileForSessionSync(otherPath, sessionId)).toBe(
      false,
    );
    const prefixSiblingPath = path.join(
      root,
      `${sessionId}-other.123.9.worktree-snapshot.json`,
    );
    await fs.writeFile(prefixSiblingPath, '{}\n');
    expect(
      isWorktreeSnapshotFileForSessionSync(prefixSiblingPath, sessionId),
    ).toBe(false);
    const archivePath = path.join(
      root,
      `${sessionId}.234.9.worktree-snapshot.tar.gz`,
    );
    await fs.writeFile(archivePath, '{}\n');
    expect(isWorktreeSnapshotFileForSessionSync(archivePath, sessionId)).toBe(
      true,
    );

    const notePath = path.join(
      root,
      `${sessionId}.notes.worktree-snapshot.json`,
    );
    await fs.writeFile(notePath, '{}\n');
    expect(isWorktreeSnapshotFileForSessionSync(notePath, sessionId)).toBe(
      false,
    );

    const directoryPath = path.join(
      root,
      `${sessionId}.456.9.worktree-snapshot.tar.gz`,
    );
    await fs.mkdir(directoryPath);
    expect(isWorktreeSnapshotFileForSessionSync(directoryPath, sessionId)).toBe(
      false,
    );

    const parentFile = path.join(root, 'not-a-directory');
    await fs.writeFile(parentFile, 'x');
    expect(() =>
      isWorktreeSnapshotFileForSessionSync(
        path.join(parentFile, `${sessionId}.1.1.worktree-snapshot.json`),
        sessionId,
      ),
    ).toThrow(/ENOTDIR/);
  });

  it.skipIf(process.platform === 'win32')(
    'does not follow a snapshot-shaped symlink to a regular file',
    async () => {
      const sessionId = 'sess-owner';
      const target = path.join(
        root,
        `${sessionId}.123.9.worktree-snapshot.json`,
      );
      await fs.writeFile(target, '{}\n');
      const link = path.join(root, `${sessionId}.456.9.worktree-snapshot.json`);
      await fs.symlink(target, link);
      expect(isWorktreeSnapshotFileForSessionSync(target, sessionId)).toBe(
        true,
      );
      expect(isWorktreeSnapshotFileForSessionSync(link, sessionId)).toBe(false);
    },
  );

  it('captures a clean checkout as a tiny v3 root-only archive that verifies and restores', async () => {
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
    expect(readMeta.version).toBe(3);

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
    // Late edit to an untouched tracked file must fail v3 verification.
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

  it('archives only changed/untracked files in v3 delta mode and omits untouched tracked files', async () => {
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

  it('remains backward-compatible with legacy v2 full-tree snapshots', async () => {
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

  it('credits a concurrently removed pair without overcounting or retaining its anchor', async () => {
    const chatsDir = path.join(root, 'chats');
    await fs.mkdir(chatsDir, { recursive: true });
    const now = Date.now();
    const writePair = async (
      sessionId: string,
      index: number,
      ageMs: number,
    ) => {
      const archiveKey = `${sessionId}.${index + 1}.1.worktree-snapshot.tar.gz`;
      const tarPath = path.join(chatsDir, archiveKey);
      const jsonPath = path.join(
        chatsDir,
        archiveKey.replace('.tar.gz', '.json'),
      );
      const mtimeMs = now - ageMs;
      for (const filePath of [tarPath, jsonPath]) {
        await fs.writeFile(filePath, Buffer.alloc(250));
        await fs.utimes(filePath, mtimeMs / 1000, mtimeMs / 1000);
      }
      return { archiveKey, tarPath, jsonPath };
    };
    const vanished = await writePair('gone-pair', 0, 40 * 60_000);
    const referenced = await writePair('referenced-pair', 1, 20 * 60_000);
    const detached = path.join(root, 'detached-all-gone');
    const baseHead = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'worktree', 'add', '--detach', detached, baseHead);
    await fs.writeFile(path.join(detached, 'orphan.txt'), 'base to retain\n');
    git(detached, 'add', '.');
    git(detached, 'commit', '-qm', 'detached all-gone', '--no-verify');
    const detachedHead = git(detached, 'rev-parse', 'HEAD');
    git(repo, 'worktree', 'remove', '--force', detached);
    expect(
      await anchorDetachedSnapshotCommit(repo, 'gone-pair', detachedHead),
    ).toBe(true);
    unlinkControl.alreadyRemovedPaths = [vanished.tarPath, vanished.jsonPath];
    try {
      const report = await pruneWorktreeSnapshots({
        directories: [{ dir: chatsDir, archiveState: 'active' }],
        referencedArchiveKeys: new Set([referenced.archiveKey]),
        maxTotalBytes: 500,
        graceWindowMs: 10 * 60_000,
        nowMs: now,
        repoDir: repo,
      });
      expect(report).toEqual({
        removedGroups: 0,
        removedFiles: 0,
        freedBytes: 0,
      });
      await expect(fs.access(vanished.tarPath)).rejects.toThrow();
      await expect(fs.access(vanished.jsonPath)).rejects.toThrow();
      await expect(fs.access(referenced.tarPath)).resolves.toBeUndefined();
      await expect(fs.access(referenced.jsonPath)).resolves.toBeUndefined();
      expect(
        git(
          repo,
          'for-each-ref',
          '--format=%(objectname)',
          'refs/qwen-worktree-snapshots/gone-pair',
        ),
      ).toBe('');
    } finally {
      unlinkControl.alreadyRemovedPaths = [];
    }
  });

  it('does not turn non-Git anchor cleanup into a prune failure', async () => {
    const chatsDir = path.join(root, 'plain-chats');
    const nonGitDir = path.join(root, 'plain-workspace');
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.mkdir(nonGitDir);
    for (const suffix of ['.tar.gz', '.json']) {
      const filePath = path.join(
        chatsDir,
        `non-git-session.1.1.worktree-snapshot${suffix}`,
      );
      await fs.writeFile(filePath, '{}');
      await fs.utimes(filePath, 0, 0);
    }

    await expect(
      pruneWorktreeSnapshots({
        directories: [{ dir: chatsDir, archiveState: 'archived' }],
        maxAgeMs: 1,
        graceWindowMs: 0,
        repoDir: nonGitDir,
      }),
    ).resolves.toEqual({ removedGroups: 1, removedFiles: 2, freedBytes: 4 });
    await expect(fs.readdir(chatsDir)).resolves.toEqual([]);
  });

  it('counts mixed unlink/ENOENT outcomes against the quota and preserves anchors on partial failures', async () => {
    const chatsDir = path.join(root, 'chats');
    await fs.mkdir(chatsDir, { recursive: true });
    const now = Date.now();
    const oldSec = (now - 20 * 60 * 1000) / 1000;
    const pairs = await Promise.all(
      [200, 100, 100, 50].map(async (bytes, index) => {
        const id = index === 3 ? 'referenced-active' : `orphan-${index}`;
        const archiveKey = `${id}.${index + 1}.1.worktree-snapshot.tar.gz`;
        const tarPath = path.join(chatsDir, archiveKey);
        const jsonPath = archiveKey.replace('.tar.gz', '.json');
        const fullJsonPath = path.join(chatsDir, jsonPath);
        await fs.writeFile(tarPath, Buffer.alloc(bytes));
        await fs.writeFile(fullJsonPath, '{}');
        await fs.utimes(tarPath, oldSec, oldSec);
        await fs.utimes(fullJsonPath, oldSec, oldSec);
        return { archiveKey, tarPath, fullJsonPath };
      }),
    );
    const detachedWorktree = path.join(root, 'detached-prune');
    const baseHead = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'worktree', 'add', '--detach', detachedWorktree, baseHead);
    await fs.writeFile(
      path.join(detachedWorktree, 'prune-anchor.txt'),
      'prune protected commit\n',
    );
    git(detachedWorktree, 'add', '.');
    git(detachedWorktree, 'commit', '-qm', 'prune anchor', '--no-verify');
    const detachedHead = git(detachedWorktree, 'rev-parse', 'HEAD');
    git(repo, 'worktree', 'remove', '--force', detachedWorktree);
    expect(
      await anchorDetachedSnapshotCommit(repo, 'orphan-2', detachedHead),
    ).toBe(true);
    unlinkControl.enoentPath = pairs[1]!.fullJsonPath;
    unlinkControl.eaccesPath = pairs[2]!.fullJsonPath;
    try {
      const result = await pruneWorktreeSnapshots({
        directories: [{ dir: chatsDir, archiveState: 'active' }],
        referencedArchiveKeys: new Set([pairs[3]!.archiveKey]),
        maxAgeMs: 30 * 86_400_000,
        maxTotalBytes: 1,
        graceWindowMs: 60_000,
        nowMs: now,
        repoDir: repo,
      });
      // orphan-1 has one actual unlink and one concurrent ENOENT, both
      // charged against the cap; orphan-2's EACCES file stays while the quota
      // accounting continues to evict eligible groups, including the active tail.
      expect(result.freedBytes).toBe(454);
      expect(result.removedGroups).toBe(4);
      await expect(fs.access(pairs[0]!.tarPath)).rejects.toThrow();
      await expect(fs.access(pairs[1]!.tarPath)).rejects.toThrow();
      await expect(fs.access(pairs[2]!.tarPath)).rejects.toThrow();
      // Minimum quota forces even the referenced tail to be attempted; the
      // EACCES group's metadata stays, so its detached anchor must survive.
      await expect(fs.access(pairs[3]!.tarPath)).rejects.toThrow();
      expect(
        git(
          repo,
          'rev-parse',
          '--verify',
          'refs/qwen-worktree-snapshots/orphan-2',
        ),
      ).toBe(detachedHead);
    } finally {
      unlinkControl.enoentPath = undefined;
      unlinkControl.eaccesPath = undefined;
    }
  });

  it('keeps non-Git session-maintenance operations usable', async () => {
    const workspace = path.join(root, 'not-a-git-workspace');
    await fs.mkdir(workspace);
    await expect(
      withWorktreeSnapshotAnchorOp(workspace, async () => 'completed'),
    ).resolves.toBe('completed');
  });

  it('counts a partially age-pruned group once when size pruning retries it', async () => {
    await fs.mkdir(snapshotDir, { recursive: true });
    const archivePath = path.join(
      snapshotDir,
      'retry-group.1.1.worktree-snapshot.tar.gz',
    );
    const metaPath = path.join(
      snapshotDir,
      'retry-group.1.1.worktree-snapshot.json',
    );
    await fs.writeFile(archivePath, 'archive bytes');
    await fs.writeFile(metaPath, '{"version":3}');
    const nowMs = Date.now();
    const expiredSeconds = (nowMs - 3 * 60 * 60 * 1000) / 1000;
    await fs.utimes(archivePath, expiredSeconds, expiredSeconds);
    await fs.utimes(metaPath, expiredSeconds, expiredSeconds);
    const freedBytes =
      (await fs.stat(archivePath)).size + (await fs.stat(metaPath)).size;
    const maxTotalBytes = (await fs.stat(metaPath)).size - 1;
    const unlink = fs.unlink;
    let transientFailureInjected = false;
    const unlinkSpy = vi
      .spyOn(fs, 'unlink')
      .mockImplementation(async (file) => {
        if (String(file) === metaPath && !transientFailureInjected) {
          transientFailureInjected = true;
          throw Object.assign(new Error('transient unlink failure'), {
            code: 'EACCES',
          });
        }
        return unlink(file);
      });
    try {
      const result = await pruneWorktreeSnapshots({
        directories: [{ dir: snapshotDir, archiveState: 'active' }],
        maxAgeMs: 2 * 60 * 60 * 1000,
        maxTotalBytes,
        graceWindowMs: 10 * 60 * 1000,
        nowMs,
      });
      expect(transientFailureInjected).toBe(true);
      expect(unlinkSpy).toHaveBeenCalledTimes(3);
      expect(result).toEqual({
        removedGroups: 1,
        removedFiles: 2,
        freedBytes,
      });
    } finally {
      unlinkSpy.mockRestore();
    }
  });

  it('keeps failed age-phase survivors in the subsequent size budget', async () => {
    const originalBase = git(repo, 'rev-parse', 'HEAD');
    const sessionId = 'sess-partial-cap';
    const partial = await writeExpiredNumericAndLegacyPair(sessionId);
    const activeDir = path.join(root, 'active-capacity');
    const active = await writeExpiredNumericAndLegacyPair(
      'sess-active-cap',
      activeDir,
    );
    await Promise.all(
      [
        partial.legacyTar,
        partial.legacyMeta,
        active.legacyTar,
        active.legacyMeta,
      ].map((file) => fs.rm(file, { force: true })),
    );
    const nowMs = Date.now();
    const partialExpiredSeconds = (nowMs - 3 * 60 * 60 * 1000) / 1000;
    await fs.utimes(
      partial.expiredTar,
      partialExpiredSeconds,
      partialExpiredSeconds,
    );
    await fs.utimes(
      partial.expiredMeta,
      partialExpiredSeconds,
      partialExpiredSeconds,
    );
    const activeSeconds = (nowMs - 60 * 60 * 1000) / 1000;
    await fs.utimes(active.expiredTar, activeSeconds, activeSeconds);
    await fs.utimes(active.expiredMeta, activeSeconds, activeSeconds);
    const maxTotalBytes =
      (await fs.stat(partial.expiredMeta)).size +
      (await fs.stat(active.expiredTar)).size +
      (await fs.stat(active.expiredMeta)).size -
      1;
    const expectedFreed =
      (await fs.stat(partial.expiredTar)).size +
      (await fs.stat(active.expiredTar)).size +
      (await fs.stat(active.expiredMeta)).size;
    const partialRef = `refs/qwen-worktree-snapshots/${sessionId}`;
    git(repo, 'update-ref', partialRef, partial.base);
    git(repo, 'reset', '--hard', originalBase);
    git(repo, 'reflog', 'expire', '--expire=now', '--all');
    unlinkControl.eaccesPath = partial.expiredMeta;
    unlinkControl.enoentPath = undefined;
    const unlinkSpy = vi.spyOn(fs, 'unlink');
    try {
      const result = await pruneWorktreeSnapshots({
        directories: [
          { dir: snapshotDir, archiveState: 'active' },
          { dir: activeDir, archiveState: 'active' },
        ],
        referencedArchiveKeys: new Set([path.basename(active.expiredTar)]),
        maxAgeMs: 2 * 60 * 60 * 1000,
        maxTotalBytes,
        graceWindowMs: 10 * 60 * 1000,
        nowMs,
        repoDir: repo,
      });
      expect(unlinkSpy.mock.calls.map((call) => String(call[0]))).toContain(
        partial.expiredMeta,
      );
      expect(result).toEqual({
        removedGroups: 2,
        removedFiles: 3,
        freedBytes: expectedFreed,
      });
      await expect(fs.access(partial.expiredTar)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(fs.access(active.expiredTar)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(fs.access(active.expiredMeta)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect((await fs.stat(partial.expiredMeta)).isFile()).toBe(true);
      expect(git(repo, 'rev-parse', '--verify', partialRef)).toBe(partial.base);
    } finally {
      unlinkControl.eaccesPath = undefined;
    }
  });

  it('preserves and restores a legacy snapshot after pruning its numeric sibling', async () => {
    const sessionId = 'sess-mixed-prune';
    const foreignSnapshotDir = path.join(root, 'foreign-runtime-snapshots');
    const fixture = await writeExpiredNumericAndLegacyPair(
      sessionId,
      snapshotDir,
      foreignSnapshotDir,
    );
    const ref = `refs/qwen-worktree-snapshots/${sessionId}`;
    git(repo, 'update-ref', ref, fixture.base);
    git(repo, 'reflog', 'expire', '--expire=now', '--all');

    const result = await pruneWorktreeSnapshots({
      directories: [{ dir: snapshotDir, archiveState: 'active' }],
      maxAgeMs: 1,
      graceWindowMs: 0,
      nowMs: Date.now(),
      repoDir: repo,
      withSnapshotConsumers: (operation) =>
        operation([foreignSnapshotDir], () => true),
    });

    expect(result).toMatchObject({ removedGroups: 1, removedFiles: 2 });
    await expect(fs.access(fixture.expiredTar)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.access(fixture.expiredMeta)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(git(repo, 'rev-parse', '--verify', ref)).toBe(fixture.base);
    git(repo, 'gc', '--aggressive', '--prune=now');
    expect(git(repo, 'cat-file', '-t', fixture.base)).toBe('commit');
    const selected = await selectWorktreeSnapshot({
      directory: foreignSnapshotDir,
      sessionId,
      slug: 'mixed-prune',
    });
    expect(selected?.snapshotPath).toBe(fixture.legacyTar);
    expect(selected?.metaPath).toBe(fixture.legacyMeta);
    expect(selected?.meta.baseCommit).toBe(fixture.base);
    if (!selected)
      throw new Error('The surviving legacy pair must be selectable');
    const restored = path.join(root, 'restored-pruned-legacy');
    git(
      repo,
      'worktree',
      'add',
      '--detach',
      restored,
      selected.meta.headCommit,
    );
    await restoreWorktreeSnapshot(
      selected.snapshotPath,
      restored,
      selected.meta,
    );
    await expect(
      fs.readFile(path.join(restored, 'tracked-0.txt'), 'utf8'),
    ).resolves.toBe(`capture-for-${sessionId}\n`);
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath: selected.snapshotPath,
        meta: selected.meta,
      }),
    ).toBe(true);
  });

  it.each(['readdir', 'lstat'] as const)(
    'keeps a legacy ref when a post-delete %s check fails',
    async (failureKind) => {
      const sessionId = `sess-prune-${failureKind}`;
      const numericDir = path.join(root, `${failureKind}-active`);
      const legacyDir = path.join(root, `${failureKind}-archive`);
      const fixture = await writeExpiredNumericAndLegacyPair(
        sessionId,
        numericDir,
        legacyDir,
      );
      const ref = `refs/qwen-worktree-snapshots/${sessionId}`;
      git(repo, 'update-ref', ref, fixture.base);
      git(repo, 'reflog', 'expire', '--expire=now', '--all');
      const expectedFreed =
        (await fs.stat(fixture.expiredTar)).size +
        (await fs.stat(fixture.expiredMeta)).size;
      scanControl.unreadableDirectory =
        failureKind === 'readdir'
          ? { dir: legacyDir, calls: 0, failOnCall: 2 }
          : undefined;
      scanControl.unreadableFile =
        failureKind === 'lstat' ? fixture.legacyTar : undefined;
      try {
        await expect(
          pruneWorktreeSnapshots({
            directories: [
              { dir: numericDir, archiveState: 'active' },
              { dir: legacyDir, archiveState: 'archived' },
            ],
            maxAgeMs: 1,
            graceWindowMs: 0,
            nowMs: Date.now(),
            repoDir: repo,
          }),
        ).rejects.toMatchObject({
          code: 'EACCES',
          partialReport: {
            removedGroups: 1,
            removedFiles: 2,
            freedBytes: expectedFreed,
          },
        });
        await expect(fs.access(fixture.expiredTar)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await expect(fs.access(fixture.expiredMeta)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await expect(fs.access(fixture.legacyTar)).resolves.toBeUndefined();
        expect(
          (await readWorktreeSnapshotMeta(fixture.legacyMeta)).sessionId,
        ).toBe(sessionId);
        expect(git(repo, 'rev-parse', '--verify', ref)).toBe(fixture.base);
        git(repo, 'gc', '--aggressive', '--prune=now');
        expect(git(repo, 'cat-file', '-t', fixture.base)).toBe('commit');
      } finally {
        scanControl.unreadableDirectory = undefined;
        scanControl.unreadableFile = undefined;
      }
    },
  );

  it('does not discard a new snapshot anchor at the prune/delete boundary', async () => {
    const originalBase = git(repo, 'rev-parse', 'HEAD');
    const sessionId = 'anchor-race';
    const fixture = await writeExpiredNumericAndLegacyPair(sessionId);
    await Promise.all(
      [fixture.legacyTar, fixture.legacyMeta].map((file) =>
        fs.rm(file, { force: true }),
      ),
    );
    const ref = `refs/qwen-worktree-snapshots/${sessionId}`;
    git(repo, 'update-ref', ref, fixture.base);
    git(repo, 'reset', '--hard', originalBase);
    git(repo, 'reflog', 'expire', '--expire=now', '--all');
    const { withWorktreeSnapshotAnchorOp } = await import(
      './worktree-snapshot-anchor-lock.js'
    );
    anchorRaceControl.ref = ref;
    async function captureForTest(): Promise<void> {
      anchorRaceControl.captureRequested = true;
      try {
        await withWorktreeSnapshotAnchorOp(repo, async () => {
          const capturedWorktree = path.join(root, 'race-capture');
          git(
            repo,
            'worktree',
            'add',
            '--detach',
            capturedWorktree,
            fixture.base,
          );
          try {
            await fs.writeFile(
              path.join(capturedWorktree, 'tracked-0.txt'),
              'concurrent-capture\n',
            );
            await fs.rm(path.join(capturedWorktree, 'tracked-1.txt'));
            await captureWorktreeSnapshot({
              worktreePath: capturedWorktree,
              snapshotDir,
              meta: await buildWorktreeSnapshotMeta(capturedWorktree, {
                sessionId,
                slug: 'mixed-prune',
                baseCommit: fixture.base,
              }),
            });
            await anchorDetachedSnapshotCommit(repo, sessionId, fixture.base);
          } finally {
            git(repo, 'worktree', 'remove', '--force', capturedWorktree);
          }
        });
      } finally {
        anchorRaceControl.captureRequested = false;
      }
    }
    anchorRaceControl.capture = captureForTest;
    try {
      anchorRaceControl.enabled = true;
      const result = await pruneWorktreeSnapshots({
        directories: [{ dir: snapshotDir, archiveState: 'active' }],
        maxAgeMs: 1,
        graceWindowMs: 0,
        nowMs: Date.now(),
        repoDir: repo,
      });
      expect(result).toMatchObject({ removedGroups: 1, removedFiles: 2 });
      await anchorRaceControl.capturePromise;
      expect(anchorRaceControl.refMutations).toEqual([
        'delete-anchor',
        'set-anchor',
      ]);
      expect(git(repo, 'rev-parse', '--verify', ref)).toBe(fixture.base);
      expect(anchorRaceControl.pruneOperationStarted).toBe(true);
    } finally {
      await anchorRaceControl.capturePromise?.catch(() => {});
      anchorRaceControl.enabled = false;
      anchorRaceControl.captureRequested = false;
    }
    git(repo, 'reflog', 'expire', '--expire=now', '--all');
    git(repo, 'gc', '--aggressive', '--prune=now');
    const selected = await selectWorktreeSnapshot({
      directory: snapshotDir,
      sessionId,
      slug: 'mixed-prune',
    });
    expect(selected?.meta.baseCommit).toBe(fixture.base);
    if (!selected)
      throw new Error('The concurrent snapshot must be selectable');
    const restored = path.join(root, 'restored-after-anchor-race');
    git(
      repo,
      'worktree',
      'add',
      '--detach',
      restored,
      selected.meta.headCommit,
    );
    await restoreWorktreeSnapshot(
      selected.snapshotPath,
      restored,
      selected.meta,
    );
    await expect(
      fs.readFile(path.join(restored, 'tracked-0.txt'), 'utf8'),
    ).resolves.toBe('concurrent-capture\n');
    await expect(
      fs.stat(path.join(restored, 'tracked-1.txt')),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath: selected.snapshotPath,
        meta: selected.meta,
      }),
    ).toBe(true);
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
          version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
        },
      }),
    ).toBe(true);
  });

  it('anchors unreachable detached commits against git gc and skips already reachable commits', async () => {
    const mainHead = git(repo, 'rev-parse', 'HEAD');
    expect(
      await anchorDetachedSnapshotCommit(repo, 'sess-main', mainHead),
    ).toBe(false);

    const wtPath = path.join(root, 'detached-wt');
    git(repo, 'worktree', 'add', '--detach', wtPath, mainHead);
    await fs.writeFile(path.join(wtPath, 'detached-only.txt'), 'precious\n');
    git(wtPath, 'add', 'detached-only.txt');
    git(wtPath, 'commit', '-qm', 'detached commit', '--no-verify');
    const detachedCommit = git(wtPath, 'rev-parse', 'HEAD');

    expect(
      await anchorDetachedSnapshotCommit(repo, 'sess-detached', detachedCommit),
    ).toBe(true);
    git(repo, 'worktree', 'remove', '--force', wtPath);
    git(repo, 'reflog', 'expire', '--expire=now', '--all');
    git(repo, 'gc', '--prune=now');

    // Anchored commit must still exist and be checkable out after aggressive gc.
    expect(git(repo, 'cat-file', '-t', detachedCommit)).toBe('commit');
    const restored = path.join(root, 'restored-detached');
    git(repo, 'worktree', 'add', '--detach', restored, detachedCommit);
    expect(
      await fs.readFile(path.join(restored, 'detached-only.txt'), 'utf8'),
    ).toBe('precious\n');

    await unanchorDetachedSnapshotCommit(repo, 'sess-detached');
    expect(() =>
      git(
        repo,
        'rev-parse',
        '--verify',
        'refs/qwen-worktree-snapshots/sess-detached',
      ),
    ).toThrow();
  });

  it('rejects crafted v3 delta archives containing traversal members or unsafe deleted paths during verification', async () => {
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
});
