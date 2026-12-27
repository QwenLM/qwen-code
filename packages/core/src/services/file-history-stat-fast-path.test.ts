/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

const mockStorageDir = vi.hoisted(() => vi.fn());
vi.mock('../config/storage.js', () => ({
  Storage: { getGlobalQwenDir: mockStorageDir },
}));

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { FileHistoryService, serializeSnapshot } from './fileHistoryService.js';
import {
  FILE_HISTORY_SNAPSHOT_CONCURRENCY,
  FILE_HISTORY_STAT_SAFETY_WINDOW_MS,
} from './file-history-stat-cache.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

describe('FileHistoryService stat fast path and bounded concurrency', () => {
  let projectDir: string;
  let storageDir: string;
  let service: FileHistoryService;

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(join(tmpdir(), 'fh-stat-project-'));
    storageDir = await fs.mkdtemp(join(tmpdir(), 'fh-stat-storage-'));
    mockStorageDir.mockReturnValue(storageDir);
    service = new FileHistoryService('test-session', true, projectDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(projectDir, { recursive: true, force: true });
    await fs.rm(storageDir, { recursive: true, force: true });
  });

  const at = (name: string) => join(projectDir, name);
  const backupPath = (backupFileName: string) =>
    join(storageDir, 'file-history', 'test-session', backupFileName);

  const primeSafeCachedFile = async (name: string, content: string) => {
    const file = at(name);
    await fs.writeFile(file, content);
    // Pin mtime far in the past so any subsequent real write changes mtime
    // unconditionally, even within the same kernel coarse timer tick.
    const oldDate = new Date(Date.now() - 60_000);
    await fs.utimes(file, oldDate, oldDate);

    const baseNow = Date.now();
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValue(baseNow + FILE_HISTORY_STAT_SAFETY_WINDOW_MS + 5_000);

    await service.makeSnapshot('p1');
    await service.trackEdit(file);
    await service.makeSnapshot('p2');

    return { file, baseNow, nowSpy };
  };

  it('skips reading original and backup files on verified stat fast-path hits without altering serialization', async () => {
    const { file } = await primeSafeCachedFile('stable.txt', 'hello world');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    readFileSpy.mockClear();

    await service.makeSnapshot('p3');

    expect(readFileSpy).not.toHaveBeenCalled();
    const p2Backup =
      service.getSnapshots()[1]!.trackedFileBackups['stable.txt']!;
    const p3Backup =
      service.getSnapshots()[2]!.trackedFileBackups['stable.txt']!;
    expect(p3Backup).toEqual(p2Backup);

    const serialized = serializeSnapshot(service.getSnapshots()[2]!);
    expect(
      Object.keys(serialized.trackedFileBackups['stable.txt']!).sort(),
    ).toEqual(['backupFileName', 'backupTime', 'failed', 'version']);
    expect(await fs.readFile(file, 'utf8')).toBe('hello world');
  });

  it('primes the stat cache when makeSnapshot creates a backup for a file outside the safety window', async () => {
    const file = at('changed.txt');
    await fs.writeFile(file, 'v1');
    await service.makeSnapshot('p1');
    await service.trackEdit(file);

    await fs.writeFile(file, 'v2-longer');
    const baseNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(
      baseNow + FILE_HISTORY_STAT_SAFETY_WINDOW_MS + 5_000,
    );

    // Creates v2 backup for a file whose mtime/ctime already predate the window.
    await service.makeSnapshot('p2');

    const readFileSpy = vi.spyOn(fs, 'readFile');
    readFileSpy.mockClear();

    await service.makeSnapshot('p3');
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(
      service.getSnapshots()[2]!.trackedFileBackups['changed.txt']!.version,
    ).toBe(2);
  });

  it('refuses fast-path caching within the timestamp safety window so same-size rewrites are never missed', async () => {
    const file = at('racy.txt');
    await fs.writeFile(file, 'aaa');
    const realStats = await fs.stat(file);

    // Pin Date.now() within the 2s safety window of the file's timestamps.
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Math.max(realStats.mtimeMs, realStats.ctimeMs) + 500);

    await service.makeSnapshot('p1');
    await service.trackEdit(file);
    // Verifies bytes equal, but must NOT cache because the file is racy-clean.
    await service.makeSnapshot('p2');

    // Simulate a same-size rewrite whose stat happens to keep identical
    // timestamps (e.g. coarse 1s filesystem granularity in the same tick).
    await fs.writeFile(file, 'bbb');
    const origStat = fs.stat;
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (p, opts) => {
      if (String(p) === file) return realStats;
      return origStat(p, opts);
    });

    // Even after advancing the clock past the safety window, p3 must NOT hit a
    // stale cache from p2 and must read the file to detect the 'bbb' rewrite.
    nowSpy.mockReturnValue(
      Math.max(realStats.mtimeMs, realStats.ctimeMs) +
        FILE_HISTORY_STAT_SAFETY_WINDOW_MS +
        5_000,
    );
    const readFileSpy = vi.spyOn(fs, 'readFile');
    readFileSpy.mockClear();

    await service.makeSnapshot('p3');
    statSpy.mockRestore();

    expect(readFileSpy).toHaveBeenCalled();
    const p2Backup = service.getSnapshots()[1]!.trackedFileBackups['racy.txt']!;
    const p3Backup = service.getSnapshots()[2]!.trackedFileBackups['racy.txt']!;
    expect(p3Backup.version).toBe(p2Backup.version + 1);
    expect(
      await fs.readFile(backupPath(p3Backup.backupFileName!), 'utf8'),
    ).toBe('bbb');
  });

  it('detects same-size content rewrites when mtime changes after a fast-path hit', async () => {
    const { file } = await primeSafeCachedFile('same-size.txt', 'alpha');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    readFileSpy.mockClear();
    await service.makeSnapshot('p3');
    expect(readFileSpy).not.toHaveBeenCalled();

    // Same byte length (5 bytes), updated mtime/ctime.
    await fs.writeFile(file, 'omega');
    await service.makeSnapshot('p4');

    const p3Backup =
      service.getSnapshots()[2]!.trackedFileBackups['same-size.txt']!;
    const p4Backup =
      service.getSnapshots()[3]!.trackedFileBackups['same-size.txt']!;
    expect(p4Backup.version).toBe(p3Backup.version + 1);
    expect(
      await fs.readFile(backupPath(p4Backup.backupFileName!), 'utf8'),
    ).toBe('omega');
  });

  it('detects same-size rewrites even when mtime is reset back via utimes (ctime guard)', async () => {
    const { file } = await primeSafeCachedFile('utimes.txt', '11111');
    const beforeStats = await fs.stat(file);
    const readFileSpy = vi.spyOn(fs, 'readFile');
    readFileSpy.mockClear();
    await service.makeSnapshot('p3');
    expect(readFileSpy).not.toHaveBeenCalled();

    // Rewrite same size and restore the old mtime; ctime still advances.
    await fs.writeFile(file, '22222');
    await fs.utimes(file, beforeStats.atime, beforeStats.mtime);

    await service.makeSnapshot('p4');
    const p3Backup =
      service.getSnapshots()[2]!.trackedFileBackups['utimes.txt']!;
    const p4Backup =
      service.getSnapshots()[3]!.trackedFileBackups['utimes.txt']!;
    expect(p4Backup.version).toBe(p3Backup.version + 1);
    expect(
      await fs.readFile(backupPath(p4Backup.backupFileName!), 'utf8'),
    ).toBe('22222');
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'detects mode changes after a fast-path hit',
    async () => {
      const file = at('mode.txt');
      await fs.writeFile(file, 'script');
      await fs.chmod(file, 0o644);
      const oldDate = new Date(Date.now() - 60_000);
      await fs.utimes(file, oldDate, oldDate);

      const baseNow = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(
        baseNow + FILE_HISTORY_STAT_SAFETY_WINDOW_MS + 5_000,
      );

      await service.makeSnapshot('p1');
      await service.trackEdit(file);
      await service.makeSnapshot('p2');

      const readFileSpy = vi.spyOn(fs, 'readFile');
      readFileSpy.mockClear();
      await service.makeSnapshot('p3');
      expect(readFileSpy).not.toHaveBeenCalled();

      await fs.chmod(file, 0o755);
      await service.makeSnapshot('p4');
      const p3Backup =
        service.getSnapshots()[2]!.trackedFileBackups['mode.txt']!;
      const p4Backup =
        service.getSnapshots()[3]!.trackedFileBackups['mode.txt']!;
      expect(p4Backup.version).toBe(p3Backup.version + 1);
    },
  );

  it('detects atomic file replacement (inode change) and external backup tampering', async () => {
    const { file } = await primeSafeCachedFile('replace.txt', 'hello');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    readFileSpy.mockClear();
    await service.makeSnapshot('p3');
    expect(readFileSpy).not.toHaveBeenCalled();

    // Atomic rename with same size and preserved old mtime still changes inode & ctime.
    const origStats = await fs.stat(file);
    const replacement = at('replace.tmp');
    await fs.writeFile(replacement, 'world');
    await fs.utimes(replacement, origStats.atime, origStats.mtime);
    await fs.rename(replacement, file);

    await service.makeSnapshot('p4');
    const p3Backup =
      service.getSnapshots()[2]!.trackedFileBackups['replace.txt']!;
    const p4Backup =
      service.getSnapshots()[3]!.trackedFileBackups['replace.txt']!;
    expect(p4Backup.version).toBe(p3Backup.version + 1);
    expect(
      await fs.readFile(backupPath(p4Backup.backupFileName!), 'utf8'),
    ).toBe('world');

    // Re-warm fast path on p4, then tamper with the backup file on disk.
    const fileStatsAfter = await fs.stat(file);
    const oldDate = new Date(Date.now() - 60_000);
    await fs.utimes(file, oldDate, oldDate);
    await fs.utimes(backupPath(p4Backup.backupFileName!), oldDate, oldDate);
    vi.spyOn(Date, 'now').mockReturnValue(
      Math.max(fileStatsAfter.ctimeMs, Date.now()) +
        FILE_HISTORY_STAT_SAFETY_WINDOW_MS +
        5_000,
    );
    await service.makeSnapshot('p5');
    readFileSpy.mockClear();
    await service.makeSnapshot('p6');
    expect(readFileSpy).not.toHaveBeenCalled();

    const p6Backup =
      service.getSnapshots()[5]!.trackedFileBackups['replace.txt']!;
    await fs.writeFile(backupPath(p6Backup.backupFileName!), 'WRONG');
    await service.makeSnapshot('p7');
    const p7Backup =
      service.getSnapshots()[6]!.trackedFileBackups['replace.txt']!;
    expect(p7Backup.version).toBe(p6Backup.version + 1);
    expect(
      await fs.readFile(backupPath(p7Backup.backupFileName!), 'utf8'),
    ).toBe('world');
  });

  it('invalidates the stat cache on restoreFromSnapshots', async () => {
    await primeSafeCachedFile('restored.txt', 'steady');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    readFileSpy.mockClear();
    await service.makeSnapshot('p3');
    expect(readFileSpy).not.toHaveBeenCalled();

    service.restoreFromSnapshots(service.getSnapshots());
    readFileSpy.mockClear();
    await service.makeSnapshot('p4');
    expect(readFileSpy).toHaveBeenCalled();
  });

  it('detects missing backup files after a fast-path hit and recreates the backup', async () => {
    await primeSafeCachedFile('missing-backup.txt', 'content');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    readFileSpy.mockClear();
    await service.makeSnapshot('p3');
    expect(readFileSpy).not.toHaveBeenCalled();

    const p3Backup =
      service.getSnapshots()[2]!.trackedFileBackups['missing-backup.txt']!;
    await fs.unlink(backupPath(p3Backup.backupFileName!));

    await service.makeSnapshot('p4');
    const p4Backup =
      service.getSnapshots()[3]!.trackedFileBackups['missing-backup.txt']!;
    expect(p4Backup.version).toBe(p3Backup.version + 1);
    expect(
      await fs.readFile(backupPath(p4Backup.backupFileName!), 'utf8'),
    ).toBe('content');
  });

  it('invalidates the stat cache on trackEdit, rewind, and clock regression', async () => {
    const { file, baseNow, nowSpy } = await primeSafeCachedFile(
      'invalidation.txt',
      'hello',
    );
    const readFileSpy = vi.spyOn(fs, 'readFile');
    readFileSpy.mockClear();
    await service.makeSnapshot('p3');
    expect(readFileSpy).not.toHaveBeenCalled();

    // Clock moves backwards relative to verifiedAtMs → must fall back to readFile.
    nowSpy.mockReturnValue(
      baseNow + FILE_HISTORY_STAT_SAFETY_WINDOW_MS + 1_000,
    );
    readFileSpy.mockClear();
    await service.makeSnapshot('p4');
    expect(readFileSpy).toHaveBeenCalled();

    // Re-warm cache and confirm fast path hits again.
    readFileSpy.mockClear();
    await service.makeSnapshot('p5');
    expect(readFileSpy).not.toHaveBeenCalled();

    // trackEdit on an already-tracked file must invalidate its stat cache.
    await service.trackEdit(file);
    readFileSpy.mockClear();
    await service.makeSnapshot('p6');
    expect(readFileSpy).toHaveBeenCalled();

    // Re-warm cache, then a no-op rewind (working file already matches target
    // backup so restoreBackup is skipped and timestamps stay untouched) must
    // still clear verifiedStatCache so the next snapshot verifies bytes.
    readFileSpy.mockClear();
    await service.makeSnapshot('p7');
    expect(readFileSpy).not.toHaveBeenCalled();

    const noopRewindResult = await service.rewind('p3', false);
    expect(noopRewindResult.filesFailed).toEqual([]);
    expect(noopRewindResult.filesChanged).toEqual([]);

    readFileSpy.mockClear();
    await service.makeSnapshot('p8');
    expect(readFileSpy).toHaveBeenCalled();

    // Also verify rewind after an actual modification restores bytes and clears cache.
    await fs.writeFile(file, 'world');
    const rewindResult = await service.rewind('p3', false);
    expect(rewindResult.filesFailed).toEqual([]);
    expect(rewindResult.filesChanged).toEqual([file]);
    expect(await fs.readFile(file, 'utf8')).toBe('hello');

    readFileSpy.mockClear();
    await service.makeSnapshot('p9');
    expect(readFileSpy).toHaveBeenCalled();
  });

  it('rejects stale in-flight stat verifications when invalidatePath or clear races makeSnapshot', async () => {
    const { file } = await primeSafeCachedFile('race.txt', 'steady');
    // Force an uncached verification on the next snapshot so checkOriginFileChanged
    // calls fs.readFile and then attempts verifiedStatCache.record(token).
    await service.trackEdit(file);

    const origReadFile = fs.readFile;
    let firstReadStarted!: () => void;
    const firstReadEntered = new Promise<void>((r) => {
      firstReadStarted = r;
    });
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((r) => {
      releaseFirstRead = r;
    });
    let intercepted = false;

    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (
      p: Parameters<typeof fs.readFile>[0],
      ...rest: unknown[]
    ) => {
      if (!intercepted && String(p) === file) {
        intercepted = true;
        firstReadStarted();
        await firstReadGate;
      }
      return (origReadFile as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFile);

    // 1. Race invalidatePath (via trackEdit) against in-flight makeSnapshot verification.
    const snapInvalidate = service.makeSnapshot('p-race-inv');
    await firstReadEntered;
    await service.trackEdit(file);
    releaseFirstRead();
    await snapInvalidate;

    readSpy.mockClear();
    await service.makeSnapshot('p-after-inv');
    expect(readSpy).toHaveBeenCalled();

    // 2. Race clear() (via restoreFromSnapshots) against in-flight makeSnapshot
    // starting from pathEpoch === 0 so ONLY clearEpoch rejects the stale write.
    service.restoreFromSnapshots(service.getSnapshots());
    let secondReadStarted!: () => void;
    const secondReadEntered = new Promise<void>((r) => {
      secondReadStarted = r;
    });
    let releaseSecondRead!: () => void;
    const secondReadGate = new Promise<void>((r) => {
      releaseSecondRead = r;
    });
    let interceptedSecond = false;
    readSpy.mockImplementation((async (
      p: Parameters<typeof fs.readFile>[0],
      ...rest: unknown[]
    ) => {
      if (!interceptedSecond && String(p) === file) {
        interceptedSecond = true;
        secondReadStarted();
        await secondReadGate;
      }
      return (origReadFile as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFile);

    const snapClear = service.makeSnapshot('p-race-clear');
    await secondReadEntered;
    service.restoreFromSnapshots(service.getSnapshots());
    releaseSecondRead();
    await snapClear;

    readSpy.mockClear();
    await service.makeSnapshot('p-after-clear');
    expect(readSpy).toHaveBeenCalled();
  });

  it('bounds makeSnapshot per-file concurrency to FILE_HISTORY_SNAPSHOT_CONCURRENCY', async () => {
    const totalFiles = FILE_HISTORY_SNAPSHOT_CONCURRENCY * 3;
    const files: string[] = [];
    await service.makeSnapshot('p1');
    for (let i = 0; i < totalFiles; i++) {
      const f = at(`file-${i}.txt`);
      await fs.writeFile(f, `content-${i}`);
      await service.trackEdit(f);
      files.push(f);
    }

    const trackedSet = new Set(files);
    const origStat = fs.stat;
    let inFlight = 0;
    let maxInFlight = 0;

    vi.spyOn(fs, 'stat').mockImplementation(async (p, opts) => {
      if (trackedSet.has(String(p))) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return await origStat(p, opts);
        } finally {
          inFlight--;
        }
      }
      return origStat(p, opts);
    });

    await service.makeSnapshot('p2');

    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(FILE_HISTORY_SNAPSHOT_CONCURRENCY);
    expect(
      Object.keys(service.getSnapshots()[1]!.trackedFileBackups),
    ).toHaveLength(totalFiles);
  });
});
