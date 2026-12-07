/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PERSISTED_INDEX_CACHE_VERSION,
  lookupPersistedTranscriptIndex,
  parsePersistedTranscriptIndex,
  persistedTranscriptIndexCacheDir,
  persistedTranscriptIndexCachePath,
  readPersistedTranscriptIndex,
  resetPersistedTranscriptIndexCacheConfigForTest,
  serializePersistedTranscriptIndex,
  setPersistedTranscriptIndexCacheDisabledForTest,
  setPersistedTranscriptIndexCacheLimitsForTest,
  setPersistedTranscriptIndexCacheMinBytesForTest,
  writePersistedTranscriptIndex,
  type PersistedIncrementalIndexState,
  type PersistedTranscriptIndex,
} from './session-transcript-index-cache.js';
import {
  PrefixChunkAccumulator,
  Sha256Incremental,
} from './session-transcript-prefix-hash.js';

function makeSampleIndex(
  filePath: string,
  overrides: Partial<PersistedTranscriptIndex> = {},
): PersistedTranscriptIndex {
  const snapshotSize = overrides.snapshotSize ?? 4096;
  const lastUpdated = overrides.lastUpdated ?? '2026-12-07T01:00:00.000Z';
  const fileIdentity = overrides.fileIdentity ?? { dev: 2049, ino: 123456 };
  const byUuid = new Map([
    [
      'u1',
      {
        parentUuid: null,
        lastUserPromptAt: '2026-12-07T00:00:00.000Z',
        sessionIdMatchesFile: true,
        type: 'user' as const,
        inherited: false,
        sideTaskSource: false,
        apiHistoryCompressionCandidate: false,
        resumeTokenCountsCandidate: false,
        attributionSnapshotCandidate: false,
        uiTelemetryCandidate: false,
        goalRecoveryCandidate: false,
        turnHint: {
          countsAsUserPrompt: true,
          promptTurn: 1,
          turnParentUuid: null,
          turnPromptId: 'prompt-1',
          turnDaemonPromptId: 'dp-1',
          hookTurn: { promptId: 'prompt-1', parentUuid: null },
        },
        navigationKind: 'prompt' as const,
        navigationOrdinal: 0,
        navigationTextSuppressed: false,
        assistantPreviewCandidate: false,
        daemonPromptId: 'dp-1',
        segments: [{ offset: 0, length: 512, sequence: 0, fragmentIndex: 0 }],
      },
    ],
    [
      'a1',
      {
        parentUuid: 'u1',
        sessionIdMatchesFile: true,
        type: 'assistant' as const,
        inherited: false,
        sideTaskSource: false,
        apiHistoryCompressionCandidate: false,
        resumeTokenCountsCandidate: true,
        attributionSnapshotCandidate: false,
        uiTelemetryCandidate: false,
        goalRecoveryCandidate: false,
        turnHint: { countsAsUserPrompt: false },
        navigationTextSuppressed: false,
        assistantPreviewCandidate: true,
        segments: [
          { offset: 512, length: 512, sequence: 1, fragmentIndex: 0 },
          { offset: 1024, length: 256, sequence: 2, fragmentIndex: 1 },
        ],
      },
    ],
    [
      'cp1',
      {
        parentUuid: 'a1',
        sessionIdMatchesFile: true,
        type: 'system' as const,
        subtype: 'branch_checkpoint',
        inherited: false,
        sideTaskSource: false,
        apiHistoryCompressionCandidate: false,
        resumeTokenCountsCandidate: false,
        attributionSnapshotCandidate: false,
        uiTelemetryCandidate: false,
        goalRecoveryCandidate: false,
        turnHint: { countsAsUserPrompt: false },
        navigationTextSuppressed: false,
        assistantPreviewCandidate: false,
        segments: [
          { offset: 1280, length: 256, sequence: 3, fragmentIndex: 0 },
        ],
      },
    ],
  ]);

  return {
    executionEngine: {
      sessionId: '11111111-1111-4111-8111-111111111111',
      snapshot: {
        filePath,
        dev: fileIdentity.dev,
        ino: fileIdentity.ino,
        size: snapshotSize,
        lastUpdated,
      },
      status: 'verified',
      engine: 'legacy',
      recorded: false,
    },
    filePath,
    fileIdentity,
    snapshotSize,
    leafUuid: 'cp1',
    firstRecordUuid: 'u1',
    physicalRecords: [
      { uuid: 'u1', parentUuid: null, type: 'user' },
      { uuid: 'a1', parentUuid: 'u1', type: 'assistant' },
      {
        uuid: 'cp1',
        parentUuid: 'a1',
        type: 'system',
        subtype: 'branch_checkpoint',
      },
    ],
    deletedTelemetry: {
      deletedTelemetryPromptIds: new Set(['del-prompt-1', 'del-prompt-2']),
      deletedTelemetryAgentLaunchIds: new Set(['del-launch-1']),
    },
    sourceReadComplete: true,
    runtimeUuids: ['u1', 'a1', 'cp1'],
    replayUuids: ['u1', 'a1', 'cp1'],
    navigationTurns: [
      {
        turnId: 'u1',
        replayPosition: 0,
        kind: 'prompt',
        promptId: 'dp-1',
        finalAssistantRecordId: 'a1',
      },
    ],
    goalStatePositions: [],
    gaps: [{ childUuid: 'orphan-1', missingParentUuid: 'missing-0' }],
    restoreStartTime: '2026-12-07T00:00:00.000Z',
    startTime: '2026-12-07T00:00:00.000Z',
    lastUpdated,
    byUuid,
    branchPointsByAssistantUuid: new Map([['a1', 'cp1']]),
    ...overrides,
  };
}

