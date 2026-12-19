/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extractPersistedCacheSessionKey,
  getPersistedCacheSnapshotSizePeekCountForTest,
  parseVersionedPersistedCacheFilename,
  resetPersistedCacheSnapshotSizeMemoForTest,
  touchPersistedCacheOnHit,
} from './session-transcript-disk-cache-eviction.js';
import {
  PERSISTED_INDEX_CACHE_VERSION,
  flushPersistedTranscriptIndexMaintenanceForTest,
  persistedTranscriptIndexCacheDir,
  persistedTranscriptIndexCachePath,
  persistedTranscriptTurnProjectionCachePath,
  resetPersistedTranscriptIndexCacheConfigForTest,
  setPersistedTranscriptIndexCacheLimitsForTest,
  setPersistedTranscriptIndexCacheMinBytesForTest,
  setPersistedTranscriptIndexEvictUnlinkHookForTest,
  writePersistedTranscriptIndex,
  type PersistedTranscriptIndex,
} from './session-transcript-index-cache.js';
import {
  writePersistedTurnHookProjection,
  type CompactTurnHookProjection,
} from './session-transcript-turn-projection.js';

const MIB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

async function seedSessionFiles(
  runtimeBaseDir: string,
  filePath: string,
  size: number,
  withProj: boolean,
): Promise<void> {
  const fh = await fs.open(filePath, 'w');
  try {
    await fh.truncate(size);
  } finally {
    await fh.close();
  }
  const st = await fs.stat(filePath);
  const lu = new Date(st.mtimeMs).toISOString();
  const base = {
    filePath,
    fileIdentity: { dev: st.dev, ino: st.ino },
    snapshotSize: st.size,
    lastUpdated: lu,
    startTime: '2026-12-07T00:00:00.000Z',
    leafUuid: 'u1',
    sourceReadComplete: true,
  };
  const seg = [{ offset: 0, length: 64, sequence: 0, fragmentIndex: 0 }];
  const index: PersistedTranscriptIndex = {
    ...base,
    restoreStartTime: base.startTime,
    firstRecordUuid: 'u1',
    executionEngine: {
      sessionId: path.basename(filePath, '.jsonl'),
      snapshot: {
        filePath,
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        lastUpdated: lu,
      },
      status: 'unavailable',
      reason: 'not_recorded',
    },
    physicalRecords: [{ uuid: 'u1', parentUuid: null, type: 'user' }],
    byUuid: new Map([
      [
        'u1',
        {
          parentUuid: null,
          lastUserPromptAt: base.startTime,
          sessionIdMatchesFile: true,
          type: 'user',
          inherited: false,
          sideTaskSource: false,
          apiHistoryCompressionCandidate: false,
          resumeTokenCountsCandidate: false,
          attributionSnapshotCandidate: false,
          uiTelemetryCandidate: false,
          goalRecoveryCandidate: false,
          turnHint: { countsAsUserPrompt: true, promptTurn: 1 },
          navigationKind: 'prompt',
          navigationOrdinal: 0,
          navigationTextSuppressed: false,
          assistantPreviewCandidate: false,
          segments: seg,
        },
      ],
    ]),
    runtimeUuids: ['u1'],
    replayUuids: ['u1'],
    navigationTurns: [{ turnId: 'u1', kind: 'prompt', replayPosition: 0 }],
    goalStatePositions: [],
    gaps: [],
    branchPointsByAssistantUuid: new Map(),
  };
  expect(
    await writePersistedTranscriptIndex({
      runtimeBaseDir,
      index,
      estimatedIndexBytes: 4096,
    }),
  ).toBe(true);
  if (withProj) {
    const projection: CompactTurnHookProjection = {
      ...base,
      hasGaps: false,
      hasManagedHeader: false,
      replayLength: 1,
      physicalRecordCount: 1,
      navigationTurns: [
        { turnId: 'u1', kind: 'prompt', replayPosition: 0, turnSegments: seg },
      ],
      turnPromptIds: new Set<string>(),
      hookRecordsByPromptId: new Map(),
    };
    expect(
      await writePersistedTurnHookProjection({ runtimeBaseDir, projection }),
    ).toBe(true);
  }
}

