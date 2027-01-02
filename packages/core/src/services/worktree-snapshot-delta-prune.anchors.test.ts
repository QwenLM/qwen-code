/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  anchorDetachedSnapshotCommit,
  buildWorktreeSnapshotMeta,
  captureWorktreeSnapshot,
  pruneWorktreeSnapshots,
  readWorktreeSnapshotMeta,
  restoreWorktreeSnapshot,
  selectWorktreeSnapshot,
  unanchorDetachedSnapshotCommit,
  verifyRestoredWorktreeSnapshot,
} from './worktree-snapshot-service.js';
import {} from './worktree-snapshot-prune.js';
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
          ? { dir: legacyDir, calls: 0, failOnCall: 3 }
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
        if (failureKind === 'readdir') {
          expect(scanControl.unreadableDirectory?.calls).toBe(3);
        }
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

  it('silently preserves an anchor until shared directories are known, then retries it', async () => {
    const sessionId = 'anchor-until-consumers-known';
    const fixture = await writeExpiredNumericAndLegacyPair(sessionId);
    const ref = `refs/qwen-worktree-snapshots/${sessionId}`;
    git(repo, 'update-ref', ref, fixture.base);

    await expect(
      pruneWorktreeSnapshots({
        directories: [{ dir: snapshotDir, archiveState: 'active' }],
        maxAgeMs: 1,
        graceWindowMs: 0,
        nowMs: Date.now(),
        repoDir: repo,
        withSnapshotConsumers: (operation) => operation(undefined, () => false),
      }),
    ).resolves.toMatchObject({ removedGroups: 1, removedFiles: 2 });
    expect(git(repo, 'for-each-ref', '--format=%(objectname)', ref)).toBe(
      fixture.base,
    );

    await Promise.all(
      [fixture.legacyTar, fixture.legacyMeta].map((file) =>
        fs.rm(file, { force: true }),
      ),
    );
    await pruneWorktreeSnapshots({
      directories: [{ dir: snapshotDir, archiveState: 'active' }],
      maxAgeMs: 1,
      graceWindowMs: 0,
      nowMs: Date.now(),
      repoDir: repo,
      withSnapshotConsumers: (operation) => operation([], () => true),
    });
    expect(git(repo, 'for-each-ref', '--format=%(objectname)', ref)).toBe('');
  });

  it('isolates anchor failures while releasing other sessions and allows retry', async () => {
    const fixtures: Array<{
      base: string;
      id: string;
      ref: string;
      expiredTar: string;
      expiredMeta: string;
      legacyTar: string;
      legacyMeta: string;
    }> = [];
    for (const id of ['release-a', 'release-b', 'release-c']) {
      fixtures.push({
        ...(await writeExpiredNumericAndLegacyPair(id)),
        id,
        ref: `refs/qwen-worktree-snapshots/${id}`,
      });
    }
    let expectedFreed = 0;
    for (const fixture of fixtures) {
      expectedFreed +=
        (await fs.stat(fixture.expiredTar)).size +
        (await fs.stat(fixture.expiredMeta)).size;
    }
    await Promise.all(
      fixtures.flatMap(({ legacyTar, legacyMeta, ref }) => [
        fs.rm(legacyTar, { force: true }),
        fs.rm(legacyMeta, { force: true }),
        git(repo, 'update-ref', ref, fixtures.find((f) => f.ref === ref)!.base),
      ]),
    );
    const { runGit: realRunGit } = await vi.importActual<
      typeof import('../utils/git-branches.js')
    >('../utils/git-branches.js');
    const brokenRefs = new Set(fixtures.slice(0, 2).map(({ ref }) => ref));
    vi.spyOn(
      await import('../utils/git-branches.js'),
      'runGit',
    ).mockImplementation(async (cwd, args) => {
      const failedRef = args.find((arg) => brokenRefs.has(arg));
      if (
        failedRef &&
        args.includes('--format=%(objectname)') &&
        args.includes(failedRef)
      ) {
        throw new Error(`Cannot inspect ${failedRef}`);
      }
      return realRunGit?.(cwd, args);
    });

    await expect(
      pruneWorktreeSnapshots({
        directories: [{ dir: snapshotDir, archiveState: 'active' }],
        maxAgeMs: 1,
        graceWindowMs: 0,
        nowMs: Date.now(),
        repoDir: repo,
      }),
    ).rejects.toMatchObject({
      partialReport: {
        removedGroups: 3,
        removedFiles: 6,
        freedBytes: expectedFreed,
      },
      cause: expect.any(AggregateError),
    });
    expect(() => git(repo, 'rev-parse', '--verify', fixtures[2].ref)).toThrow();
    for (const fixture of fixtures.slice(0, 2)) {
      expect(
        git(repo, 'for-each-ref', '--format=%(objectname)', fixture.ref),
      ).toBe(fixture.base);
    }

    vi.restoreAllMocks();
    await pruneWorktreeSnapshots({
      directories: [{ dir: snapshotDir, archiveState: 'active' }],
      maxAgeMs: 1,
      graceWindowMs: 0,
      nowMs: Date.now(),
      repoDir: repo,
      withSnapshotConsumers: (operation) => operation([], () => true),
    });
    for (const fixture of fixtures.slice(0, 2)) {
      expect(
        git(repo, 'for-each-ref', '--format=%(objectname)', fixture.ref),
      ).toBe('');
    }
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
});