function makeSampleIncrementalState(
  snapshotSize: number,
): PersistedIncrementalIndexState {
  const sampleBuf = Buffer.alloc(snapshotSize, 0x61);
  sampleBuf[sampleBuf.length - 1] = 0x0a;
  const linear = Sha256Incremental.create();
  linear.update(sampleBuf);
  const chunker = PrefixChunkAccumulator.create(1024);
  chunker.update(sampleBuf);
  return {
    branchPointRecords: new Map([
      [
        'a1',
        {
          uuid: 'a1',
          parentUuid: 'u1',
          type: 'assistant',
          message: {
            parts: [
              { text: 'visible' },
              { functionCall: { id: 'call-1', name: 'read_file' } },
              { functionResponse: { id: 'call-1', name: 'read_file' } },
            ],
          },
        },
      ],
      [
        'cp1',
        {
          uuid: 'cp1',
          parentUuid: 'a1',
          type: 'system',
          subtype: 'branch_checkpoint',
          systemPayload: {
            v: 1,
            startExclusiveRecordUuid: null,
            assistantRecordUuid: 'a1',
          },
        },
      ],
    ]),
    executionEngine: {
      engine: 'legacy',
      reason: undefined,
      hasRecords: true,
      complete: true,
    },
    firstRecordTimestamp: '2026-12-07T00:00:00.000Z',
    rawStartTime: '2026-12-07T00:00:00.000Z',
    loopEstimatedBytes: 12345,
    prefixSha256: linear.digestHex(),
    linearMidstate: linear.exportMidstate(),
    chunkState: chunker.finalizeState(),
    endsWithNewline: true,
  };
}