describe('session-transcript-disk-cache-eviction hardening', () => {
  let tmpDir: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-disk-harden-'));
    runtimeBaseDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(runtimeBaseDir, { recursive: true });
    resetPersistedTranscriptIndexCacheConfigForTest();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetPersistedTranscriptIndexCacheConfigForTest();
    await flushPersistedTranscriptIndexMaintenanceForTest();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('parses versioned cache filenames with a single shared grammar', () => {
    expect(parseVersionedPersistedCacheFilename('abc.v4.json')).toEqual({
      version: 4,
      sessionKey: 'abc',
      isProj: false,
      canonical: true,
    });
    expect(parseVersionedPersistedCacheFilename('abc.v4.proj.json')).toEqual({
      version: 4,
      sessionKey: 'abc',
      isProj: true,
      canonical: true,
    });
    expect(parseVersionedPersistedCacheFilename('abc.v3.json')).toEqual({
      version: 3,
      sessionKey: 'abc',
      isProj: false,
      canonical: true,
    });
    expect(parseVersionedPersistedCacheFilename('abc.v0.json')).toEqual({
      version: 0,
      sessionKey: 'abc',
      isProj: false,
      canonical: true,
    });
    expect(parseVersionedPersistedCacheFilename('abc.v04.json')).toEqual({
      version: 4,
      sessionKey: 'abc',
      isProj: false,
      canonical: false,
    });
    expect(parseVersionedPersistedCacheFilename('plain.json')).toBeUndefined();
    expect(extractPersistedCacheSessionKey('abc.v04.json', 4)).toBeUndefined();
    expect(extractPersistedCacheSessionKey('abc.v4.json', 4)).toEqual({
      sessionKey: 'abc',
      isProj: false,
    });
  });

  it('never groups a noncanonical version spelling with the canonical entry and still enforces maxFiles', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 10,
      maxTotalBytes: 64 * MIB,
    });
    const fpA = path.join(tmpDir, 'spelling-a.jsonl');
    await seedSessionFiles(runtimeBaseDir, fpA, 4096, false);
    await flushPersistedTranscriptIndexMaintenanceForTest();

    const canonicalPath = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      fpA,
    );
    const noncanonicalPath = canonicalPath.replace(/\.v4\.json$/, '.v04.json');
    await fs.copyFile(canonicalPath, noncanonicalPath);
    const aged = Math.floor(Date.now() / 1000) - 120;
    await fs.utimes(canonicalPath, aged, aged);
    await fs.utimes(noncanonicalPath, aged, aged);

    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 1,
      maxTotalBytes: 64 * MIB,
    });
    const fpTrigger = path.join(tmpDir, 'spelling-trigger.jsonl');
    await seedSessionFiles(runtimeBaseDir, fpTrigger, 4096, false);
    await flushPersistedTranscriptIndexMaintenanceForTest();

    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    const remaining = (await fs.readdir(cacheDir)).filter((n) =>
      n.endsWith('.json'),
    );
    // The unreachable `v04` spelling is reclaimed, so only the protected trigger
    // entry remains and the hard file cap holds.
    expect(remaining).toEqual([
      path.basename(
        persistedTranscriptIndexCachePath(runtimeBaseDir, fpTrigger),
      ),
    ]);
  });

  it('uses win32 lutimes fallback when fh.utimes rejects, and never attempts it on POSIX', async () => {
    const cachePath = path.join(tmpDir, 'touch-target.v4.json');
    await fs.writeFile(cachePath, '{"v":4}\n', 'utf8');
    const oldSec = Math.floor((Date.now() - 10 * DAY_MS) / 1000);
    await fs.utimes(cachePath, oldSec, oldSec);
    const beforeMs = (await fs.stat(cachePath)).mtimeMs;

    const failingFh = {
      utimes: vi.fn(async () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }),
    };
    const lutimesSpy = vi.fn(fs.lutimes);

    // POSIX: fh.utimes failure must NOT fall back to path-based lutimes.
    const posixOutcome = await touchPersistedCacheOnHit({
      fh: failingFh,
      cachePath,
      mtimeMs: beforeMs,
      platform: 'linux',
      lutimesFn: lutimesSpy,
    });
    expect(posixOutcome).toBe('failed');
    expect(failingFh.utimes).toHaveBeenCalledTimes(1);
    expect(lutimesSpy).not.toHaveBeenCalled();

    const darwinOutcome = await touchPersistedCacheOnHit({
      fh: failingFh,
      cachePath,
      mtimeMs: beforeMs,
      platform: 'darwin',
      lutimesFn: lutimesSpy,
    });
    expect(darwinOutcome).toBe('failed');
    expect(lutimesSpy).not.toHaveBeenCalled();

    // Windows: fh.utimes failure falls back to no-follow lutimes and updates mtime on disk.
    const winOutcome = await touchPersistedCacheOnHit({
      fh: failingFh,
      cachePath,
      mtimeMs: beforeMs,
      platform: 'win32',
      lutimesFn: lutimesSpy,
    });
    expect(winOutcome).toBe('win32_lutimes');
    expect(lutimesSpy).toHaveBeenCalledTimes(1);
    expect(lutimesSpy.mock.calls[0]?.[0]).toBe(cachePath);
    const afterMs = (await fs.stat(cachePath)).mtimeMs;
    expect(afterMs - beforeMs).toBeGreaterThan(9 * DAY_MS);
  });

  it('keeps a paired group intact when first-half unlink fails with EBUSY and falls through to the next pair', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 10,
      maxTotalBytes: 64 * MIB,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    const fps = ['pair-a.jsonl', 'pair-b.jsonl', 'pair-c.jsonl'].map((n) =>
      path.join(tmpDir, n),
    );
    const nowSec = Math.floor(Date.now() / 1000);

    for (let i = 0; i < 2; i++) {
      await seedSessionFiles(runtimeBaseDir, fps[i]!, 4096, true);
      await flushPersistedTranscriptIndexMaintenanceForTest();
      const t = nowSec - (3 - i) * 60;
      await fs.utimes(
        persistedTranscriptIndexCachePath(runtimeBaseDir, fps[i]!),
        t,
        t,
      );
      await fs.utimes(
        persistedTranscriptTurnProjectionCachePath(runtimeBaseDir, fps[i]!),
        t,
        t,
      );
    }

    const stuckIdx = persistedTranscriptIndexCachePath(runtimeBaseDir, fps[0]!);
    const stuckProj = persistedTranscriptTurnProjectionCachePath(
      runtimeBaseDir,
      fps[0]!,
    );
    setPersistedTranscriptIndexEvictUnlinkHookForTest((target) => {
      if (target === stuckIdx) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
    });

    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 2,
      maxTotalBytes: 64 * MIB,
    });
    await seedSessionFiles(runtimeBaseDir, fps[2]!, 4096, true);
    await flushPersistedTranscriptIndexMaintenanceForTest();

    const remaining = (await fs.readdir(cacheDir)).filter(
      (n) =>
        n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`) ||
        n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.proj.json`),
    );
    // pair-a stays intact (no orphan half), pair-b is evicted cleanly, pair-c survives -> 4 files total.
    expect(remaining).toHaveLength(4);
    expect(remaining).toContain(path.basename(stuckIdx));
    expect(remaining).toContain(path.basename(stuckProj));
    expect(remaining).toContain(
      path.basename(persistedTranscriptIndexCachePath(runtimeBaseDir, fps[2]!)),
    );
    expect(remaining).toContain(
      path.basename(
        persistedTranscriptTurnProjectionCachePath(runtimeBaseDir, fps[2]!),
      ),
    );
    expect(remaining).not.toContain(
      path.basename(persistedTranscriptIndexCachePath(runtimeBaseDir, fps[1]!)),
    );
    expect(remaining).not.toContain(
      path.basename(
        persistedTranscriptTurnProjectionCachePath(runtimeBaseDir, fps[1]!),
      ),
    );
  });

  it('enforces maxTotalBytes over cost-credit protection through the real write/prune path when maxFiles is not exceeded', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 10,
      maxTotalBytes: 64 * MIB,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    const fpLarge = path.join(tmpDir, 'byte-cap-large.jsonl');
    const fpTrigger = path.join(tmpDir, 'byte-cap-trigger.jsonl');

    await seedSessionFiles(runtimeBaseDir, fpLarge, 16 * MIB, true);
    await flushPersistedTranscriptIndexMaintenanceForTest();

    const largeIdxPath = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      fpLarge,
    );
    const largeProjPath = persistedTranscriptTurnProjectionCachePath(
      runtimeBaseDir,
      fpLarge,
    );
    const largePairBytes =
      (await fs.stat(largeIdxPath)).size + (await fs.stat(largeProjPath)).size;

    // Set maxTotalBytes just above one pair so two pairs exceed bytes while maxFiles=10 is NOT exceeded.
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 10,
      maxTotalBytes: Math.floor(largePairBytes * 1.25),
    });
    await seedSessionFiles(runtimeBaseDir, fpTrigger, 1 * MIB, false);
    await flushPersistedTranscriptIndexMaintenanceForTest();

    const remaining = (await fs.readdir(cacheDir)).filter(
      (n) =>
        n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`) ||
        n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.proj.json`),
    );
    // Despite 16 MiB cost credit, hard byte cap evicts the unprotected large pair.
    expect(remaining).toEqual([
      path.basename(
        persistedTranscriptIndexCachePath(runtimeBaseDir, fpTrigger),
      ),
    ]);
  });

  it('memoizes header snapshotSize across consecutive prune sweeps to avoid re-peeking unchanged files', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 10,
      maxTotalBytes: 64 * MIB,
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const fps = ['m0.jsonl', 'm1.jsonl', 'm2.jsonl', 'm3.jsonl'].map((n) =>
      path.join(tmpDir, n),
    );
    for (let i = 0; i < 2; i++) {
      await seedSessionFiles(runtimeBaseDir, fps[i]!, 16 * MIB, false);
      await flushPersistedTranscriptIndexMaintenanceForTest();
      const t = nowSec - (5 - i) * 60;
      await fs.utimes(
        persistedTranscriptIndexCachePath(runtimeBaseDir, fps[i]!),
        t,
        t,
      );
    }

    resetPersistedCacheSnapshotSizeMemoForTest();
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 2,
      maxTotalBytes: 64 * MIB,
    });

    // Sweep 1 (writing m2 -> 3 files > 2): peeks the 2 unprotected files (m0, m1), evicts m0.
    await seedSessionFiles(runtimeBaseDir, fps[2]!, 16 * MIB, false);
    await flushPersistedTranscriptIndexMaintenanceForTest();
    expect(getPersistedCacheSnapshotSizePeekCountForTest()).toBe(2);

    // Sweep 2 (writing m3 -> 3 files > 2): m1 is memoized (0 peeks), only previously-protected m2 is peeked (1 peek).
    await seedSessionFiles(runtimeBaseDir, fps[3]!, 16 * MIB, false);
    await flushPersistedTranscriptIndexMaintenanceForTest();
    expect(getPersistedCacheSnapshotSizePeekCountForTest()).toBe(3);
  });
});
