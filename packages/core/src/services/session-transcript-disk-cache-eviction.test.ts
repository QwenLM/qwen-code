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
  PERSISTED_CACHE_COST_CREDIT_FLOOR_BYTES,
  PERSISTED_CACHE_MAX_COST_CREDIT_MS,
  PERSISTED_INDEX_CACHE_MAX_FILES_ENV_VAR,
  PERSISTED_INDEX_CACHE_MAX_FILES_MAX,
  PERSISTED_INDEX_CACHE_MAX_FILES_MIN,
  PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_ENV_VAR,
  PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_MAX,
  PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_MIN,
  computePersistedCacheCostCreditMs,
  extractPersistedCacheSessionKey,
  orderPersistedCacheEvictionGroups,
  parsePersistedCacheHeaderSnapshotSize,
  resolvePersistedDiskCacheLimits,
  selectPersistedCacheEvictionsForTest,
  type PersistedDiskCacheEntry,
} from './session-transcript-disk-cache-eviction.js';
import {
  PERSISTED_INDEX_CACHE_MAX_FILE_BYTES,
  PERSISTED_INDEX_CACHE_MAX_FILES,
  PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES,
  PERSISTED_INDEX_CACHE_VERSION,
  flushPersistedTranscriptIndexMaintenanceForTest,
  getPersistedTranscriptIndexCacheLimitsForTest,
  lookupPersistedTranscriptIndex,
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

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

async function createSparseBackingFile(
  filePath: string,
  size: number,
): Promise<{ dev: number; ino: number; size: number; lastUpdated: string }> {
  const fh = await fs.open(filePath, 'w');
  try {
    await fh.truncate(size);
  } finally {
    await fh.close();
  }
  const st = await fs.stat(filePath);
  return {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    lastUpdated: new Date(st.mtimeMs).toISOString(),
  };
}

function makeMinimalIndex(
  filePath: string,
  st: { dev: number; ino: number; size: number; lastUpdated: string },
): PersistedTranscriptIndex {
  return {
    filePath,
    fileIdentity: { dev: st.dev, ino: st.ino },
    snapshotSize: st.size,
    lastUpdated: st.lastUpdated,
    startTime: '2026-12-07T00:00:00.000Z',
    restoreStartTime: '2026-12-07T00:00:00.000Z',
    leafUuid: 'u1',
    firstRecordUuid: 'u1',
    sourceReadComplete: true,
    executionEngine: {
      sessionId: path.basename(filePath, '.jsonl'),
      snapshot: {
        filePath,
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        lastUpdated: st.lastUpdated,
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
          lastUserPromptAt: '2026-12-07T00:00:00.000Z',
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
          segments: [{ offset: 0, length: 64, sequence: 0, fragmentIndex: 0 }],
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
}

function makeMinimalProjection(
  filePath: string,
  st: { dev: number; ino: number; size: number; lastUpdated: string },
): CompactTurnHookProjection {
  return {
    filePath,
    fileIdentity: { dev: st.dev, ino: st.ino },
    snapshotSize: st.size,
    lastUpdated: st.lastUpdated,
    startTime: '2026-12-07T00:00:00.000Z',
    leafUuid: 'u1',
    sourceReadComplete: true,
    hasGaps: false,
    hasManagedHeader: false,
    replayLength: 1,
    physicalRecordCount: 1,
    navigationTurns: [
      {
        turnId: 'u1',
        kind: 'prompt',
        replayPosition: 0,
        turnSegments: [
          { offset: 0, length: 64, sequence: 0, fragmentIndex: 0 },
        ],
      },
    ],
    turnPromptIds: new Set<string>(),
    hookRecordsByPromptId: new Map(),
  };
}

describe('session-transcript-disk-cache-eviction policy', () => {
  it('exposes byte-dominated defaults and clamps bounded env overrides safely', () => {
    expect(PERSISTED_INDEX_CACHE_MAX_FILES).toBe(256);
    expect(PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES).toBe(512 * MIB);
    expect(PERSISTED_INDEX_CACHE_MAX_FILE_BYTES).toBe(32 * MIB);

    const defaults = {
      maxFiles: PERSISTED_INDEX_CACHE_MAX_FILES,
      maxTotalBytes: PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES,
      maxFileBytes: PERSISTED_INDEX_CACHE_MAX_FILE_BYTES,
    };

    expect(resolvePersistedDiskCacheLimits({ defaults, env: {} })).toEqual(
      defaults,
    );

    expect(
      resolvePersistedDiskCacheLimits({
        defaults,
        env: {
          [PERSISTED_INDEX_CACHE_MAX_FILES_ENV_VAR]: '128',
          [PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_ENV_VAR]: String(256 * MIB),
        },
      }),
    ).toEqual({
      maxFiles: 128,
      maxTotalBytes: 256 * MIB,
      maxFileBytes: 32 * MIB,
    });

    // Safe lower & upper bounds clamping.
    expect(
      resolvePersistedDiskCacheLimits({
        defaults,
        env: {
          [PERSISTED_INDEX_CACHE_MAX_FILES_ENV_VAR]: '999999',
          [PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_ENV_VAR]: '1024',
        },
      }),
    ).toEqual({
      maxFiles: PERSISTED_INDEX_CACHE_MAX_FILES_MAX,
      maxTotalBytes: PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_MIN,
      maxFileBytes: 32 * MIB,
    });

    expect(
      resolvePersistedDiskCacheLimits({
        defaults,
        env: {
          [PERSISTED_INDEX_CACHE_MAX_FILES_ENV_VAR]: '1',
          [PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_ENV_VAR]:
            '999999999999999999999',
        },
      }),
    ).toEqual({
      maxFiles: PERSISTED_INDEX_CACHE_MAX_FILES_MIN,
      maxTotalBytes: PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_MAX,
      maxFileBytes: 32 * MIB,
    });

    // Invalid / non-positive / malformed env values fall back to defaults.
    for (const bad of ['', '   ', '0', '-5', '12.5', '1e6', '100MiB', 'abc']) {
      expect(
        resolvePersistedDiskCacheLimits({
          defaults,
          env: {
            [PERSISTED_INDEX_CACHE_MAX_FILES_ENV_VAR]: bad,
            [PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_ENV_VAR]: bad,
          },
        }),
      ).toEqual(defaults);
    }

    // Explicit overrides (tests) take precedence over env without clamping.
    expect(
      resolvePersistedDiskCacheLimits({
        defaults,
        env: {
          [PERSISTED_INDEX_CACHE_MAX_FILES_ENV_VAR]: '500',
          [PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_ENV_VAR]: String(100 * MIB),
        },
        overrides: { maxFiles: 2, maxTotalBytes: 4096 },
      }),
    ).toEqual({
      maxFiles: 2,
      maxTotalBytes: 4096,
      maxFileBytes: 32 * MIB,
    });
  });

  it('bounds cost credit monotonically from 64 KiB (0) to 1 GiB (7 days cap)', () => {
    expect(computePersistedCacheCostCreditMs(0)).toBe(0);
    expect(computePersistedCacheCostCreditMs(-100)).toBe(0);
    expect(computePersistedCacheCostCreditMs(Number.NaN)).toBe(0);
    expect(
      computePersistedCacheCostCreditMs(
        PERSISTED_CACHE_COST_CREDIT_FLOOR_BYTES,
      ),
    ).toBe(0);

    const credit1M = computePersistedCacheCostCreditMs(1 * MIB);
    const credit100M = computePersistedCacheCostCreditMs(100 * MIB);
    const credit799M = computePersistedCacheCostCreditMs(799 * MIB);
    const credit1G = computePersistedCacheCostCreditMs(1 * GIB);
    const credit10G = computePersistedCacheCostCreditMs(10 * GIB);

    expect(credit1M).toBe(2 * DAY_MS);
    expect(credit100M).toBeGreaterThan(credit1M + 3 * DAY_MS);
    expect(credit799M).toBeGreaterThan(credit100M + 1 * DAY_MS);
    expect(credit1G).toBe(PERSISTED_CACHE_MAX_COST_CREDIT_MS);
    expect(credit10G).toBe(PERSISTED_CACHE_MAX_COST_CREDIT_MS);
  });

  it('protects large sessions over newer small sessions, yet evicts truly stale large sessions', async () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    const entries: PersistedDiskCacheEntry[] = [
      {
        name: 'small.v4.json',
        sessionKey: 'small',
        size: 32 * 1024,
        mtimeMs: now - 60_000,
        isProj: false,
        snapshotSize: 1 * MIB,
      },
      {
        name: 'large-active.v4.json',
        sessionKey: 'large-active',
        size: 8 * MIB,
        mtimeMs: now - 2 * DAY_MS,
        isProj: false,
        snapshotSize: 799 * MIB,
      },
      {
        name: 'large-stale.v4.json',
        sessionKey: 'large-stale',
        size: 8 * MIB,
        mtimeMs: now - 10 * DAY_MS,
        isProj: false,
        snapshotSize: 799 * MIB,
      },
      {
        name: 'fresh-keep.v4.json',
        sessionKey: 'fresh-keep',
        size: 32 * 1024,
        mtimeMs: now,
        isProj: false,
        snapshotSize: 1 * MIB,
      },
    ];

    // maxFiles=3: must evict the 10-day stale huge session first (no quota lock).
    const evictOne = await selectPersistedCacheEvictionsForTest(entries, {
      keepFilename: 'fresh-keep.v4.json',
      expectedVersion: 4,
      maxFiles: 3,
      maxTotalBytes: 512 * MIB,
    });
    expect(evictOne.map((e) => e.name)).toEqual(['large-stale.v4.json']);

    // maxFiles=2: evict stale large first, then newer 1 MiB small — keeping 2-day-old 799 MiB + protected.
    const evictTwo = await selectPersistedCacheEvictionsForTest(entries, {
      keepFilename: 'fresh-keep.v4.json',
      expectedVersion: 4,
      maxFiles: 2,
      maxTotalBytes: 512 * MIB,
    });
    expect(evictTwo.map((e) => e.name)).toEqual([
      'large-stale.v4.json',
      'small.v4.json',
    ]);

    // Hard byte cap (4 MiB): even the 2-day-old 799 MiB session MUST be evicted when bytes exceed cap.
    const evictForBytes = await selectPersistedCacheEvictionsForTest(entries, {
      keepFilename: 'fresh-keep.v4.json',
      expectedVersion: 4,
      maxFiles: 10,
      maxTotalBytes: 4 * MIB,
    });
    expect(evictForBytes.map((e) => e.name)).toEqual([
      'large-stale.v4.json',
      'small.v4.json',
      'large-active.v4.json',
    ]);
  });

  it('coordinates .v4.json and .v4.proj.json pairs without leaving orphans or touching unrelated buckets', async () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    const entries: PersistedDiskCacheEntry[] = [
      // Large session: .v4.json is 8 MiB (fresh), .v4.proj.json is tiny 20 KiB (older).
      // Shared group score must protect .v4.proj.json alongside .v4.json!
      {
        name: 'big.v4.json',
        sessionKey: 'big',
        size: 8 * MIB,
        mtimeMs: now - 1 * DAY_MS,
        isProj: false,
        snapshotSize: 500 * MIB,
      },
      {
        name: 'big.v4.proj.json',
        sessionKey: 'big',
        size: 20 * 1024,
        mtimeMs: now - 3 * DAY_MS,
        isProj: true,
        snapshotSize: 500 * MIB,
      },
      // Small session pair: newer mtime, lower rebuild cost.
      {
        name: 'small.v4.json',
        sessionKey: 'small',
        size: 32 * 1024,
        mtimeMs: now - 5 * 60_000,
        isProj: false,
        snapshotSize: 1 * MIB,
      },
      {
        name: 'small.v4.proj.json',
        sessionKey: 'small',
        size: 8 * 1024,
        mtimeMs: now - 5 * 60_000,
        isProj: true,
        snapshotSize: 1 * MIB,
      },
      // Projection-only session (no .v4.json): oldest of all.
      {
        name: 'proj-only.v4.proj.json',
        sessionKey: 'proj-only',
        size: 8 * 1024,
        mtimeMs: now - 20 * DAY_MS,
        isProj: true,
        snapshotSize: 1 * MIB,
      },
      // Protected newly written index.
      {
        name: 'keep.v4.json',
        sessionKey: 'keep',
        size: 32 * 1024,
        mtimeMs: now,
        isProj: false,
        snapshotSize: 1 * MIB,
      },
    ];

    // indexCount=3 > maxFiles=2, projCount=3 > maxFiles=2:
    // 1. proj-only is evicted first (reduces projCount 3 -> 2, indexCount stays 3 > 2).
    // 2. small pair is evicted next together (reduces indexCount 3 -> 2, projCount 2 -> 1).
    // 3. big's .v4.json AND .v4.proj.json BOTH survive!
    const evicted = await selectPersistedCacheEvictionsForTest(entries, {
      keepFilename: 'keep.v4.json',
      expectedVersion: 4,
      maxFiles: 2,
      maxTotalBytes: 512 * MIB,
    });
    expect(evicted.map((e) => e.name)).toEqual([
      'proj-only.v4.proj.json',
      'small.v4.json',
      'small.v4.proj.json',
    ]);

    // Asymmetric bucket: indexCount=3 > maxFiles=2, projCount=2 <= maxFiles=2.
    // proj-only has NO .v4.json so it must NOT be touched; small pair is evicted as a unit.
    const asymmetricEntries = entries.filter(
      (e) => e.name !== 'big.v4.proj.json',
    );
    const evictedAsym = await selectPersistedCacheEvictionsForTest(
      asymmetricEntries,
      {
        keepFilename: 'keep.v4.json',
        expectedVersion: 4,
        maxFiles: 2,
        maxTotalBytes: 512 * MIB,
      },
    );
    expect(evictedAsym.map((e) => e.name)).toEqual([
      'small.v4.json',
      'small.v4.proj.json',
    ]);
  });

  it('parses session keys and header snapshotSize fail-closed', () => {
    expect(extractPersistedCacheSessionKey('abc.v4.json', 4)).toEqual({
      sessionKey: 'abc',
      isProj: false,
    });
    expect(extractPersistedCacheSessionKey('abc.v4.proj.json', 4)).toEqual({
      sessionKey: 'abc',
      isProj: true,
    });
    expect(extractPersistedCacheSessionKey('abc.v3.json', 4)).toBeUndefined();
    expect(extractPersistedCacheSessionKey('readme.txt', 4)).toBeUndefined();

    expect(
      parsePersistedCacheHeaderSnapshotSize('{"v":4,"sz":838860800}', 4),
    ).toBe(838860800);
    expect(
      parsePersistedCacheHeaderSnapshotSize('{"v":3,"sz":838860800}', 4),
    ).toBeUndefined();
    expect(
      parsePersistedCacheHeaderSnapshotSize('{"v":4,"sz":0}', 4),
    ).toBeUndefined();
    expect(
      parsePersistedCacheHeaderSnapshotSize('not-json', 4),
    ).toBeUndefined();

    const groups = orderPersistedCacheEvictionGroups(
      [
        {
          name: 'b.v4.json',
          sessionKey: 'b',
          size: 1000,
          mtimeMs: 1000,
          isProj: false,
        },
        {
          name: 'a.v4.json',
          sessionKey: 'a',
          size: 1000,
          mtimeMs: 1000,
          isProj: false,
        },
      ],
      'none.v4.json',
      4,
    );
    expect(groups.map((g) => g.sessionKey)).toEqual(['a', 'b']);
  });
});

describe('session-transcript-index-cache end-to-end disk eviction', () => {
  let tmpDir: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-disk-evict-'));
    runtimeBaseDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(runtimeBaseDir, { recursive: true });
    resetPersistedTranscriptIndexCacheConfigForTest();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetPersistedTranscriptIndexCacheConfigForTest();
    await flushPersistedTranscriptIndexMaintenanceForTest();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('retains 120 sessions (240 files) without premature eviction under the expanded default limits', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);

    const sessionCount = 120;
    const records: Array<{
      fp: string;
      st: { dev: number; ino: number; size: number; lastUpdated: string };
    }> = [];

    for (let i = 0; i < sessionCount; i++) {
      const fp = path.join(tmpDir, `sess-${i}.jsonl`);
      const st = await createSparseBackingFile(fp, 4096);
      records.push({ fp, st });
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: makeMinimalIndex(fp, st),
          estimatedIndexBytes: 4096,
        }),
      ).toBe(true);
      expect(
        await writePersistedTurnHookProjection({
          runtimeBaseDir,
          projection: makeMinimalProjection(fp, st),
        }),
      ).toBe(true);
    }
    await flushPersistedTranscriptIndexMaintenanceForTest();

    const names = await fs.readdir(cacheDir);
    const idxFiles = names.filter(
      (n) =>
        n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`) &&
        !n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.proj.json`),
    );
    const projFiles = names.filter((n) =>
      n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.proj.json`),
    );
    expect(idxFiles).toHaveLength(sessionCount);
    expect(projFiles).toHaveLength(sessionCount);

    // First and last sessions both remain exact hits.
    for (const sample of [records[0]!, records[sessionCount - 1]!]) {
      const hit = await lookupPersistedTranscriptIndex({
        runtimeBaseDir,
        filePath: sample.fp,
        fileIdentity: { dev: sample.st.dev, ino: sample.st.ino },
        snapshotSize: sample.st.size,
        lastUpdated: sample.st.lastUpdated,
      });
      expect(hit.kind).toBe('exact');
    }
  });

  it('protects a 1-day-old 16 MiB session pair from fresh 1 MiB sessions via header sz peek and evicts a 6-day-old 16 MiB session', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 2,
      maxTotalBytes: 64 * MIB,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    const nowSec = Math.floor(Date.now() / 1000);

    const fpBigActive = path.join(tmpDir, 'big-active.jsonl');
    const fpBigStale = path.join(tmpDir, 'big-stale.jsonl');
    const fpSmallFresh = path.join(tmpDir, 'small-fresh.jsonl');
    const fpTrigger = path.join(tmpDir, 'trigger.jsonl');

    // Keep physical sizes modest (16 MiB vs 1 MiB -> +2.0 day credit margin) so
    // non-sparse NTFS runners never allocate gigabytes of zeroed blocks.
    const stBigActive = await createSparseBackingFile(fpBigActive, 16 * MIB);
    const stBigStale = await createSparseBackingFile(fpBigStale, 16 * MIB);
    const stSmallFresh = await createSparseBackingFile(fpSmallFresh, 1 * MIB);
    const stTrigger = await createSparseBackingFile(fpTrigger, 1 * MIB);

    // Temporarily raise limit while seeding the 3 pre-existing session pairs.
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 10,
      maxTotalBytes: 64 * MIB,
    });
    for (const [fp, st, ageDays] of [
      [fpBigActive, stBigActive, 1],
      [fpBigStale, stBigStale, 6],
      [fpSmallFresh, stSmallFresh, 0],
    ] as const) {
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: makeMinimalIndex(fp, st),
          estimatedIndexBytes: 4096,
        }),
      ).toBe(true);
      expect(
        await writePersistedTurnHookProjection({
          runtimeBaseDir,
          projection: makeMinimalProjection(fp, st),
        }),
      ).toBe(true);
      await flushPersistedTranscriptIndexMaintenanceForTest();
      const t = nowSec - ageDays * 86_400 - (ageDays === 0 ? 60 : 0);
      await fs.utimes(
        persistedTranscriptIndexCachePath(runtimeBaseDir, fp),
        t,
        t,
      );
      await fs.utimes(
        persistedTranscriptTurnProjectionCachePath(runtimeBaseDir, fp),
        t,
        t,
      );
    }

    // Lower maxFiles to 2 and write trigger session -> triggers cost-aware eviction.
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 2,
      maxTotalBytes: 64 * MIB,
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: makeMinimalIndex(fpTrigger, stTrigger),
        estimatedIndexBytes: 4096,
      }),
    ).toBe(true);
    await flushPersistedTranscriptIndexMaintenanceForTest();

    const remaining = await fs.readdir(cacheDir);
    // big-active (both .v4.json & .v4.proj.json) and trigger (.v4.json) survive.
    // big-stale (10d old) and small-fresh (1 MiB) are BOTH evicted cleanly (both files each, zero orphans!).
    expect(remaining).toContain(
      path.basename(
        persistedTranscriptIndexCachePath(runtimeBaseDir, fpBigActive),
      ),
    );
    expect(remaining).toContain(
      path.basename(
        persistedTranscriptTurnProjectionCachePath(runtimeBaseDir, fpBigActive),
      ),
    );
    expect(remaining).toContain(
      path.basename(
        persistedTranscriptIndexCachePath(runtimeBaseDir, fpTrigger),
      ),
    );
    expect(remaining).not.toContain(
      path.basename(
        persistedTranscriptIndexCachePath(runtimeBaseDir, fpBigStale),
      ),
    );
    expect(remaining).not.toContain(
      path.basename(
        persistedTranscriptTurnProjectionCachePath(runtimeBaseDir, fpBigStale),
      ),
    );
    expect(remaining).not.toContain(
      path.basename(
        persistedTranscriptIndexCachePath(runtimeBaseDir, fpSmallFresh),
      ),
    );
    expect(remaining).not.toContain(
      path.basename(
        persistedTranscriptTurnProjectionCachePath(
          runtimeBaseDir,
          fpSmallFresh,
        ),
      ),
    );
  });

  it('refreshes mtime on exact disk cache hit (throttled) so read-only huge sessions stay warm', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 10,
      maxTotalBytes: 64 * MIB,
    });
    const fp = path.join(tmpDir, 'readonly-huge.jsonl');
    const st = await createSparseBackingFile(fp, 4096);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: makeMinimalIndex(fp, st),
        estimatedIndexBytes: 4096,
      }),
    ).toBe(true);
    await flushPersistedTranscriptIndexMaintenanceForTest();

    const cachePath = persistedTranscriptIndexCachePath(runtimeBaseDir, fp);
    const tenDaysAgo = (Date.now() - 10 * DAY_MS) / 1000;
    await fs.utimes(cachePath, tenDaysAgo, tenDaysAgo);
    const beforeHit = (await fs.stat(cachePath)).mtimeMs;

    const hit = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath: fp,
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize: st.size,
      lastUpdated: st.lastUpdated,
    });
    expect(hit.kind).toBe('exact');

    const afterHit = (await fs.stat(cachePath)).mtimeMs;
    expect(afterHit - beforeHit).toBeGreaterThan(9 * DAY_MS);

    // Literal 2.5 min age (< 5 min throttle) must NOT bump mtime (pins throttle duration).
    const recentSec = (Date.now() - 150_000) / 1000;
    await fs.utimes(cachePath, recentSec, recentSec);
    const mtimeBeforeSecond = (await fs.stat(cachePath)).mtimeMs;
    const hit2 = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath: fp,
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize: st.size,
      lastUpdated: st.lastUpdated,
    });
    expect(hit2.kind).toBe('exact');
    const mtimeAfterSecond = (await fs.stat(cachePath)).mtimeMs;
    expect(Math.abs(mtimeAfterSecond - mtimeBeforeSecond)).toBeLessThan(50);

    // Literal 5m 5s age (> 5 min throttle) MUST bump mtime forward.
    const justPastThrottleSec = (Date.now() - 305_000) / 1000;
    await fs.utimes(cachePath, justPastThrottleSec, justPastThrottleSec);
    const mtimeBeforeThird = (await fs.stat(cachePath)).mtimeMs;
    const hit3 = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath: fp,
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize: st.size,
      lastUpdated: st.lastUpdated,
    });
    expect(hit3.kind).toBe('exact');
    const mtimeAfterThird = (await fs.stat(cachePath)).mtimeMs;
    expect(mtimeAfterThird - mtimeBeforeThird).toBeGreaterThan(290_000);
  });

  it('honors env var overrides through getPersistedTranscriptIndexCacheLimitsForTest and falls through unlink failures to enforce caps', async () => {
    vi.stubEnv(PERSISTED_INDEX_CACHE_MAX_FILES_ENV_VAR, '96');
    vi.stubEnv(
      PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_ENV_VAR,
      String(200 * MIB),
    );
    expect(getPersistedTranscriptIndexCacheLimitsForTest()).toEqual({
      maxFiles: 96,
      maxTotalBytes: 200 * MIB,
      maxFileBytes: PERSISTED_INDEX_CACHE_MAX_FILE_BYTES,
    });
    vi.unstubAllEnvs();

    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 10,
      maxTotalBytes: 64 * MIB,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    const fps = ['u0.jsonl', 'u1.jsonl', 'u2.jsonl'].map((n) =>
      path.join(tmpDir, n),
    );
    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 2; i++) {
      const st = await createSparseBackingFile(fps[i]!, 4096);
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: makeMinimalIndex(fps[i]!, st),
        estimatedIndexBytes: 4096,
      });
      await flushPersistedTranscriptIndexMaintenanceForTest();
      const t = nowSec - (3 - i) * 60;
      await fs.utimes(
        persistedTranscriptIndexCachePath(runtimeBaseDir, fps[i]!),
        t,
        t,
      );
    }

    const stuckPath = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      fps[0]!,
    );
    setPersistedTranscriptIndexEvictUnlinkHookForTest((target) => {
      if (target === stuckPath) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
    });
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 2,
      maxTotalBytes: 64 * MIB,
    });
    const st2 = await createSparseBackingFile(fps[2]!, 4096);
    await writePersistedTranscriptIndex({
      runtimeBaseDir,
      index: makeMinimalIndex(fps[2]!, st2),
      estimatedIndexBytes: 4096,
    });
    await flushPersistedTranscriptIndexMaintenanceForTest();

    const remaining = (await fs.readdir(cacheDir)).filter((n) =>
      n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`),
    );
    // u0 failed to unlink, so prune fell through to evict u1 and kept total count at maxFiles=2.
    expect(remaining).toHaveLength(2);
    expect(remaining).toContain(path.basename(stuckPath));
    expect(remaining).toContain(
      path.basename(persistedTranscriptIndexCachePath(runtimeBaseDir, fps[2]!)),
    );
    expect(remaining).not.toContain(
      path.basename(persistedTranscriptIndexCachePath(runtimeBaseDir, fps[1]!)),
    );
  });

  it('treats concurrent ENOENT during eviction unlink as already freed without over-evicting a survivor', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 10,
      maxTotalBytes: 64 * MIB,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    const fps = ['e0.jsonl', 'e1.jsonl', 'e2.jsonl'].map((n) =>
      path.join(tmpDir, n),
    );
    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 2; i++) {
      const st = await createSparseBackingFile(fps[i]!, 4096);
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: makeMinimalIndex(fps[i]!, st),
        estimatedIndexBytes: 4096,
      });
      await flushPersistedTranscriptIndexMaintenanceForTest();
      const t = nowSec - (3 - i) * 60;
      await fs.utimes(
        persistedTranscriptIndexCachePath(runtimeBaseDir, fps[i]!),
        t,
        t,
      );
    }

    const racedPath = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      fps[0]!,
    );
    setPersistedTranscriptIndexEvictUnlinkHookForTest(async (target) => {
      if (target === racedPath) {
        // Simulate another process unlinking e0 right before our unlink call.
        await fs.unlink(racedPath);
      }
    });
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 2,
      maxTotalBytes: 64 * MIB,
    });
    const st2 = await createSparseBackingFile(fps[2]!, 4096);
    await writePersistedTranscriptIndex({
      runtimeBaseDir,
      index: makeMinimalIndex(fps[2]!, st2),
      estimatedIndexBytes: 4096,
    });
    await flushPersistedTranscriptIndexMaintenanceForTest();

    const remaining = (await fs.readdir(cacheDir)).filter((n) =>
      n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`),
    );
    // e0 disappeared via ENOENT; e1 MUST survive alongside protected e2 (no over-eviction!).
    expect(remaining).toHaveLength(2);
    expect(remaining).toContain(
      path.basename(persistedTranscriptIndexCachePath(runtimeBaseDir, fps[1]!)),
    );
    expect(remaining).toContain(
      path.basename(persistedTranscriptIndexCachePath(runtimeBaseDir, fps[2]!)),
    );
  });
});