describe('session-transcript-index-cache', () => {
  let tmpDir: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    resetPersistedTranscriptIndexCacheConfigForTest();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcript-idx-cache-'));
    runtimeBaseDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(runtimeBaseDir, { recursive: true });
  });

  afterEach(async () => {
    resetPersistedTranscriptIndexCacheConfigForTest();
    delete process.env['QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE'];
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('losslessly round-trips TranscriptIndex and IncrementalIndexState including midstate and chunkState', () => {
    const filePath = path.join(tmpDir, 'session.jsonl');
    const index = makeSampleIndex(filePath);
    const inc = makeSampleIncrementalState(index.snapshotSize);

    const serialized = serializePersistedTranscriptIndex(index, inc);
    const hydrated = parsePersistedTranscriptIndex(serialized, filePath);

    expect(hydrated).toBeDefined();
    expect(hydrated!.index).toEqual(index);
    expect(hydrated!.incrementalState).toEqual(inc);
  });

  it('rejects corrupted, wrong-version, mismatched-path, out-of-bounds, dangling-uuid, and tampered-chunkRoot payloads', () => {
    const filePath = path.join(tmpDir, 'session.jsonl');
    const index = makeSampleIndex(filePath);
    const inc = makeSampleIncrementalState(index.snapshotSize);
    const validRaw = serializePersistedTranscriptIndex(index, inc);

    expect(
      parsePersistedTranscriptIndex('{not-json', filePath),
    ).toBeUndefined();
    expect(
      parsePersistedTranscriptIndex(validRaw, `${filePath}.other`),
    ).toBeUndefined();

    const wrongVersion = JSON.parse(validRaw) as Record<string, unknown>;
    wrongVersion['v'] = PERSISTED_INDEX_CACHE_VERSION + 1;
    expect(
      parsePersistedTranscriptIndex(JSON.stringify(wrongVersion), filePath),
    ).toBeUndefined();

    const oobSegment = JSON.parse(validRaw) as Record<string, unknown>;
    const by = oobSegment['by'] as unknown[][];
    (by[0]![4] as number[])[0] = index.snapshotSize;
    expect(
      parsePersistedTranscriptIndex(JSON.stringify(oobSegment), filePath),
    ).toBeUndefined();

    const danglingLeaf = JSON.parse(validRaw) as Record<string, unknown>;
    danglingLeaf['leaf'] = 'does-not-exist';
    expect(
      parsePersistedTranscriptIndex(JSON.stringify(danglingLeaf), filePath),
    ).toBeUndefined();

    const tamperedChunk = JSON.parse(validRaw) as Record<string, unknown>;
    const incObj = tamperedChunk['inc'] as Record<string, unknown>;
    (incObj['cs'] as unknown[])[4] = '0'.repeat(64);
    expect(
      parsePersistedTranscriptIndex(JSON.stringify(tamperedChunk), filePath),
    ).toBeUndefined();

    // Tampering with linearMidstate state bits while keeping totalLength must fail
    // the cryptographic binding against prefixSha256.
    const tamperedMidstate = JSON.parse(validRaw) as Record<string, unknown>;
    const incMs = tamperedMidstate['inc'] as Record<string, unknown>;
    const origLm = incMs['lm'] as string;
    const flipped = (origLm.startsWith('0') ? '1' : '0') + origLm.slice(1);
    incMs['lm'] = flipped;
    expect(
      parsePersistedTranscriptIndex(JSON.stringify(tamperedMidstate), filePath),
    ).toBeUndefined();
  });

  it('persists, reads exact and prefix hits, and enforces monotonic non-clobbering writes', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'session.jsonl');
    const smaller = makeSampleIndex(filePath, {
      snapshotSize: 4096,
      lastUpdated: '2026-12-07T01:00:00.000Z',
    });
    const smallerInc = makeSampleIncrementalState(4096);
    const larger = makeSampleIndex(filePath, {
      snapshotSize: 8192,
      lastUpdated: '2026-12-07T01:05:00.000Z',
    });
    const largerInc = makeSampleIncrementalState(8192);

    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: smaller,
        incrementalState: smallerInc,
        verifiedFileSize: 4096,
      }),
    ).toBe(true);

    const exact = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
      fileIdentity: smaller.fileIdentity,
      snapshotSize: 4096,
      lastUpdated: smaller.lastUpdated,
    });
    expect(exact.kind).toBe('exact');

    const prefix = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
      fileIdentity: smaller.fileIdentity,
      snapshotSize: 8192,
      lastUpdated: larger.lastUpdated,
    });
    expect(prefix.kind).toBe('prefix');
    if (prefix.kind === 'prefix') {
      expect(prefix.base.index.snapshotSize).toBe(4096);
      expect(prefix.base.state.prefixSha256).toBe(smallerInc.prefixSha256);
    }

    // Write newer snapshot, then attempt to overwrite with older prefix while live file >= 8192.
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: larger,
        incrementalState: largerInc,
        verifiedFileSize: 8192,
      }),
    ).toBe(true);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: smaller,
        incrementalState: smallerInc,
        verifiedFileSize: 8192,
      }),
    ).toBe(false);

    const afterClobberAttempt = await readPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
    });
    expect(afterClobberAttempt?.index.snapshotSize).toBe(8192);
  });

  it('prunes oldest cache files when maxFiles or maxTotalBytes is exceeded and cleans stale temp files', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 2,
      maxTotalBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });
    const staleTmp = path.join(cacheDir, '.tmp-stale-1234');
    await fs.writeFile(staleTmp, 'partial', 'utf8');
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    await fs.utimes(staleTmp, oldTime, oldTime);

    const files = ['a.jsonl', 'b.jsonl', 'c.jsonl'].map((f) =>
      path.join(tmpDir, f),
    );
    for (let i = 0; i < files.length; i++) {
      const idx = makeSampleIndex(files[i]!);
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        verifiedFileSize: idx.snapshotSize,
      });
      const cacheFile = persistedTranscriptIndexCachePath(
        runtimeBaseDir,
        files[i]!,
      );
      const t = new Date(Date.now() - (files.length - i) * 5000);
      await fs.utimes(cacheFile, t, t);
    }

    const remaining = (await fs.readdir(cacheDir)).filter((n) =>
      n.endsWith('.json'),
    );
    expect(remaining).toHaveLength(2);
    await expect(fs.stat(staleTmp)).rejects.toThrow();
    expect(
      await readPersistedTranscriptIndex({
        runtimeBaseDir,
        filePath: files[0]!,
      }),
    ).toBeUndefined();
    expect(
      await readPersistedTranscriptIndex({
        runtimeBaseDir,
        filePath: files[2]!,
      }),
    ).toBeDefined();
  });

  it('refuses symlinked cache directories and symlinked cache files on both read and write', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'session.jsonl');
    const idx = makeSampleIndex(filePath);
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });

    const decoy = path.join(tmpDir, 'decoy.json');
    await fs.writeFile(decoy, serializePersistedTranscriptIndex(idx), 'utf8');
    const targetCachePath = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      filePath,
    );
    await fs.symlink(decoy, targetCachePath);

    expect(
      await readPersistedTranscriptIndex({ runtimeBaseDir, filePath }),
    ).toBeUndefined();
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        verifiedFileSize: idx.snapshotSize,
      }),
    ).toBe(false);

    // Also refuse a symlinked parent `cache/` directory without creating
    // subdirectories inside the symlink target.
    const altRuntime = path.join(tmpDir, 'alt-runtime');
    const outsideTarget = path.join(tmpDir, 'outside-cache');
    await fs.mkdir(altRuntime, { recursive: true });
    await fs.mkdir(outsideTarget, { recursive: true });
    await fs.symlink(outsideTarget, path.join(altRuntime, 'cache'));
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir: altRuntime,
        index: idx,
        verifiedFileSize: idx.snapshotSize,
      }),
    ).toBe(false);
    expect(await fs.readdir(outsideTarget)).toEqual([]);
  });

  it('honors QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE=1 and test disable switch', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'session.jsonl');
    const idx = makeSampleIndex(filePath);

    process.env['QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE'] = '1';
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        verifiedFileSize: idx.snapshotSize,
      }),
    ).toBe(false);

    delete process.env['QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE'];
    setPersistedTranscriptIndexCacheDisabledForTest(true);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        verifiedFileSize: idx.snapshotSize,
      }),
    ).toBe(false);
  });
});
