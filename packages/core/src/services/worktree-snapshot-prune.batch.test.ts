/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupRemovedSessionFiles } from './session-delete-cleanup.js';
import {
  buildWorktreeSnapshotDirIndex,
  removeWorktreeSidecarsAndSnapshots,
  removeWorktreeSnapshotsForSession,
} from './worktree-snapshot-prune.js';

const fs = fsSync.promises;

async function writeSnapshotPair(
  dir: string,
  sessionId: string,
  stem: string,
): Promise<{ tarPath: string; metaPath: string }> {
  const tarPath = path.join(
    dir,
    `${sessionId}.${stem}.worktree-snapshot.tar.gz`,
  );
  const metaPath = path.join(
    dir,
    `${sessionId}.${stem}.worktree-snapshot.json`,
  );
  await fs.writeFile(tarPath, 'tar-bytes');
  await fs.writeFile(metaPath, JSON.stringify({ sessionId }));
  return { tarPath, metaPath };
}

describe('worktree-snapshot-prune batch indexing and async cleanup', () => {
  let tmpDir: string;
  let activeDir: string;
  let archivedDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-worktree-snapshot-batch-'),
    );
    activeDir = path.join(tmpDir, 'chats');
    archivedDir = path.join(activeDir, 'archive');
    await fs.mkdir(archivedDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('indexes each unique directory once and removes only target snapshots without re-enumerating', async () => {
    const snapA = await writeSnapshotPair(activeDir, 'sess-a', '100.1');
    const snapDotted = await writeSnapshotPair(
      activeDir,
      'sess-a.child',
      '101.1',
    );
    const snapB = await writeSnapshotPair(archivedDir, 'sess-b', '102.1');
    const unrelatedFile = path.join(activeDir, 'sess-a.jsonl');
    await fs.writeFile(unrelatedFile, '{}\n');

    const readdirSpy = vi.spyOn(fs, 'readdir');
    const readdirSyncSpy = vi.spyOn(fsSync, 'readdirSync');
    const missingDir = path.join(tmpDir, 'does-not-exist');

    const index = await buildWorktreeSnapshotDirIndex([
      activeDir,
      `${activeDir}${path.sep}`,
      archivedDir,
      missingDir,
    ]);

    expect(readdirSpy).toHaveBeenCalledTimes(3);
    expect(readdirSyncSpy).not.toHaveBeenCalled();

    readdirSpy.mockClear();
    const unlinkSpy = vi.spyOn(fs, 'unlink');

    expect(
      await removeWorktreeSnapshotsForSession(activeDir, 'sess-a', index),
    ).toBe(2);
    expect(
      await removeWorktreeSnapshotsForSession(activeDir, 'sess-missing', index),
    ).toBe(0);
    expect(
      await removeWorktreeSnapshotsForSession(missingDir, 'sess-a', index),
    ).toBe(0);

    expect(readdirSpy).not.toHaveBeenCalled();
    expect(readdirSyncSpy).not.toHaveBeenCalled();
    expect(unlinkSpy).toHaveBeenCalledTimes(2);

    await expect(fs.access(snapA.tarPath)).rejects.toThrow();
    await expect(fs.access(snapA.metaPath)).rejects.toThrow();
    await expect(fs.access(snapDotted.tarPath)).resolves.toBeUndefined();
    await expect(fs.access(snapDotted.metaPath)).resolves.toBeUndefined();
    await expect(fs.access(snapB.tarPath)).resolves.toBeUndefined();
    await expect(fs.access(unrelatedFile)).resolves.toBeUndefined();
  });

  it('reuses the snapshot index for sessions without worktree sidecars while still cleaning orphan snapshots', async () => {
    const orphanA = await writeSnapshotPair(activeDir, 'orphan-a', '200.1');
    const keepOther = await writeSnapshotPair(activeDir, 'keep-b', '201.1');

    const index = await buildWorktreeSnapshotDirIndex([activeDir, archivedDir]);
    const readdirSpy = vi.spyOn(fs, 'readdir');
    const readdirSyncSpy = vi.spyOn(fsSync, 'readdirSync');
    const warnings: string[] = [];

    for (const id of ['orphan-a', 'no-snap-1', 'no-snap-2']) {
      await removeWorktreeSidecarsAndSnapshots(
        [
          path.join(activeDir, `${id}.worktree.json`),
          path.join(archivedDir, `${id}.worktree.json`),
        ],
        id,
        (msg) => warnings.push(msg),
        index,
      );
    }

    expect(readdirSpy).not.toHaveBeenCalled();
    expect(readdirSyncSpy).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
    await expect(fs.access(orphanA.tarPath)).rejects.toThrow();
    await expect(fs.access(orphanA.metaPath)).rejects.toThrow();
    await expect(fs.access(keepOther.tarPath)).resolves.toBeUndefined();
  });

  it('performs a fresh async scan when a worktree sidecar is present so late snapshots are not missed', async () => {
    const sidecarPath = path.join(activeDir, 'wt-late.worktree.json');
    await fs.writeFile(sidecarPath, JSON.stringify({ slug: 'wt-late' }));

    const index = await buildWorktreeSnapshotDirIndex([activeDir, archivedDir]);
    const lateSnap = await writeSnapshotPair(activeDir, 'wt-late', '300.1');

    const readdirSpy = vi.spyOn(fs, 'readdir');
    const readdirSyncSpy = vi.spyOn(fsSync, 'readdirSync');
    const warnings: string[] = [];

    await removeWorktreeSidecarsAndSnapshots(
      [sidecarPath, path.join(archivedDir, 'wt-late.worktree.json')],
      'wt-late',
      (msg) => warnings.push(msg),
      index,
    );

    expect(readdirSyncSpy).not.toHaveBeenCalled();
    // Fresh scan only for activeDir (where the sidecar existed); archivedDir used the index.
    expect(readdirSpy).toHaveBeenCalledTimes(1);
    expect(readdirSpy).toHaveBeenCalledWith(activeDir);
    expect(warnings).toEqual([]);
    await expect(fs.lstat(sidecarPath)).rejects.toThrow();
    await expect(fs.access(lateSnap.tarPath)).rejects.toThrow();
    await expect(fs.access(lateSnap.metaPath)).rejects.toThrow();
  });

  it('unlinks dangling sidecar symlinks asynchronously and warns without aborting on unlink failure', async () => {
    const danglingActive = path.join(activeDir, 'dangling-1.worktree.json');
    const archivedSidecar = path.join(archivedDir, 'dangling-1.worktree.json');
    await fs.symlink(path.join(tmpDir, 'missing-target'), danglingActive);
    await fs.writeFile(archivedSidecar, '{}');

    const index = await buildWorktreeSnapshotDirIndex([activeDir, archivedDir]);
    const realUnlink = fs.unlink;
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (String(target) === danglingActive) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return realUnlink(target);
    });

    const warnings: string[] = [];
    await removeWorktreeSidecarsAndSnapshots(
      [danglingActive, archivedSidecar],
      'dangling-1',
      (msg) => warnings.push(msg),
      index,
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('worktree sidecar not removed');
    expect(warnings[0]).toContain('permission denied');
    await expect(fs.lstat(archivedSidecar)).rejects.toThrow();
  });

  it('prunes snapshots after unlocking even if artifact release fails', async () => {
    const sessionId = 'deferred';
    const snap = await writeSnapshotPair(activeDir, sessionId, '303.1');
    await fs.writeFile(
      path.join(activeDir, `${sessionId}.worktree.json`),
      '{}',
    );
    const failure = new Error('artifact release failed');
    await expect(
      cleanupRemovedSessionFiles(
        {
          sessionId,
          chatsDirs: { active: activeDir, archived: archivedDir },
          projectDir: tmpDir,
          runtimeBaseDir: tmpDir,
          warn: vi.fn(),
        },
        {
          commitTranscripts: async () => true,
          releaseArtifacts: async () => {
            for (const dir of [activeDir, archivedDir]) {
              const lock = path.join(dir, `${sessionId}.pr.json.lock`);
              expect(fsSync.existsSync(lock)).toBe(false);
            }
            expect(fsSync.existsSync(snap.tarPath)).toBe(true);
            throw failure;
          },
        },
      ),
    ).rejects.toBe(failure);
    expect(fsSync.existsSync(snap.tarPath)).toBe(false);
    expect(fsSync.existsSync(snap.metaPath)).toBe(false);
  });

  it('keeps the fresh scan when a second sidecar in the same directory is absent', async () => {
    const file = path.join(activeDir, 'late.worktree.json');
    await fs.writeFile(file, '{}');
    const index = await buildWorktreeSnapshotDirIndex([activeDir]);
    const snap = await writeSnapshotPair(activeDir, 'late', '304.1');

    await removeWorktreeSidecarsAndSnapshots(
      [file, path.join(activeDir, 'missing.worktree.json')],
      'late',
      vi.fn(),
      index,
    );

    expect(fsSync.existsSync(snap.tarPath)).toBe(false);
    expect(fsSync.existsSync(snap.metaPath)).toBe(false);
  });

  it('finishes pruning the first directory before moving to the next sidecar', async () => {
    const first = path.join(activeDir, 'move.worktree.json');
    const second = path.join(archivedDir, 'move.worktree.json');
    await fs.writeFile(first, '{}');
    await fs.writeFile(second, '{}');
    const snap = await writeSnapshotPair(activeDir, 'move', '305.1');
    const lost = new Error('writer ownership lost');
    const lstat = fs.lstat;
    let owned = true;
    vi.spyOn(fs, 'lstat').mockImplementation((target, options) => {
      if (target === second) owned = false;
      return lstat(target, options);
    });

    await expect(
      removeWorktreeSidecarsAndSnapshots(
        [first, second],
        'move',
        vi.fn(),
        undefined,
        {
          assertCleanupOwned: () => {
            if (!owned) throw lost;
          },
        },
      ),
    ).rejects.toBe(lost);
    expect(fsSync.existsSync(second)).toBe(true);
    expect(fsSync.existsSync(snap.tarPath)).toBe(false);
    expect(fsSync.existsSync(snap.metaPath)).toBe(false);
  });

  it('re-checks cleanup ownership after awaiting lstat before deleting sidecars or snapshots', async () => {
    const sidecarPath = path.join(activeDir, 'lost-lstat.worktree.json');
    await fs.writeFile(sidecarPath, '{}');
    const snap = await writeSnapshotPair(activeDir, 'lost-lstat', '400.1');

    const ownershipLost = new Error('writer ownership lost');
    let owned = true;
    const realLstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => {
      const result = await realLstat(target, options);
      if (String(target) === sidecarPath) {
        owned = false;
      }
      return result;
    });

    await expect(
      removeWorktreeSidecarsAndSnapshots(
        [sidecarPath],
        'lost-lstat',
        () => undefined,
        undefined,
        {
          assertCleanupOwned: () => {
            if (!owned) throw ownershipLost;
          },
        },
      ),
    ).rejects.toBe(ownershipLost);

    await expect(fs.lstat(sidecarPath)).resolves.toBeDefined();
    await expect(fs.access(snap.tarPath)).resolves.toBeUndefined();
    await expect(fs.access(snap.metaPath)).resolves.toBeUndefined();
  });

  it('re-checks cleanup ownership after awaiting a fresh snapshot readdir before unlinking', async () => {
    const snap = await writeSnapshotPair(activeDir, 'lost-readdir', '401.1');
    const ownershipLost = new Error('writer ownership lost');
    let owned = true;
    const realReaddir = fs.readdir;
    vi.spyOn(fs, 'readdir').mockImplementation(async (dir, ...rest) => {
      const entries = await realReaddir(dir, ...rest);
      if (String(dir) === activeDir) {
        owned = false;
      }
      return entries;
    });

    await expect(
      removeWorktreeSnapshotsForSession(activeDir, 'lost-readdir', undefined, {
        assertCleanupOwned: () => {
          if (!owned) throw ownershipLost;
        },
      }),
    ).rejects.toBe(ownershipLost);

    await expect(fs.access(snap.tarPath)).resolves.toBeUndefined();
    await expect(fs.access(snap.metaPath)).resolves.toBeUndefined();
  });
});
