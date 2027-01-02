/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  resetDebugLoggingState,
  setDebugLogSession,
} from '../utils/debugLogger.js';
import {
  readPidNamespaceId,
  readProcStartToken,
} from '../utils/process-liveness.js';
import {
  PERSISTED_INDEX_CACHE_VERSION,
  VALID_PERSISTED_UUID_FLAGS_MASK,
  decodeChunkDigestFields,
  encodeChunkDigestFields,
  flushPersistedTranscriptIndexMaintenanceForTest,
  lookupPersistedTranscriptIndex,
  parsePersistedTranscriptIndex,
  persistedTranscriptIndexCacheDir,
  persistedTranscriptIndexCachePath,
  persistedTranscriptTurnProjectionCachePath,
  resetPersistedTranscriptIndexCacheConfigForTest,
  serializePersistedTranscriptIndex,
  setPersistedTranscriptIndexBeforePublishLockHookForTest,
  setPersistedTranscriptIndexBodyDecodeHookForTest,
  setPersistedTranscriptIndexCacheDisabledForTest,
  setPersistedTranscriptIndexCacheLimitsForTest,
  setPersistedTranscriptIndexCacheMinBytesForTest,
  setPersistedTranscriptIndexEvictUnlinkHookForTest,
  setPersistedTranscriptIndexHeaderReadHookForTest,
  setPersistedTranscriptIndexInsidePublishLockHookForTest,
  setPersistedTranscriptIndexInspectLockReadHookForTest,
  setPersistedTranscriptIndexLockWriteHookForTest,
  setPersistedTranscriptIndexPendingRetryConfigForTest,
  setPersistedTranscriptIndexReleaseReadHookForTest,
  tryReclaimPublishLockForTest,
  writePersistedTranscriptIndex,
  type PersistedIncrementalIndexState,
  type PersistedTranscriptIndex,
} from './session-transcript-index-cache.js';
import {
  PREFIX_CHUNK_SIZE,
  PrefixChunkAccumulator,
  Sha256Incremental,
} from './session-transcript-prefix-hash.js';

async function createBackingFile(
  filePath: string,
  size: number,
  tailSecret = 'SECRET_TAIL_FRAGMENT_XYZ_987654321',
): Promise<{ dev: number; ino: number; size: number; lastUpdated: string }> {
  const buf = Buffer.alloc(size, 0x61);
  const secretBuf = Buffer.from(tailSecret, 'utf8');
  if (size > secretBuf.length + 1) {
    secretBuf.copy(buf, size - secretBuf.length - 1);
  }
  buf[buf.length - 1] = 0x0a;
  await fs.writeFile(filePath, buf);
  const st = await fs.stat(filePath);
  return {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    lastUpdated: new Date(st.mtimeMs).toISOString(),
  };
}

function makeSampleIndex(
  filePath: string,
  overrides: Partial<PersistedTranscriptIndex> = {},
): PersistedTranscriptIndex {
  const snapshotSize = overrides.snapshotSize ?? 4111;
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
        turnResultPromptId: 'trp-1',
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
    goalStatePositions: [2],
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
  tailSecret = 'SECRET_TAIL_FRAGMENT_XYZ_987654321',
): PersistedIncrementalIndexState {
  // Choose a size not divisible by 64 so midstates carry raw tail bytes in memory.
  const sampleBuf = Buffer.alloc(snapshotSize, 0x61);
  const secretBuf = Buffer.from(tailSecret, 'utf8');
  if (snapshotSize > secretBuf.length + 1) {
    secretBuf.copy(sampleBuf, snapshotSize - secretBuf.length - 1);
  }
  sampleBuf[sampleBuf.length - 1] = 0x0a;
  const linear = Sha256Incremental.create();
  linear.update(sampleBuf);
  const chunker = PrefixChunkAccumulator.create(PREFIX_CHUNK_SIZE);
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
    await flushPersistedTranscriptIndexMaintenanceForTest();
    resetPersistedTranscriptIndexCacheConfigForTest();
    delete process.env['QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE'];
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('losslessly round-trips TranscriptIndex and prefixSha256 while omitting raw midstate tail bytes', () => {
    const filePath = path.join(tmpDir, 'session.jsonl');
    const tailSecret = 'SECRET_TAIL_FRAGMENT_XYZ_987654321';
    const index = makeSampleIndex(filePath, { snapshotSize: 4111 });
    const inc = makeSampleIncrementalState(index.snapshotSize, tailSecret);
    const tail = inc.linearMidstate?.tail;
    expect(tail).toBeDefined();
    expect(tail!.length).toBe(4111 % 64);
    expect(tail!.length).toBeGreaterThan(0);

    const serialized = serializePersistedTranscriptIndex(index, inc, 24576);
    // Derive needles directly from the exact exported midstate tail bytes so
    // any re-introduced tail persistence (under any key/encoding) fails this test.
    const tailBuf = Buffer.from(tail!);
    const tailUtf8 = tailBuf.toString('utf8').trimEnd();
    expect(tailUtf8.length).toBeGreaterThanOrEqual(8);
    expect(serialized).not.toContain(tailUtf8);
    expect(serialized).not.toContain(tailBuf.toString('hex'));
    expect(serialized).not.toContain(tailBuf.toString('base64'));
    expect(serialized).not.toContain(tailBuf.join(','));
    expect(serialized).not.toContain('"lm"');
    expect(serialized).not.toContain('"tm"');
    expect(serialized).not.toContain('tailMidstate');

    // Structurally enforce the persisted incremental-state key allowlist so no
    // raw tail bytes can be smuggled under a new key or encoding (R1-6).
    // One-way chunk hashes (`cs`, `cr`, `fch`) carry zero raw transcript bytes.
    const parsedBody = JSON.parse(serialized.trimEnd().split('\n')[1]!) as {
      inc?: Record<string, unknown>;
    };
    expect(parsedBody.inc).toBeDefined();
    for (const key of Object.keys(parsedBody.inc!)) {
      expect([
        'sha',
        'cs',
        'cr',
        'fch',
        'nl',
        'leb',
        'frt',
        'rst',
        'ee',
        'bpr',
      ]).toContain(key);
    }

    const hydrated = parsePersistedTranscriptIndex(serialized, filePath);
    expect(hydrated).toBeDefined();
    expect(hydrated!.index).toEqual(index);
    const { linearMidstate: _lm, chunkState, ...expectedInc } = inc;
    expect(hydrated!.incrementalState).toEqual({
      ...expectedInc,
      chunkDigest: {
        chunkSize: chunkState!.chunkSize,
        totalLength: chunkState!.totalLength,
        fullChunkHashes: chunkState!.fullChunkHashes,
        chunkRoot: chunkState!.chunkRoot,
      },
    });

    // Also verify unavailable executionEngine round-trips losslessly (D4).
    const unverifiedIdx = makeSampleIndex(filePath, {
      snapshotSize: 4111,
      executionEngine: {
        sessionId: '11111111-1111-4111-8111-111111111111',
        snapshot: {
          filePath,
          dev: index.fileIdentity.dev,
          ino: index.fileIdentity.ino,
          size: 4111,
          lastUpdated: index.lastUpdated,
        },
        status: 'unavailable',
        reason: 'missing_header',
      },
    });
    const hydratedUnverified = parsePersistedTranscriptIndex(
      serializePersistedTranscriptIndex(unverifiedIdx, undefined, 16384),
      filePath,
    );
    expect(hydratedUnverified?.index).toEqual(unverifiedIdx);

    // Out-of-domain enum values must fail closed instead of coercing to a
    // valid code (D2).
    const badEnumIdx = makeSampleIndex(filePath, { snapshotSize: 4111 });
    badEnumIdx.physicalRecords = [
      {
        uuid: 'u1',
        parentUuid: null,
        type: 'unknown_future_record_type' as unknown as 'user',
      },
    ];
    expect(() =>
      serializePersistedTranscriptIndex(badEnumIdx, undefined, 16384),
    ).toThrow(/Unknown persisted record type/);
  });

  it('rejects valid-type enum tampering via payload SHA-256 and rejects structural corruption even with a recomputed valid SHA-256', () => {
    const filePath = path.join(tmpDir, 'session.jsonl');
    const index = makeSampleIndex(filePath);
    const inc = makeSampleIncrementalState(index.snapshotSize);
    const validRaw = serializePersistedTranscriptIndex(index, inc, 16384);
    const [headerLine, bodyLine] = validRaw.trimEnd().split('\n');

    expect(
      parsePersistedTranscriptIndex('{not-json', filePath),
    ).toBeUndefined();
    expect(
      parsePersistedTranscriptIndex(validRaw, `${filePath}.other`),
    ).toBeUndefined();

    // Flip a valid enum value in navigationTurns (`kind` 0 -> 1) without
    // updating sha256: envelope integrity must reject before parsing.
    const bodyMutated = JSON.parse(bodyLine!) as Record<string, unknown>;
    const nav = bodyMutated['nav'] as unknown[][];
    expect(nav[0]![2]).toBe(0);
    nav[0]![2] = 1;
    const mutatedRaw = `${headerLine}\n${JSON.stringify(bodyMutated)}\n`;
    expect(parsePersistedTranscriptIndex(mutatedRaw, filePath)).toBeUndefined();

    // Helper that re-signs a mutated body with a valid envelope SHA-256 so the
    // digest check passes and parsePersistedTranscriptIndexBody's structural
    // guards are directly exercised.
    const reSign = (
      mutate: (body: Record<string, unknown>) => void,
    ): string => {
      const h = JSON.parse(headerLine!) as Record<string, unknown>;
      const b = JSON.parse(bodyLine!) as Record<string, unknown>;
      mutate(b);
      const bodyStr = JSON.stringify(b);
      const canonicalHeader = JSON.stringify({
        v: h['v'],
        fp: h['fp'],
        id: h['id'],
        sz: h['sz'],
        lu: h['lu'],
        est: h['est'],
      });
      h['sha256'] = crypto
        .createHash('sha256')
        .update(canonicalHeader, 'utf8')
        .update('\n', 'utf8')
        .update(bodyStr, 'utf8')
        .digest('hex');
      return `${JSON.stringify(h)}\n${bodyStr}\n`;
    };

    // Positive control: unmutated re-signed payload must pass envelope SHA-256
    // and parse cleanly, proving subsequent rejections fire structural guards (R1-5).
    expect(
      parsePersistedTranscriptIndex(
        reSign(() => {}),
        filePath,
      ),
    ).toBeDefined();

    // Out-of-bounds segment past snapshotSize.
    expect(
      parsePersistedTranscriptIndex(
        reSign((b) => {
          const by = b['by'] as unknown[][];
          (by[0]![4] as number[])[0] = index.snapshotSize;
        }),
        filePath,
      ),
    ).toBeUndefined();

    // Dangling leafUuid.
    expect(
      parsePersistedTranscriptIndex(
        reSign((b) => {
          b['leaf'] = 'dangling-leaf-uuid';
        }),
        filePath,
      ),
    ).toBeUndefined();

    // Dangling firstRecordUuid.
    expect(
      parsePersistedTranscriptIndex(
        reSign((b) => {
          b['first'] = 'dangling-first-uuid';
        }),
        filePath,
      ),
    ).toBeUndefined();

    // Unknown flag bit outside VALID_PERSISTED_UUID_FLAGS_MASK, including >= 2**32
    // values that JS 32-bit bitwise operations would otherwise truncate to 0/1.
    for (const badFlags of [
      VALID_PERSISTED_UUID_FLAGS_MASK + 1,
      2 ** 32,
      2 ** 32 + 1,
    ]) {
      expect(
        parsePersistedTranscriptIndex(
          reSign((b) => {
            const by = b['by'] as unknown[][];
            by[0]![3] = badFlags;
          }),
          filePath,
        ),
      ).toBeUndefined();
    }

    // Wrong version in header.
    const wrongVersion = JSON.parse(headerLine!) as Record<string, unknown>;
    wrongVersion['v'] = PERSISTED_INDEX_CACHE_VERSION + 1;
    expect(
      parsePersistedTranscriptIndex(
        `${JSON.stringify(wrongVersion)}\n${bodyLine}\n`,
        filePath,
      ),
    ).toBeUndefined();

    // Tampered header sha256.
    const badHash = JSON.parse(headerLine!) as Record<string, unknown>;
    badHash['sha256'] = '0'.repeat(64);
    expect(
      parsePersistedTranscriptIndex(
        `${JSON.stringify(badHash)}\n${bodyLine}\n`,
        filePath,
      ),
    ).toBeUndefined();
  });

  it('serializes concurrent monotonic writes via per-target lock and still allows real truncation', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'session.jsonl');
    const s1 = await createBackingFile(filePath, 4111);
    const idx1 = makeSampleIndex(filePath, {
      fileIdentity: { dev: s1.dev, ino: s1.ino },
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
    });
    const inc1 = makeSampleIncrementalState(s1.size);

    // Pause writer 1 right after writing its temp file while writer 2 appends
    // to the live file and publishes S2 > S1.
    let releaseOlder!: () => void;
    const olderPaused = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    let olderAtBarrier!: () => void;
    const reachedBarrier = new Promise<void>((resolve) => {
      olderAtBarrier = resolve;
    });
    setPersistedTranscriptIndexBeforePublishLockHookForTest(
      async (_fp, size) => {
        if (size === s1.size) {
          olderAtBarrier();
          await olderPaused;
        }
      },
    );

    const writeOlder = writePersistedTranscriptIndex({
      runtimeBaseDir,
      index: idx1,
      incrementalState: inc1,
      estimatedIndexBytes: 20000,
    });
    await reachedBarrier;

    // Grow file on disk (same inode) and publish S2.
    await fs.appendFile(filePath, Buffer.alloc(4096, 0x62));
    const st2 = await fs.stat(filePath);
    const idx2 = makeSampleIndex(filePath, {
      fileIdentity: { dev: st2.dev, ino: st2.ino },
      snapshotSize: st2.size,
      lastUpdated: new Date(st2.mtimeMs).toISOString(),
    });
    const inc2 = makeSampleIncrementalState(st2.size);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx2,
        incrementalState: inc2,
        estimatedIndexBytes: 24000,
      }),
    ).toBe(true);

    // Resume older writer: lock + live stat must reject overwriting S2 with S1.
    releaseOlder();
    expect(await writeOlder).toBe(false);
    const persisted = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
      fileIdentity: idx2.fileIdentity,
      snapshotSize: idx2.snapshotSize,
      lastUpdated: idx2.lastUpdated,
    });
    expect(persisted.kind).toBe('exact');
    if (persisted.kind === 'exact') {
      expect(persisted.hydrated.index.snapshotSize).toBe(st2.size);
    }

    // Real truncation on disk below S2 must allow S1 to replace the unreachable S2.
    setPersistedTranscriptIndexBeforePublishLockHookForTest(undefined);
    await fs.truncate(filePath, s1.size);
    const stTrunc = await fs.stat(filePath);
    const idxTrunc = makeSampleIndex(filePath, {
      fileIdentity: { dev: stTrunc.dev, ino: stTrunc.ino },
      snapshotSize: stTrunc.size,
      lastUpdated: new Date(stTrunc.mtimeMs).toISOString(),
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxTrunc,
        incrementalState: inc1,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    const afterTrunc = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
      fileIdentity: idxTrunc.fileIdentity,
      snapshotSize: idxTrunc.snapshotSize,
      lastUpdated: idxTrunc.lastUpdated,
    });
    expect(afterTrunc.kind).toBe('exact');
    if (afterTrunc.kind === 'exact') {
      expect(afterTrunc.hydrated.index.snapshotSize).toBe(stTrunc.size);
    }
  });

  it('refuses stale older publish after an equal-length same-inode rewrite with newer mtime', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'equal-len.jsonl');
    const s1 = await createBackingFile(filePath, 4111, 'ORIGINAL_TAIL_1111');
    const idxOld = makeSampleIndex(filePath, {
      fileIdentity: { dev: s1.dev, ino: s1.ino },
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
    });

    let releaseOlder!: () => void;
    const olderPaused = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    let olderAtBarrier!: () => void;
    const reachedBarrier = new Promise<void>((resolve) => {
      olderAtBarrier = resolve;
    });
    setPersistedTranscriptIndexBeforePublishLockHookForTest(
      async (_fp, size) => {
        if (size === s1.size && !releaseOlderCalled) {
          releaseOlderCalled = true;
          olderAtBarrier();
          await olderPaused;
        }
      },
    );
    let releaseOlderCalled = false;

    const writeOlder = writePersistedTranscriptIndex({
      runtimeBaseDir,
      index: idxOld,
      estimatedIndexBytes: 20000,
    });
    await reachedBarrier;

    // Equal-length in-place rewrite on the same inode with a newer mtime.
    const s2 = await createBackingFile(filePath, 4111, 'MODIFIED_TAIL_2222');
    const newerDate = new Date(Date.parse(s1.lastUpdated) + 5000);
    await fs.utimes(filePath, newerDate, newerDate);
    const st2 = await fs.stat(filePath);
    const newerIso = new Date(st2.mtimeMs).toISOString();
    expect(st2.ino).toBe(s1.ino);
    expect(st2.size).toBe(s1.size);
    expect(newerIso).not.toBe(s1.lastUpdated);

    const idxNew = makeSampleIndex(filePath, {
      fileIdentity: { dev: st2.dev, ino: st2.ino },
      snapshotSize: st2.size,
      lastUpdated: newerIso,
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxNew,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);

    // Older writer resumes: equal size with stale lastUpdated must be rejected.
    releaseOlder();
    expect(await writeOlder).toBe(false);
    const persisted = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
      fileIdentity: idxNew.fileIdentity,
      snapshotSize: idxNew.snapshotSize,
      lastUpdated: idxNew.lastUpdated,
    });
    expect(persisted.kind).toBe('exact');
    if (persisted.kind === 'exact') {
      expect(persisted.hydrated.index.lastUpdated).toBe(newerIso);
    }
    void s2;
  });

  it('never reclaims an aged publish lock owned by a live process and bounds retry on unlinkable stale locks', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'live-lock.jsonl');
    const s = await createBackingFile(filePath, 4111);
    const idx = makeSampleIndex(filePath, {
      fileIdentity: { dev: s.dev, ino: s.ino },
      snapshotSize: s.size,
      lastUpdated: s.lastUpdated,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });
    const targetPath = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      filePath,
    );
    const lockPath = `${targetPath}.lock`;

    // Lock owned by this live process, artificially aged > 10 minutes.
    await fs.writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, procStart: null, pidNs: null, host: os.hostname() })}\n`,
      'utf8',
    );
    const longAgo = new Date(Date.now() - 10 * 60 * 1000);
    await fs.utimes(lockPath, longAgo, longAgo);

    const t0 = Date.now();
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);
    // Bounded by LOCK_ACQUIRE_TIMEOUT_MS (250 ms) — never hangs.
    expect(Date.now() - t0).toBeLessThan(2000);
    // Live owner's lock must still exist untouched.
    expect((await fs.stat(lockPath)).isFile()).toBe(true);

    // Prune triggered by another session must also spare the live owner's aged lock.
    const otherFile = path.join(tmpDir, 'other-prune.jsonl');
    const so = await createBackingFile(otherFile, 4111);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: makeSampleIndex(otherFile, {
          fileIdentity: { dev: so.dev, ino: so.ino },
          snapshotSize: so.size,
          lastUpdated: so.lastUpdated,
        }),
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await flushPersistedTranscriptIndexMaintenanceForTest();
    expect((await fs.stat(lockPath)).isFile()).toBe(true);

    // Replace with a provably dead PID (aged > grace window): reclaimed cleanly.
    await fs.writeFile(
      lockPath,
      `${JSON.stringify({ pid: 99999999, procStart: null, pidNs: null, host: os.hostname() })}\n`,
      'utf8',
    );
    await fs.utimes(lockPath, longAgo, longAgo);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
  });

  it('rejects header-only est corruption via envelope SHA-256 instead of returning budget_exceeded', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'corrupt-est.jsonl');
    const s = await createBackingFile(filePath, 4111);
    const idx = makeSampleIndex(filePath, {
      fileIdentity: { dev: s.dev, ino: s.ino },
      snapshotSize: s.size,
      lastUpdated: s.lastUpdated,
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);

    const cacheFile = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      filePath,
    );
    const [headerLine, bodyLine] = (await fs.readFile(cacheFile, 'utf8'))
      .trimEnd()
      .split('\n');
    const corruptedHeader = JSON.parse(headerLine!) as Record<string, unknown>;
    corruptedHeader['est'] = 999_999_999;
    await fs.writeFile(
      cacheFile,
      `${JSON.stringify(corruptedHeader)}\n${bodyLine}\n`,
      'utf8',
    );

    const result = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
      fileIdentity: idx.fileIdentity,
      snapshotSize: idx.snapshotSize,
      lastUpdated: idx.lastUpdated,
      heapBudget: {
        maxIndexBuildBytes: 64 * 1024,
        maxHeapGrowthBytes: 64 * 1024,
        transientHeapPressure: true,
      },
    });
    expect(result).toEqual({ kind: 'miss' });
  });

  it('rejects a v4 persisted index cache whose entry predates the total-only candidate rule', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'session.jsonl');
    const s1 = await createBackingFile(filePath, 4111);
    const idx = makeSampleIndex(filePath, {
      fileIdentity: { dev: s1.dev, ino: s1.ino },
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    const cachePath = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      filePath,
    );
    const raw = await fs.readFile(cachePath, 'utf8');
    const newline = raw.indexOf('\n');
    const header = JSON.parse(raw.slice(0, newline)) as Record<string, unknown>;
    header['v'] = 4;
    await fs.writeFile(
      cachePath,
      `${JSON.stringify(header)}${raw.slice(newline)}`,
    );

    const result = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
      fileIdentity: idx.fileIdentity,
      snapshotSize: idx.snapshotSize,
      lastUpdated: idx.lastUpdated,
    });
    expect(result).toEqual({ kind: 'miss' });
  });

  it('short-circuits body decode via header peek when in-memory prefix is already equal or newer', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'session.jsonl');
    const s1 = await createBackingFile(filePath, 4111);
    const idx = makeSampleIndex(filePath, {
      fileIdentity: { dev: s1.dev, ino: s1.ino },
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
    });
    const inc = makeSampleIncrementalState(s1.size);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        incrementalState: inc,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);

    let bodyDecodes = 0;
    setPersistedTranscriptIndexBodyDecodeHookForTest(() => {
      bodyDecodes += 1;
    });

    // Same-process append where in-memory base already covers s1.size: header
    // peek sees sz === minPrefixSize and must NOT decode the body.
    const sameBase = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
      fileIdentity: idx.fileIdentity,
      snapshotSize: s1.size + 350,
      lastUpdated: '2026-12-07T02:00:00.000Z',
      minPrefixSize: s1.size,
    });
    expect(sameBase.kind).toBe('miss');
    expect(bodyDecodes).toBe(0);

    // Without an in-memory base (cross-process append), header peek allows
    // decoding the strictly better disk prefix once.
    const xprocPrefix = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
      fileIdentity: idx.fileIdentity,
      snapshotSize: s1.size + 350,
      lastUpdated: '2026-12-07T02:00:00.000Z',
    });
    expect(xprocPrefix.kind).toBe('prefix');
    expect(bodyDecodes).toBe(1);
  });

  it('enforces heapBudget before decoding body JSON', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'session.jsonl');
    const s1 = await createBackingFile(filePath, 4111);
    const idx = makeSampleIndex(filePath, {
      fileIdentity: { dev: s1.dev, ino: s1.ino },
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        estimatedIndexBytes: 256 * 1024,
      }),
    ).toBe(true);

    let bodyDecodes = 0;
    setPersistedTranscriptIndexBodyDecodeHookForTest(() => {
      bodyDecodes += 1;
    });

    const denied = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
      fileIdentity: idx.fileIdentity,
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
      heapBudget: {
        maxIndexBuildBytes: 64 * 1024,
        maxHeapGrowthBytes: 64 * 1024,
        transientHeapPressure: true,
      },
    });
    expect(denied).toEqual({
      kind: 'budget_exceeded',
      measuredBytes: 256 * 1024,
      limitBytes: 64 * 1024,
      retryable: true,
    });
    expect(bodyDecodes).toBe(0);
  });

  it('keeps notification replay task IDs and navigation times when hydrating an index', () => {
    const filePath = path.join(tmpDir, 'session.jsonl');
    const index = makeSampleIndex(filePath);
    index.byUuid.set('u1', {
      ...index.byUuid.get('u1')!,
      subtype: 'notification',
      backgroundNotificationReplayTaskId: 'pending-task',
      navigationTimestamp: '2026-12-07T00:00:00.000Z',
    });
    index.physicalRecords[0]!.subtype = 'notification';

    const hydrated = parsePersistedTranscriptIndex(
      serializePersistedTranscriptIndex(index),
      filePath,
    );
    expect(hydrated?.index.byUuid.get('u1')).toMatchObject({
      backgroundNotificationReplayTaskId: 'pending-task',
      navigationTimestamp: '2026-12-07T00:00:00.000Z',
    });
  });

  it('prunes oldest cache files when maxFiles is exceeded and cleans stale temp, lock, and legacy files', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 2,
      maxTotalBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });
    const staleTmp = path.join(cacheDir, '.tmp-stale-1234');
    const staleLock = path.join(
      cacheDir,
      `dead.v${PERSISTED_INDEX_CACHE_VERSION}.json.lock`,
    );
    const legacyV2 = path.join(cacheDir, 'dead.v2.json');
    const legacyV0 = path.join(cacheDir, 'dead.v0.json');
    const future = path.join(
      cacheDir,
      `future.v${PERSISTED_INDEX_CACHE_VERSION + 1}.json`,
    );
    await fs.writeFile(staleTmp, 'partial', 'utf8');
    await fs.writeFile(staleLock, '99999\n', 'utf8');
    await fs.writeFile(legacyV2, '{}', 'utf8');
    await fs.writeFile(legacyV0, '{}', 'utf8');
    await fs.writeFile(future, '{}', 'utf8');
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    await fs.utimes(staleTmp, oldTime, oldTime);
    await fs.utimes(staleLock, oldTime, oldTime);

    const files = ['a.jsonl', 'b.jsonl', 'c.jsonl'].map((f) =>
      path.join(tmpDir, f),
    );
    const writtenIndices: PersistedTranscriptIndex[] = [];
    for (let i = 0; i < files.length; i++) {
      const s = await createBackingFile(files[i]!, 4111);
      const idx = makeSampleIndex(files[i]!, {
        fileIdentity: { dev: s.dev, ino: s.ino },
        snapshotSize: s.size,
        lastUpdated: s.lastUpdated,
      });
      writtenIndices.push(idx);
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: idx,
          estimatedIndexBytes: 20000,
        }),
      ).toBe(true);
      const cacheFile = persistedTranscriptIndexCachePath(
        runtimeBaseDir,
        files[i]!,
      );
      const t = new Date(Date.now() - (files.length - i) * 5000);
      await fs.utimes(cacheFile, t, t);
      await flushPersistedTranscriptIndexMaintenanceForTest();
    }

    const remaining = (await fs.readdir(cacheDir)).filter((n) =>
      n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`),
    );
    expect(remaining).toHaveLength(2);
    await expect(fs.stat(staleTmp)).rejects.toThrow();
    await expect(fs.stat(staleLock)).rejects.toThrow();
    await expect(fs.stat(legacyV2)).rejects.toThrow();
    await expect(fs.stat(legacyV0)).rejects.toThrow();
    expect((await fs.stat(future)).isFile()).toBe(true);
    expect(
      await lookupPersistedTranscriptIndex({
        runtimeBaseDir,
        filePath: files[0]!,
        fileIdentity: writtenIndices[0]!.fileIdentity,
        snapshotSize: writtenIndices[0]!.snapshotSize,
        lastUpdated: writtenIndices[0]!.lastUpdated,
      }),
    ).toEqual({ kind: 'miss' });
    expect(
      (
        await lookupPersistedTranscriptIndex({
          runtimeBaseDir,
          filePath: files[2]!,
          fileIdentity: writtenIndices[2]!.fileIdentity,
          snapshotSize: writtenIndices[2]!.snapshotSize,
          lastUpdated: writtenIndices[2]!.lastUpdated,
        })
      ).kind,
    ).toBe('exact');
  });

  it('refuses symlinked cache directories and symlinked cache files on both read and write', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'session.jsonl');
    const s = await createBackingFile(filePath, 4111);
    const idx = makeSampleIndex(filePath, {
      fileIdentity: { dev: s.dev, ino: s.ino },
      snapshotSize: s.size,
      lastUpdated: s.lastUpdated,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });

    const decoy = path.join(tmpDir, 'decoy.json');
    await fs.writeFile(
      decoy,
      serializePersistedTranscriptIndex(idx, undefined, 20000),
      'utf8',
    );
    const targetCachePath = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      filePath,
    );
    await fs.symlink(decoy, targetCachePath);

    expect(
      await lookupPersistedTranscriptIndex({
        runtimeBaseDir,
        filePath,
        fileIdentity: idx.fileIdentity,
        snapshotSize: idx.snapshotSize,
        lastUpdated: idx.lastUpdated,
      }),
    ).toEqual({ kind: 'miss' });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);

    const altRuntime = path.join(tmpDir, 'alt-runtime');
    const outsideTarget = path.join(tmpDir, 'outside-cache');
    await fs.mkdir(altRuntime, { recursive: true });
    await fs.mkdir(path.join(outsideTarget, 'transcript-index'), {
      recursive: true,
    });
    const outsideCacheFile = path.join(
      outsideTarget,
      'transcript-index',
      path.basename(targetCachePath),
    );
    await fs.writeFile(
      outsideCacheFile,
      serializePersistedTranscriptIndex(idx, undefined, 20000),
      'utf8',
    );
    await fs.symlink(outsideTarget, path.join(altRuntime, 'cache'));
    // Production read path must refuse symlinked parent `cache/` even when a
    // valid cache file sits inside the symlink target.
    expect(
      await lookupPersistedTranscriptIndex({
        runtimeBaseDir: altRuntime,
        filePath,
        fileIdentity: idx.fileIdentity,
        snapshotSize: idx.snapshotSize,
        lastUpdated: idx.lastUpdated,
      }),
    ).toEqual({ kind: 'miss' });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir: altRuntime,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);
  });

  it('enforces mutual exclusion inside the publish lock, cleans up failed lock writes, and fails fast on a directory at lockPath', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'lock-mutex.jsonl');
    const s = await createBackingFile(filePath, 4111);
    const idx = makeSampleIndex(filePath, {
      fileIdentity: { dev: s.dev, ino: s.ino },
      snapshotSize: s.size,
      lastUpdated: s.lastUpdated,
    });

    // 1. Mutual exclusion inside the critical section (R1-4): writer 1 holds
    // the lock inside insidePublishLockHookForTest while writer 2 starts.
    let activeInCriticalSection = 0;
    let maxConcurrentInCriticalSection = 0;
    let releaseFirst!: () => void;
    const firstPaused = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let callNum = 0;
    setPersistedTranscriptIndexInsidePublishLockHookForTest(async () => {
      callNum += 1;
      activeInCriticalSection += 1;
      maxConcurrentInCriticalSection = Math.max(
        maxConcurrentInCriticalSection,
        activeInCriticalSection,
      );
      if (callNum === 1) {
        firstEntered();
        await firstPaused;
      }
      activeInCriticalSection -= 1;
    });

    const w1 = writePersistedTranscriptIndex({
      runtimeBaseDir,
      index: idx,
      estimatedIndexBytes: 20000,
    });
    await enteredPromise;
    const w2 = writePersistedTranscriptIndex({
      runtimeBaseDir,
      index: idx,
      estimatedIndexBytes: 20000,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(maxConcurrentInCriticalSection).toBe(1);
    releaseFirst();
    await Promise.all([w1, w2]);
    expect(maxConcurrentInCriticalSection).toBe(1);
    setPersistedTranscriptIndexInsidePublishLockHookForTest(undefined);

    // 2. Failure after O_EXCL create cleans up the fresh lock immediately (R1-7).
    const file2 = path.join(tmpDir, 'lock-write-fail.jsonl');
    const s2 = await createBackingFile(file2, 4111);
    const idx2 = makeSampleIndex(file2, {
      fileIdentity: { dev: s2.dev, ino: s2.ino },
      snapshotSize: s2.size,
      lastUpdated: s2.lastUpdated,
    });
    let failOnce = true;
    setPersistedTranscriptIndexLockWriteHookForTest(() => {
      if (failOnce) {
        failOnce = false;
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx2,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);
    // Failure after O_EXCL create of the temp lock cleans up `.tmp-lock-*`
    // immediately via `finally` (R2-8).
    const cacheDir2 = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    const leftoverTempLocks = (await fs.readdir(cacheDir2)).filter((name) =>
      name.startsWith('.tmp-lock-'),
    );
    expect(leftoverTempLocks).toEqual([]);
    const retryStart = Date.now();
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx2,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    expect(Date.now() - retryStart).toBeLessThan(200);
    setPersistedTranscriptIndexLockWriteHookForTest(undefined);

    // 3. Directory planted at <cacheFile>.lock settles fast without spinning (R1-1).
    const file3 = path.join(tmpDir, 'lock-dir-trap.jsonl');
    const s3 = await createBackingFile(file3, 4111);
    const idx3 = makeSampleIndex(file3, {
      fileIdentity: { dev: s3.dev, ino: s3.ino },
      snapshotSize: s3.size,
      lastUpdated: s3.lastUpdated,
    });
    const lock3 = `${persistedTranscriptIndexCachePath(runtimeBaseDir, file3)}.lock`;
    await fs.mkdir(lock3, { recursive: true });
    const oldTime = new Date(Date.now() - 60_000);
    await fs.utimes(lock3, oldTime, oldTime);
    const dirStart = Date.now();
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx3,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);
    expect(Date.now() - dirStart).toBeLessThan(250);

    // 4. Paused creator before owner write never exposes an empty lock at lockPath:
    // writer A pauses inside lockWriteHook while writer B acquires and holds the
    // live lock; resuming A must not enter the critical section concurrently.
    const file4 = path.join(tmpDir, 'lock-pause-before-link.jsonl');
    const s4 = await createBackingFile(file4, 4111);
    const idx4 = makeSampleIndex(file4, {
      fileIdentity: { dev: s4.dev, ino: s4.ino },
      snapshotSize: s4.size,
      lastUpdated: s4.lastUpdated,
    });
    const lock4 = `${persistedTranscriptIndexCachePath(runtimeBaseDir, file4)}.lock`;
    let releasePauseA!: () => void;
    const pauseA = new Promise<void>((resolve) => {
      releasePauseA = resolve;
    });
    let aPausedAtWrite!: () => void;
    const aPausedPromise = new Promise<void>((resolve) => {
      aPausedAtWrite = resolve;
    });
    let pauseFirstCreator = true;
    setPersistedTranscriptIndexLockWriteHookForTest(async () => {
      if (pauseFirstCreator) {
        pauseFirstCreator = false;
        aPausedAtWrite();
        await pauseA;
      }
    });

    let active4 = 0;
    let maxActive4 = 0;
    let releaseB!: () => void;
    const pauseB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let bInside!: () => void;
    const bInsidePromise = new Promise<void>((resolve) => {
      bInside = resolve;
    });
    let firstInside4 = true;
    setPersistedTranscriptIndexInsidePublishLockHookForTest(async () => {
      active4 += 1;
      maxActive4 = Math.max(maxActive4, active4);
      if (firstInside4) {
        firstInside4 = false;
        bInside();
        await pauseB;
      }
      active4 -= 1;
    });

    const writerA = writePersistedTranscriptIndex({
      runtimeBaseDir,
      index: idx4,
      estimatedIndexBytes: 20000,
    });
    await aPausedPromise;
    // lockPath must NOT exist yet while A is paused before linking its temp file.
    await expect(fs.stat(lock4)).rejects.toThrow();

    const writerB = writePersistedTranscriptIndex({
      runtimeBaseDir,
      index: idx4,
      estimatedIndexBytes: 20000,
    });
    await bInsidePromise;
    releasePauseA();
    await new Promise((r) => setTimeout(r, 40));
    expect(maxActive4).toBe(1);
    releaseB();
    await Promise.all([writerA, writerB]);
    expect(maxActive4).toBe(1);
    setPersistedTranscriptIndexLockWriteHookForTest(undefined);
    setPersistedTranscriptIndexInsidePublishLockHookForTest(undefined);

    // 5. Concurrent reclaim of a dead lock is serialized by a per-owner reclaim
    // guard, and 4 consecutive crashed reclaimers recover cleanly in one pass.
    const file5 = path.join(tmpDir, 'lock-dead-reclaim.jsonl');
    const s5 = await createBackingFile(file5, 4111);
    const idx5 = makeSampleIndex(file5, {
      fileIdentity: { dev: s5.dev, ino: s5.ino },
      snapshotSize: s5.size,
      lastUpdated: s5.lastUpdated,
    });
    const lock5 = `${persistedTranscriptIndexCachePath(runtimeBaseDir, file5)}.lock`;
    const makeDeadPayload = (ownerId: string) =>
      `${JSON.stringify({ ownerId, pid: 99999999, procStart: null, pidNs: null, host: os.hostname() })}\n`;
    await fs.writeFile(lock5, makeDeadPayload('dead-root'), 'utf8');
    await fs.utimes(lock5, oldTime, oldTime);
    // Plant 4 consecutive dead reclaim guards (exceeding the former 3-hop cap).
    const deadGuards = [
      `${lock5}.reclaim.dead-root`,
      `${lock5}.reclaim.dead-root.reclaimer-1`,
      `${lock5}.reclaim.dead-root.reclaimer-2`,
      `${lock5}.reclaim.dead-root.reclaimer-3`,
    ];
    const guardOwners = [
      'reclaimer-1',
      'reclaimer-2',
      'reclaimer-3',
      'reclaimer-4',
    ];
    for (let i = 0; i < deadGuards.length; i++) {
      await fs.writeFile(
        deadGuards[i]!,
        makeDeadPayload(guardOwners[i]!),
        'utf8',
      );
      await fs.utimes(deadGuards[i]!, oldTime, oldTime);
    }

    let active5 = 0;
    let maxActive5 = 0;
    setPersistedTranscriptIndexInsidePublishLockHookForTest(async () => {
      active5 += 1;
      maxActive5 = Math.max(maxActive5, active5);
      await new Promise((r) => setTimeout(r, 40));
      active5 -= 1;
    });
    const [r5a, r5b] = await Promise.all([
      writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx5,
        estimatedIndexBytes: 20000,
      }),
      writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx5,
        estimatedIndexBytes: 20000,
      }),
    ]);
    expect(r5a || r5b).toBe(true);
    expect(maxActive5).toBe(1);
    for (const g of deadGuards) {
      await expect(fs.stat(g)).rejects.toThrow();
    }
    setPersistedTranscriptIndexInsidePublishLockHookForTest(undefined);

    // 6. Real same-inode reuse: a slow reclaimer entering the guard must
    // re-read ownerId & liveness and refuse to unlink a live owner's lock even
    // when the OS inode matches the stale lock's inode.
    const lock6 = path.join(
      persistedTranscriptIndexCacheDir(runtimeBaseDir),
      `inode-reuse.v${PERSISTED_INDEX_CACHE_VERSION}.json.lock`,
    );
    const dead6Raw = makeDeadPayload('dead-old').trim();
    await fs.writeFile(lock6, `${dead6Raw}\n`, 'utf8');
    await fs.utimes(lock6, oldTime, oldTime);
    const staleStat6 = await fs.lstat(lock6);
    // Overwrite in place so the live owner occupies the EXACT same OS inode.
    const live6Payload = `${JSON.stringify({ ownerId: 'live-new', pid: process.pid, procStart: null, pidNs: null, host: os.hostname() })}\n`;
    await fs.writeFile(lock6, live6Payload, 'utf8');
    await fs.utimes(lock6, oldTime, oldTime);
    expect((await fs.lstat(lock6)).ino).toBe(staleStat6.ino);
    expect(
      await tryReclaimPublishLockForTest(
        lock6,
        staleStat6,
        {
          reclaimable: true,
          inspected: true,
          owner: {
            ownerId: 'dead-old',
            pid: 99999999,
            procStart: null,
            pidNs: null,
            host: os.hostname(),
          },
          raw: dead6Raw,
        },
        Date.now() + 250,
      ),
    ).toBe('changed');
    expect(await fs.readFile(lock6, 'utf8')).toBe(live6Payload);

    // Same-inode reuse with a legacy lock lacking ownerId: re-checking liveness
    // inside the guard still refuses to unlink the live owner.
    const legacyDeadRaw = JSON.stringify({
      pid: 99999999,
      procStart: null,
      pidNs: null,
      host: os.hostname(),
    });
    await fs.writeFile(lock6, `${legacyDeadRaw}\n`, 'utf8');
    await fs.utimes(lock6, oldTime, oldTime);
    const legacyStaleStat = await fs.lstat(lock6);
    const legacyLivePayload = `${JSON.stringify({ pid: process.pid, procStart: null, pidNs: null, host: os.hostname() })}\n`;
    await fs.writeFile(lock6, legacyLivePayload, 'utf8');
    await fs.utimes(lock6, oldTime, oldTime);
    expect((await fs.lstat(lock6)).ino).toBe(legacyStaleStat.ino);
    expect(
      await tryReclaimPublishLockForTest(
        lock6,
        legacyStaleStat,
        {
          reclaimable: true,
          inspected: true,
          owner: {
            pid: 99999999,
            procStart: null,
            pidNs: null,
            host: os.hostname(),
          },
          raw: legacyDeadRaw,
        },
        Date.now() + 250,
      ),
    ).toBe('changed');
    expect(await fs.readFile(lock6, 'utf8')).toBe(legacyLivePayload);
    await fs.unlink(lock6);
  });

  it('honors QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE=1 and test disable switch on both write and read paths', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'session.jsonl');
    const s = await createBackingFile(filePath, 4111);
    const idx = makeSampleIndex(filePath, {
      fileIdentity: { dev: s.dev, ino: s.ino },
      snapshotSize: s.size,
      lastUpdated: s.lastUpdated,
    });

    // Seed a valid persisted entry with kill switch OFF.
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    expect(
      (
        await lookupPersistedTranscriptIndex({
          runtimeBaseDir,
          filePath,
          fileIdentity: idx.fileIdentity,
          snapshotSize: idx.snapshotSize,
          lastUpdated: idx.lastUpdated,
        })
      ).kind,
    ).toBe('exact');

    // Env kill switch disables BOTH reads and writes (R1-8).
    process.env['QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE'] = '1';
    expect(
      await lookupPersistedTranscriptIndex({
        runtimeBaseDir,
        filePath,
        fileIdentity: idx.fileIdentity,
        snapshotSize: idx.snapshotSize,
        lastUpdated: idx.lastUpdated,
      }),
    ).toEqual({ kind: 'miss' });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);

    // Test disable switch disables BOTH reads and writes.
    delete process.env['QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE'];
    setPersistedTranscriptIndexCacheDisabledForTest(true);
    expect(
      await lookupPersistedTranscriptIndex({
        runtimeBaseDir,
        filePath,
        fileIdentity: idx.fileIdentity,
        snapshotSize: idx.snapshotSize,
        lastUpdated: idx.lastUpdated,
      }),
    ).toEqual({ kind: 'miss' });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);

    // Clearing the switch restores exact hits on the seeded entry.
    setPersistedTranscriptIndexCacheDisabledForTest(false);
    expect(
      (
        await lookupPersistedTranscriptIndex({
          runtimeBaseDir,
          filePath,
          fileIdentity: idx.fileIdentity,
          snapshotSize: idx.snapshotSize,
          lastUpdated: idx.lastUpdated,
        })
      ).kind,
    ).toBe('exact');
  });

  it('recovers publish lock release after transient and sustained EMFILE without unlinking another owner', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);

    // 1. Single transient EMFILE during releasePublishLock retries inline and
    // removes the lock before returning, so follow-up writes succeed fast.
    const file1 = path.join(tmpDir, 'emfile-single.jsonl');
    const s1 = await createBackingFile(file1, 4111);
    const idx1 = makeSampleIndex(file1, {
      fileIdentity: { dev: s1.dev, ino: s1.ino },
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
    });
    const lock1 = `${persistedTranscriptIndexCachePath(runtimeBaseDir, file1)}.lock`;
    let singleFailuresRemaining = 1;
    let releaseReadCalls = 0;
    setPersistedTranscriptIndexReleaseReadHookForTest(() => {
      releaseReadCalls += 1;
      if (singleFailuresRemaining > 0) {
        singleFailuresRemaining -= 1;
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      }
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx1,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    expect(releaseReadCalls).toBe(2);
    await expect(fs.stat(lock1)).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.appendFile(file1, Buffer.alloc(1024, 0x62));
    const s1Grown = await fs.stat(file1);
    const idx1Grown = makeSampleIndex(file1, {
      fileIdentity: { dev: s1Grown.dev, ino: s1Grown.ino },
      snapshotSize: s1Grown.size,
      lastUpdated: new Date(s1Grown.mtimeMs).toISOString(),
    });
    const nextStart = Date.now();
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx1Grown,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    expect(Date.now() - nextStart).toBeLessThan(200);
    const hit1 = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath: file1,
      fileIdentity: idx1Grown.fileIdentity,
      snapshotSize: idx1Grown.snapshotSize,
      lastUpdated: idx1Grown.lastUpdated,
    });
    expect(hit1.kind).toBe('exact');
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);

    // 2. Sustained EMFILE across all inline + finally attempts records the
    // unreleased handle in pendingReleaseLocks; once EMFILE clears, the next
    // publish drains our own lock (ino + ownerId verified) and updates cache.
    const file2 = path.join(tmpDir, 'emfile-sustained.jsonl');
    const s2 = await createBackingFile(file2, 4111);
    const idx2 = makeSampleIndex(file2, {
      fileIdentity: { dev: s2.dev, ino: s2.ino },
      snapshotSize: s2.size,
      lastUpdated: s2.lastUpdated,
    });
    const lock2 = `${persistedTranscriptIndexCachePath(runtimeBaseDir, file2)}.lock`;
    let sustainedAttempts = 0;
    setPersistedTranscriptIndexReleaseReadHookForTest(() => {
      sustainedAttempts += 1;
      throw Object.assign(new Error('too many open files'), {
        code: 'EMFILE',
      });
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx2,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    // 4 inline attempts + 1 finally retry.
    expect(sustainedAttempts).toBe(5);
    await expect(fs.stat(lock2)).resolves.toBeDefined();

    // Clear EMFILE pressure and publish an appended snapshot.
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
    await fs.appendFile(file2, Buffer.alloc(1024, 0x63));
    const s2Grown = await fs.stat(file2);
    const idx2Grown = makeSampleIndex(file2, {
      fileIdentity: { dev: s2Grown.dev, ino: s2Grown.ino },
      snapshotSize: s2Grown.size,
      lastUpdated: new Date(s2Grown.mtimeMs).toISOString(),
    });
    const drainStart = Date.now();
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx2Grown,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    expect(Date.now() - drainStart).toBeLessThan(200);
    await expect(fs.stat(lock2)).rejects.toMatchObject({ code: 'ENOENT' });
    const hit2 = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath: file2,
      fileIdentity: idx2Grown.fileIdentity,
      snapshotSize: idx2Grown.snapshotSize,
      lastUpdated: idx2Grown.lastUpdated,
    });
    expect(hit2.kind).toBe('exact');

    // 3. Negative control: pending-release drain MUST verify ownerId even when
    // the inode matches, never unlinking a live lock owned by another holder.
    const file3 = path.join(tmpDir, 'emfile-negative-control.jsonl');
    const s3 = await createBackingFile(file3, 4111);
    const idx3 = makeSampleIndex(file3, {
      fileIdentity: { dev: s3.dev, ino: s3.ino },
      snapshotSize: s3.size,
      lastUpdated: s3.lastUpdated,
    });
    const lock3 = `${persistedTranscriptIndexCachePath(runtimeBaseDir, file3)}.lock`;
    setPersistedTranscriptIndexReleaseReadHookForTest(() => {
      throw Object.assign(new Error('too many open files'), {
        code: 'EMFILE',
      });
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx3,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);

    const beforeForeign = await fs.lstat(lock3);
    const foreignPayload = `${JSON.stringify({
      ownerId: 'foreign-live-owner-must-survive',
      pid: process.pid,
      procStart: null,
      pidNs: null,
      host: os.hostname(),
    })}\n`;
    // Overwrite in place while EMFILE hook still holds off background retry so
    // the exact same inode is preserved with a different ownerId.
    await fs.writeFile(lock3, foreignPayload, 'utf8');
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
    const afterForeign = await fs.lstat(lock3);
    expect(afterForeign.ino).toBe(beforeForeign.ino);

    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx3,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);
    expect(await fs.readFile(lock3, 'utf8')).toBe(foreignPayload);
    await fs.unlink(lock3);
  });

  it('serializes concurrent pending lock releases single-flight and drains via idle background retry (P2-1 & P2-3)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);

    // === P2-1: Concurrent target + cross-target drains share one single-flight release ===
    const fileA = path.join(tmpDir, 'single-flight-a.jsonl');
    const fileB = path.join(tmpDir, 'single-flight-b.jsonl');
    const sA1 = await createBackingFile(fileA, 4111);
    const sB1 = await createBackingFile(fileB, 4111);
    const idxA1 = makeSampleIndex(fileA, {
      fileIdentity: { dev: sA1.dev, ino: sA1.ino },
      snapshotSize: sA1.size,
      lastUpdated: sA1.lastUpdated,
    });
    const idxB1 = makeSampleIndex(fileB, {
      fileIdentity: { dev: sB1.dev, ino: sB1.ino },
      snapshotSize: sB1.size,
      lastUpdated: sB1.lastUpdated,
    });
    const lockA = `${persistedTranscriptIndexCachePath(runtimeBaseDir, fileA)}.lock`;

    // Step 1: Fail all 5 release attempts on write #1 so lockA is enqueued.
    setPersistedTranscriptIndexReleaseReadHookForTest(() => {
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxA1,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await expect(fs.stat(lockA)).resolves.toBeDefined();

    // Prepare two snapshots for fileA (larger S2 and older smaller S1) while
    // keeping lockA queued. Pause the FIRST release read on lockA so a second
    // concurrent drain targeting lockA AND a sibling publish on fileB (calling
    // drainOtherPendingReleaseLocks) all collide on the queued entry.
    await fs.appendFile(fileA, Buffer.alloc(1024, 0x64));
    const sA2 = await fs.stat(fileA);
    const idxA2 = makeSampleIndex(fileA, {
      fileIdentity: { dev: sA2.dev, ino: sA2.ino },
      snapshotSize: sA2.size,
      lastUpdated: new Date(sA2.mtimeMs).toISOString(),
    });

    let queuedDrainReads = 0;
    let firstDrainEntered!: () => void;
    const firstDrainEnteredPromise = new Promise<void>((resolve) => {
      firstDrainEntered = resolve;
    });
    let releaseFirstDrain!: () => void;
    const releaseFirstDrainPromise = new Promise<void>((resolve) => {
      releaseFirstDrain = resolve;
    });
    let activeInLockA = 0;
    let maxConcurrentInLockA = 0;
    setPersistedTranscriptIndexInsidePublishLockHookForTest(async (fp) => {
      if (fp === fileA) {
        activeInLockA += 1;
        maxConcurrentInLockA = Math.max(maxConcurrentInLockA, activeInLockA);
        await new Promise((r) => setTimeout(r, 25));
        activeInLockA -= 1;
      }
    });

    let drainingQueuedLock = true;
    setPersistedTranscriptIndexReleaseReadHookForTest(async (lp) => {
      if (lp === lockA && drainingQueuedLock) {
        queuedDrainReads += 1;
        if (queuedDrainReads === 1) {
          firstDrainEntered();
          await releaseFirstDrainPromise;
        }
      }
    });

    // Launch two concurrent writers on fileA (larger S2 + stale S1) and a
    // sibling writer on fileB (cross-target drain) simultaneously.
    const wLarger = writePersistedTranscriptIndex({
      runtimeBaseDir,
      index: idxA2,
      estimatedIndexBytes: 20000,
    });
    const wSmaller = writePersistedTranscriptIndex({
      runtimeBaseDir,
      index: idxA1,
      estimatedIndexBytes: 20000,
    });
    const wSibling = writePersistedTranscriptIndex({
      runtimeBaseDir,
      index: idxB1,
      estimatedIndexBytes: 20000,
    });

    await firstDrainEnteredPromise;
    await new Promise((r) => setTimeout(r, 30));
    // All three concurrent callers MUST coalesce onto the single in-flight
    // release instead of running duplicate releasePublishLock calls.
    expect(queuedDrainReads).toBe(1);

    drainingQueuedLock = false;
    releaseFirstDrain();
    const [resLarger, , resSibling] = await Promise.all([
      wLarger,
      wSmaller,
      wSibling,
    ]);
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
    setPersistedTranscriptIndexInsidePublishLockHookForTest(undefined);

    expect(resLarger).toBe(true);
    expect(resSibling).toBe(true);
    expect(maxConcurrentInLockA).toBe(1);
    await expect(fs.stat(lockA)).rejects.toMatchObject({ code: 'ENOENT' });
    // Disk cache MUST hold the larger snapshot S2 (never regressed to S1).
    const hitA = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath: fileA,
      fileIdentity: idxA2.fileIdentity,
      snapshotSize: idxA2.snapshotSize,
      lastUpdated: idxA2.lastUpdated,
    });
    expect(hitA.kind).toBe('exact');

    // === P2-3: Idle owner releases queued lock automatically via background timer ===
    const fileC = path.join(tmpDir, 'idle-owner-bg-retry.jsonl');
    const sC1 = await createBackingFile(fileC, 4111);
    const idxC1 = makeSampleIndex(fileC, {
      fileIdentity: { dev: sC1.dev, ino: sC1.ino },
      snapshotSize: sC1.size,
      lastUpdated: sC1.lastUpdated,
    });
    const lockC = `${persistedTranscriptIndexCachePath(runtimeBaseDir, fileC)}.lock`;
    setPersistedTranscriptIndexReleaseReadHookForTest(() => {
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxC1,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await expect(fs.stat(lockC)).resolves.toBeDefined();

    // Clear EMFILE fault and keep the owner completely idle (no further writes).
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
    const deadline = Date.now() + 1500;
    let cleared = false;
    while (Date.now() < deadline) {
      try {
        await fs.stat(lockC);
        await new Promise((r) => setTimeout(r, 20));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          cleared = true;
          break;
        }
        throw err;
      }
    }
    expect(cleared).toBe(true);
  });

  it('fails closed and preserves existing larger cache when reading existing header hits EMFILE or EIO (P2-2)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'header-read-fail-closed.jsonl');
    const s1 = await createBackingFile(filePath, 4111);
    const idxSmall = makeSampleIndex(filePath, {
      fileIdentity: { dev: s1.dev, ino: s1.ino },
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
    });

    await fs.appendFile(filePath, Buffer.alloc(1024, 0x65));
    const s2 = await fs.stat(filePath);
    const idxLarge = makeSampleIndex(filePath, {
      fileIdentity: { dev: s2.dev, ino: s2.ino },
      snapshotSize: s2.size,
      lastUpdated: new Date(s2.mtimeMs).toISOString(),
    });

    // Seed larger snapshot S2 on disk.
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxLarge,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);

    // Control: without fault, stale smaller snapshot S1 is rejected.
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxSmall,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);

    // Inject transient EMFILE on existing header open: MUST fail closed and
    // preserve S2 (never overwrite with S1).
    let failEmfile = true;
    setPersistedTranscriptIndexHeaderReadHookForTest(() => {
      if (failEmfile) {
        failEmfile = false;
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      }
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxSmall,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);
    expect(
      (
        await lookupPersistedTranscriptIndex({
          runtimeBaseDir,
          filePath,
          fileIdentity: idxLarge.fileIdentity,
          snapshotSize: idxLarge.snapshotSize,
          lastUpdated: idxLarge.lastUpdated,
        })
      ).kind,
    ).toBe('exact');

    // Inject EIO on existing header read: MUST also fail closed and preserve S2.
    let failEio = true;
    setPersistedTranscriptIndexHeaderReadHookForTest(() => {
      if (failEio) {
        failEio = false;
        throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      }
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxSmall,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);
    setPersistedTranscriptIndexHeaderReadHookForTest(undefined);
    expect(
      (
        await lookupPersistedTranscriptIndex({
          runtimeBaseDir,
          filePath,
          fileIdentity: idxLarge.fileIdentity,
          snapshotSize: idxLarge.snapshotSize,
          lastUpdated: idxLarge.lastUpdated,
        })
      ).kind,
    ).toBe('exact');

    // Positive control: genuinely corrupt cache file (readable without I/O
    // error) still self-heals on write.
    const cacheFile = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      filePath,
    );
    await fs.writeFile(cacheFile, 'not-valid-v2-header\n', 'utf8');
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxLarge,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    expect(
      (
        await lookupPersistedTranscriptIndex({
          runtimeBaseDir,
          filePath,
          fileIdentity: idxLarge.fileIdentity,
          snapshotSize: idxLarge.snapshotSize,
          lastUpdated: idxLarge.lastUpdated,
        })
      ).kind,
    ).toBe('exact');
  });

  it('preserves predecessor reclaim guards during pruning when parent lock read fails with EMFILE or EIO (P2-4)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });

    const parentFile = path.join(tmpDir, 'prune-guard-parent.jsonl');
    const siblingFile = path.join(tmpDir, 'prune-guard-sibling.jsonl');
    const sSibling = await createBackingFile(siblingFile, 4111);
    const idxSibling = makeSampleIndex(siblingFile, {
      fileIdentity: { dev: sSibling.dev, ino: sSibling.ino },
      snapshotSize: sSibling.size,
      lastUpdated: sSibling.lastUpdated,
    });

    const parentCache = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      parentFile,
    );
    const parentLock = `${parentCache}.lock`;
    const deadOwnerId = 'dead-parent-owner-1234';
    const deadGuardOwnerId = 'dead-guard-owner-5678';
    const rootGuard = `${parentLock}.reclaim.${deadOwnerId}`;
    const liveSuccessorGuard = `${rootGuard}.${deadGuardOwnerId}`;
    const oldTime = new Date(Date.now() - 60_000);

    // Plant dead parent lock, dead root predecessor guard, and live successor guard.
    await fs.writeFile(
      parentLock,
      `${JSON.stringify({
        ownerId: deadOwnerId,
        pid: 999_999_991,
        procStart: 'dead-start-parent',
        pidNs: null,
        host: os.hostname(),
      })}\n`,
      'utf8',
    );
    await fs.utimes(parentLock, oldTime, oldTime);

    await fs.writeFile(
      rootGuard,
      `${JSON.stringify({
        ownerId: deadGuardOwnerId,
        pid: 999_999_992,
        procStart: 'dead-start-guard',
        pidNs: null,
        host: os.hostname(),
      })}\n`,
      'utf8',
    );
    await fs.utimes(rootGuard, oldTime, oldTime);

    await fs.writeFile(
      liveSuccessorGuard,
      `${JSON.stringify({
        ownerId: 'live-reclaimer-owner-9999',
        pid: process.pid,
        procStart: null,
        pidNs: null,
        host: os.hostname(),
      })}\n`,
      'utf8',
    );
    await fs.utimes(liveSuccessorGuard, oldTime, oldTime);

    // 1. EMFILE when inspecting parentLock during sibling publish pruning MUST
    // preserve the dead predecessor rootGuard (not treat unreadable parent as
    // legacy inode mismatch and delete it).
    setPersistedTranscriptIndexInspectLockReadHookForTest((lp) => {
      if (lp === parentLock) {
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      }
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxSibling,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await flushPersistedTranscriptIndexMaintenanceForTest();
    await expect(fs.stat(rootGuard)).resolves.toBeDefined();
    await expect(fs.stat(liveSuccessorGuard)).resolves.toBeDefined();

    // 2. EIO when inspecting parentLock MUST also preserve rootGuard.
    setPersistedTranscriptIndexInspectLockReadHookForTest((lp) => {
      if (lp === parentLock) {
        throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      }
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxSibling,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await flushPersistedTranscriptIndexMaintenanceForTest();
    await expect(fs.stat(rootGuard)).resolves.toBeDefined();
    await expect(fs.stat(liveSuccessorGuard)).resolves.toBeDefined();
    setPersistedTranscriptIndexInspectLockReadHookForTest(undefined);

    // 3. Positive control: once parentLock is genuinely removed (ENOENT),
    // pruning cleans up the orphaned dead rootGuard while preserving the live
    // successor guard.
    await fs.unlink(parentLock);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxSibling,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await flushPersistedTranscriptIndexMaintenanceForTest();
    await expect(fs.stat(rootGuard)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(liveSuccessorGuard)).resolves.toBeDefined();
    await fs.unlink(liveSuccessorGuard);
  });

  it('continues reading header chunks after a short FileHandle.read on both publish and lookup (P2-1)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'short-header-read.jsonl');
    const s1 = await createBackingFile(filePath, 4111);
    const idxSmall = makeSampleIndex(filePath, {
      fileIdentity: { dev: s1.dev, ino: s1.ino },
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
    });

    await fs.appendFile(filePath, Buffer.alloc(1024, 0x66));
    const s2 = await fs.stat(filePath);
    const idxLarge = makeSampleIndex(filePath, {
      fileIdentity: { dev: s2.dev, ino: s2.ino },
      snapshotSize: s2.size,
      lastUpdated: new Date(s2.mtimeMs).toISOString(),
    });

    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxLarge,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);

    const cacheFile = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      filePath,
    );
    const probeFh = await fs.open(cacheFile, 'r');
    const fhProto = Object.getPrototypeOf(probeFh) as fs.FileHandle;
    await probeFh.close();

    const realRead = fhProto.read;
    let forceShortReadNext = false;
    let shortReadsInjected = 0;
    const readSpy = vi.spyOn(fhProto, 'read').mockImplementation(function (
      this: fs.FileHandle,
      ...args: unknown[]
    ) {
      if (forceShortReadNext && typeof args[2] === 'number' && args[2] > 32) {
        forceShortReadNext = false;
        shortReadsInjected += 1;
        return (realRead as (...a: unknown[]) => Promise<unknown>).call(
          this,
          args[0],
          args[1],
          32,
          args[3],
        ) as ReturnType<fs.FileHandle['read']>;
      }
      return (realRead as (...a: unknown[]) => Promise<unknown>).apply(
        this,
        args,
      ) as ReturnType<fs.FileHandle['read']>;
    });

    try {
      // Publishing stale smaller snapshot S1 when the first header read returns
      // only 32 bytes MUST finish reading the full header line and reject S1.
      forceShortReadNext = true;
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: idxSmall,
          estimatedIndexBytes: 20000,
        }),
      ).toBe(false);
      expect(shortReadsInjected).toBe(1);

      // Lookup MUST also succeed cleanly when the first header read returns 32 bytes.
      forceShortReadNext = true;
      const lookup = await lookupPersistedTranscriptIndex({
        runtimeBaseDir,
        filePath,
        fileIdentity: idxLarge.fileIdentity,
        snapshotSize: idxLarge.snapshotSize,
        lastUpdated: idxLarge.lastUpdated,
      });
      expect(lookup.kind).toBe('exact');
      expect(shortReadsInjected).toBe(2);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('preserves background retry budget when foreground drains cancel pending timers (P2-2)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const fileA = path.join(tmpDir, 'bg-budget-a.jsonl');
    const sA = await createBackingFile(fileA, 4111);
    const idxA = makeSampleIndex(fileA, {
      fileIdentity: { dev: sA.dev, ino: sA.ino },
      snapshotSize: sA.size,
      lastUpdated: sA.lastUpdated,
    });
    const lockA = `${persistedTranscriptIndexCachePath(runtimeBaseDir, fileA)}.lock`;

    // Enqueue lockA under EMFILE.
    let failLockA = true;
    setPersistedTranscriptIndexReleaseReadHookForTest((lp) => {
      if (lp === lockA && failLockA) {
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      }
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxA,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await expect(fs.stat(lockA)).resolves.toBeDefined();

    // Perform 65 foreground publish attempts on fileA (exceeding
    // MAX_PENDING_RELEASE_BG_RETRIES = 60); each calls runPendingRelease(lockA)
    // and cancels lockA's pending 50ms timer before it fires.
    for (let i = 0; i < 65; i++) {
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: idxA,
          estimatedIndexBytes: 20000,
        }),
      ).toBe(false);
    }

    // Clear EMFILE on lockA and stay completely IDLE: background retry MUST
    // still have budget remaining and automatically unlink lockA.
    failLockA = false;
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
    const deadline = Date.now() + 1500;
    let unlinked = false;
    while (Date.now() < deadline) {
      try {
        await fs.stat(lockA);
        await new Promise((r) => setTimeout(r, 20));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          unlinked = true;
          break;
        }
        throw err;
      }
    }
    expect(unlinked).toBe(true);
  });

  it('caps concurrent lock acquisition before dropping any live-owned queued lock (P2-3)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 64,
      maxTotalBytes: 64 * 1024 * 1024,
      maxFileBytes: 32 * 1024 * 1024,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);

    const files: string[] = [];
    const indices: PersistedTranscriptIndex[] = [];
    for (let i = 0; i < 33; i++) {
      const fp = path.join(tmpDir, `cap-session-${i}.jsonl`);
      const st = await createBackingFile(fp, 4111 + i);
      files.push(fp);
      indices.push(
        makeSampleIndex(fp, {
          fileIdentity: { dev: st.dev, ino: st.ino },
          snapshotSize: st.size,
          lastUpdated: st.lastUpdated,
        }),
      );
    }

    let emfileActive = true;
    setPersistedTranscriptIndexReleaseReadHookForTest(() => {
      if (emfileActive) {
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      }
    });

    // Launch all 33 concurrent writes while lock release fails with EMFILE.
    const results = await Promise.all(
      indices.map((index) =>
        writePersistedTranscriptIndex({
          runtimeBaseDir,
          index,
          estimatedIndexBytes: 20000,
        }),
      ),
    );
    const succeeded = results.filter(Boolean).length;
    expect(succeeded).toBe(32);

    // Clear EMFILE and stay idle: ALL 32 held locks MUST auto-release cleanly
    // with zero stranded locks (including the earliest-enqueued session #0).
    emfileActive = false;
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
    const deadline = Date.now() + 2000;
    let remainingLocks: string[] = [];
    while (Date.now() < deadline) {
      remainingLocks = (await fs.readdir(cacheDir)).filter((f) =>
        f.includes('.lock'),
      );
      if (remainingLocks.length === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(remainingLocks).toEqual([]);

    // Follow-up publish on both the earliest (#0) and capped (#32) sessions succeeds fast.
    for (const idxPos of [0, 32]) {
      const fp = files[idxPos]!;
      await fs.appendFile(fp, Buffer.alloc(128, 0x67));
      const st = await fs.stat(fp);
      const nextIdx = makeSampleIndex(fp, {
        fileIdentity: { dev: st.dev, ino: st.ino },
        snapshotSize: st.size,
        lastUpdated: new Date(st.mtimeMs).toISOString(),
      });
      const t0 = Date.now();
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: nextIdx,
          estimatedIndexBytes: 20000,
        }),
      ).toBe(true);
      expect(Date.now() - t0).toBeLessThan(200);
    }
  });

  it('reclaims aged oversized (>4096B) corrupt lock files and pins cross-host same-inode identity checks', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });

    // 1. Aged >4096-byte corrupt lock file is reclaimed cleanly instead of wedging publish.
    const file1 = path.join(tmpDir, 'oversized-corrupt-lock.jsonl');
    const s1 = await createBackingFile(file1, 4111);
    const idx1 = makeSampleIndex(file1, {
      fileIdentity: { dev: s1.dev, ino: s1.ino },
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
    });
    const lock1 = `${persistedTranscriptIndexCachePath(runtimeBaseDir, file1)}.lock`;
    await fs.writeFile(lock1, 'x'.repeat(5000), 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    await fs.utimes(lock1, oldTime, oldTime);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx1,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await expect(fs.stat(lock1)).rejects.toMatchObject({ code: 'ENOENT' });

    // 2. Cross-host same-inode reuse where fresh.reclaimable is true (aged
    // remote host): ONLY ownerId (M3a) and legacy raw (M3b) identity checks
    // prevent unlinking the newer lock.
    const file2 = path.join(tmpDir, 'cross-host-inode-reuse.jsonl');
    const lock2 = `${persistedTranscriptIndexCachePath(runtimeBaseDir, file2)}.lock`;
    const deadOwnerRaw = JSON.stringify({
      ownerId: 'remote-dead-1',
      pid: 12345,
      procStart: null,
      pidNs: null,
      host: 'remote-other-host',
    });
    await fs.writeFile(lock2, `${deadOwnerRaw}\n`, 'utf8');
    await fs.utimes(lock2, oldTime, oldTime);
    const staleStat2 = await fs.lstat(lock2);

    const newerRemotePayload = `${JSON.stringify({
      ownerId: 'remote-new-2',
      pid: 67890,
      procStart: null,
      pidNs: null,
      host: 'remote-other-host',
    })}\n`;
    await fs.writeFile(lock2, newerRemotePayload, 'utf8');
    await fs.utimes(lock2, oldTime, oldTime);
    expect((await fs.lstat(lock2)).ino).toBe(staleStat2.ino);
    expect(
      await tryReclaimPublishLockForTest(
        lock2,
        staleStat2,
        {
          reclaimable: true,
          inspected: true,
          owner: {
            ownerId: 'remote-dead-1',
            pid: 12345,
            procStart: null,
            pidNs: null,
            host: 'remote-other-host',
          },
          raw: deadOwnerRaw,
        },
        Date.now() + 250,
      ),
    ).toBe('changed');
    expect(await fs.readFile(lock2, 'utf8')).toBe(newerRemotePayload);

    // Same cross-host aged shape for legacy lock lacking ownerId (pins M3b raw check).
    const legacyOldRaw = JSON.stringify({
      pid: 12345,
      procStart: null,
      pidNs: null,
      host: 'remote-other-host',
    });
    await fs.writeFile(lock2, `${legacyOldRaw}\n`, 'utf8');
    await fs.utimes(lock2, oldTime, oldTime);
    const legacyStaleStat2 = await fs.lstat(lock2);

    const legacyNewPayload = `${JSON.stringify({
      pid: 67890,
      procStart: null,
      pidNs: null,
      host: 'remote-other-host',
    })}\n`;
    await fs.writeFile(lock2, legacyNewPayload, 'utf8');
    await fs.utimes(lock2, oldTime, oldTime);
    expect((await fs.lstat(lock2)).ino).toBe(legacyStaleStat2.ino);
    expect(
      await tryReclaimPublishLockForTest(
        lock2,
        legacyStaleStat2,
        {
          reclaimable: true,
          inspected: true,
          owner: {
            pid: 12345,
            procStart: null,
            pidNs: null,
            host: 'remote-other-host',
          },
          raw: legacyOldRaw,
        },
        Date.now() + 250,
      ),
    ).toBe('changed');
    expect(await fs.readFile(lock2, 'utf8')).toBe(legacyNewPayload);
    await fs.unlink(lock2);
  });

  it('does not block sibling sessions on another session slow pending release and bounds self wait to 250ms', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const fileA = path.join(tmpDir, 'slow-release-a.jsonl');
    const fileB = path.join(tmpDir, 'fast-sibling-b.jsonl');
    const sA = await createBackingFile(fileA, 4111);
    const sB = await createBackingFile(fileB, 4111);
    const idxA = makeSampleIndex(fileA, {
      fileIdentity: { dev: sA.dev, ino: sA.ino },
      snapshotSize: sA.size,
      lastUpdated: sA.lastUpdated,
    });
    const idxB = makeSampleIndex(fileB, {
      fileIdentity: { dev: sB.dev, ino: sB.ino },
      snapshotSize: sB.size,
      lastUpdated: sB.lastUpdated,
    });
    const lockA = `${persistedTranscriptIndexCachePath(runtimeBaseDir, fileA)}.lock`;

    // Enqueue lockA into pendingReleaseLocks via EMFILE.
    let failInitial = true;
    let bgReleaseEntered!: () => void;
    const bgReleaseEnteredPromise = new Promise<void>((resolve) => {
      bgReleaseEntered = resolve;
    });
    let resumeBgRelease!: () => void;
    const resumeBgReleasePromise = new Promise<void>((resolve) => {
      resumeBgRelease = resolve;
    });
    let pausedOnce = false;

    setPersistedTranscriptIndexReleaseReadHookForTest(async (lp) => {
      if (lp !== lockA) return;
      if (failInitial) {
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      }
      if (!pausedOnce) {
        pausedOnce = true;
        bgReleaseEntered();
        await resumeBgReleasePromise;
      }
    });

    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxA,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await expect(fs.stat(lockA)).resolves.toBeDefined();

    // Allow the 50ms background retry on lockA to start and pause in flight.
    failInitial = false;
    await bgReleaseEnteredPromise;

    // 1. Sibling session B MUST publish immediately without waiting on lockA.
    const sibStart = Date.now();
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxB,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    expect(Date.now() - sibStart).toBeLessThan(150);

    // 2. Session A itself MUST respect the 250ms acquire deadline rather than
    // waiting indefinitely for its own stalled background release.
    const selfStart = Date.now();
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxA,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);
    const selfMs = Date.now() - selfStart;
    expect(selfMs).toBeGreaterThanOrEqual(200);
    expect(selfMs).toBeLessThan(400);

    // Resume lockA's background release and confirm clean recovery.
    resumeBgRelease();
    const deadline = Date.now() + 1000;
    let unlinked = false;
    while (Date.now() < deadline) {
      try {
        await fs.stat(lockA);
        await new Promise((r) => setTimeout(r, 15));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          unlinked = true;
          break;
        }
        throw err;
      }
    }
    expect(unlinked).toBe(true);
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxA,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
  });

  it('counts reclaim guards against the same 32-lock capacity cap during concurrent dead-lock reclamation (P3)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 64,
      maxTotalBytes: 64 * 1024 * 1024,
      maxFileBytes: 32 * 1024 * 1024,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });
    const oldTime = new Date(Date.now() - 60_000);

    const files: string[] = [];
    const indices: PersistedTranscriptIndex[] = [];
    for (let i = 0; i < 17; i++) {
      const fp = path.join(tmpDir, `reclaim-cap-${i}.jsonl`);
      const st = await createBackingFile(fp, 4111 + i);
      files.push(fp);
      indices.push(
        makeSampleIndex(fp, {
          fileIdentity: { dev: st.dev, ino: st.ino },
          snapshotSize: st.size,
          lastUpdated: st.lastUpdated,
        }),
      );
      const lockPath = `${persistedTranscriptIndexCachePath(runtimeBaseDir, fp)}.lock`;
      await fs.writeFile(
        lockPath,
        `${JSON.stringify({
          ownerId: `dead-owner-${i}`,
          pid: 999_999_800 + i,
          procStart: `dead-start-${i}`,
          pidNs: null,
          host: os.hostname(),
        })}\n`,
        'utf8',
      );
      await fs.utimes(lockPath, oldTime, oldTime);
    }

    // Fail lock/guard release with EMFILE so live-owned locks + guards enqueue.
    let emfileActive = true;
    setPersistedTranscriptIndexReleaseReadHookForTest(() => {
      if (emfileActive) {
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      }
    });

    await Promise.all(
      indices.map((index) =>
        writePersistedTranscriptIndex({
          runtimeBaseDir,
          index,
          estimatedIndexBytes: 20000,
        }),
      ),
    );

    // Count live-owned locks + reclaim guards held by our PID: MUST NEVER exceed 32.
    const namesAfter = await fs.readdir(cacheDir);
    let liveOwnedCount = 0;
    for (const name of namesAfter) {
      if (!name.includes('.lock')) continue;
      const raw = await fs.readFile(path.join(cacheDir, name), 'utf8');
      if (raw.includes(`"pid":${process.pid}`)) {
        liveOwnedCount += 1;
      }
    }
    expect(liveOwnedCount).toBeGreaterThan(0);
    expect(liveOwnedCount).toBeLessThanOrEqual(32);

    // Clear EMFILE and verify all live-owned locks & guards auto-release cleanly.
    emfileActive = false;
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
    const deadline = Date.now() + 2000;
    let remainingLive = liveOwnedCount;
    while (Date.now() < deadline) {
      const names = await fs.readdir(cacheDir);
      remainingLive = 0;
      for (const name of names) {
        if (!name.includes('.lock')) continue;
        try {
          const raw = await fs.readFile(path.join(cacheDir, name), 'utf8');
          if (raw.includes(`"pid":${process.pid}`)) remainingLive += 1;
        } catch {
          // Concurrent background unlink.
        }
      }
      if (remainingLive === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(remainingLive).toBe(0);
  });

  it('returns immediately after rename without waiting on background maintenance inspecting another session lock (P2-1)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });

    const fileA = path.join(tmpDir, 'maint-slow-a.jsonl');
    const fileB = path.join(tmpDir, 'maint-fast-b.jsonl');
    const sB = await createBackingFile(fileB, 4111);
    const idxB = makeSampleIndex(fileB, {
      fileIdentity: { dev: sB.dev, ino: sB.ino },
      snapshotSize: sB.size,
      lastUpdated: sB.lastUpdated,
    });

    // Plant an aged (>2s) lock file for session A whose inspection pauses 420ms.
    const lockA = `${persistedTranscriptIndexCachePath(runtimeBaseDir, fileA)}.lock`;
    await fs.writeFile(
      lockA,
      `${JSON.stringify({
        ownerId: 'aged-live-owner-a',
        pid: process.pid,
        procStart: null,
        pidNs: null,
        host: os.hostname(),
      })}\n`,
      'utf8',
    );
    const oldTime = new Date(Date.now() - 5_000);
    await fs.utimes(lockA, oldTime, oldTime);

    let inspectEntered!: () => void;
    const inspectEnteredPromise = new Promise<void>((resolve) => {
      inspectEntered = resolve;
    });
    let resumeInspect!: () => void;
    const resumeInspectPromise = new Promise<void>((resolve) => {
      resumeInspect = resolve;
    });
    let inspectPaused = false;
    setPersistedTranscriptIndexInspectLockReadHookForTest(async (lp) => {
      if (lp === lockA && !inspectPaused) {
        inspectPaused = true;
        inspectEntered();
        await resumeInspectPromise;
      }
    });

    // Session B publishes and MUST return immediately without waiting for
    // background maintenance to finish inspecting session A's lock.
    const t0 = Date.now();
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxB,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    expect(Date.now() - t0).toBeLessThan(120);

    // Confirm background maintenance actually entered lockA inspection while B
    // already returned and B's persisted cache is already readable on disk.
    await inspectEnteredPromise;
    expect(
      (
        await lookupPersistedTranscriptIndex({
          runtimeBaseDir,
          filePath: fileB,
          fileIdentity: idxB.fileIdentity,
          snapshotSize: idxB.snapshotSize,
          lastUpdated: idxB.lastUpdated,
        })
      ).kind,
    ).toBe('exact');

    resumeInspect();
    setPersistedTranscriptIndexInspectLockReadHookForTest(undefined);
    await flushPersistedTranscriptIndexMaintenanceForTest();
    await fs.unlink(lockA);
  });

  it('recovers capacity via rate-limited background kick after all 32 queued locks exhaust retries (P2-2)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 64,
      maxTotalBytes: 64 * 1024 * 1024,
      maxFileBytes: 32 * 1024 * 1024,
    });
    setPersistedTranscriptIndexPendingRetryConfigForTest({
      maxBgRetries: 2,
      initialBackoffMs: 10,
      maxBackoffMs: 10,
      recoveryCooldownMs: 60,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);

    // Enqueue 32 distinct sessions under sustained EMFILE.
    const initialIndices: PersistedTranscriptIndex[] = [];
    for (let i = 0; i < 32; i++) {
      const fp = path.join(tmpDir, `exhaust-session-${i}.jsonl`);
      const st = await createBackingFile(fp, 4111 + i);
      initialIndices.push(
        makeSampleIndex(fp, {
          fileIdentity: { dev: st.dev, ino: st.ino },
          snapshotSize: st.size,
          lastUpdated: st.lastUpdated,
        }),
      );
    }

    let emfileActive = true;
    let releaseReadCount = 0;
    setPersistedTranscriptIndexReleaseReadHookForTest(() => {
      releaseReadCount += 1;
      if (emfileActive) {
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      }
    });

    const results = await Promise.all(
      initialIndices.map((index) =>
        writePersistedTranscriptIndex({
          runtimeBaseDir,
          index,
          estimatedIndexBytes: 20000,
        }),
      ),
    );
    expect(results.every(Boolean)).toBe(true);

    // Wait for all 32 entries to finish their 2 background retries (10ms + 10ms).
    const exhaustDeadline = Date.now() + 1500;
    while (releaseReadCount < 32 * 7 && Date.now() < exhaustDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 40));
    const readsAfterExhaust = releaseReadCount;
    expect(readsAfterExhaust).toBe(32 * 7);

    // Prepare brand-new session #33.
    const newFile = path.join(tmpDir, 'exhaust-new-session-33.jsonl');
    const stNew = await createBackingFile(newFile, 4999);
    const idxNew = makeSampleIndex(newFile, {
      fileIdentity: { dev: stNew.dev, ino: stNew.ino },
      snapshotSize: stNew.size,
      lastUpdated: stNew.lastUpdated,
    });

    // While EMFILE is still active, 5 rapid calls within the 60ms cooldown
    // must trigger only ONE rate-limited recovery sweep (32 reads, not 160).
    for (let i = 0; i < 5; i++) {
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: idxNew,
          estimatedIndexBytes: 20000,
        }),
      ).toBe(false);
    }
    await new Promise((r) => setTimeout(r, 25));
    expect(releaseReadCount - readsAfterExhaust).toBe(32);

    // Clear EMFILE while all 32 original sessions stay completely IDLE.
    emfileActive = false;
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
    await new Promise((r) => setTimeout(r, 70));

    // New session #33 kicks background recovery and returns immediately.
    const kickStart = Date.now();
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxNew,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);
    expect(Date.now() - kickStart).toBeLessThan(100);

    // All 32 exhausted locks auto-unlink in the background.
    const clearDeadline = Date.now() + 1500;
    let remainingLocks: string[] = [];
    while (Date.now() < clearDeadline) {
      remainingLocks = (await fs.readdir(cacheDir)).filter((f) =>
        f.includes('.lock'),
      );
      if (remainingLocks.length === 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(remainingLocks).toEqual([]);

    // Next publish by brand-new session #33 succeeds and persists cleanly.
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxNew,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    expect(
      (
        await lookupPersistedTranscriptIndex({
          runtimeBaseDir,
          filePath: newFile,
          fileIdentity: idxNew.fileIdentity,
          snapshotSize: idxNew.snapshotSize,
          lastUpdated: idxNew.lastUpdated,
        })
      ).kind,
    ).toBe('exact');
  });

  it('handles lone-surrogate ownerId during dead-lock reclamation without throwing URIError or leaking a slot (P3)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });
    const oldTime = new Date(Date.now() - 60_000);

    const fp = path.join(tmpDir, 'lone-surrogate-owner.jsonl');
    const lockPath = `${persistedTranscriptIndexCachePath(runtimeBaseDir, fp)}.lock`;
    // Valid JSON containing a lone UTF-16 high surrogate that throws URIError in encodeURIComponent.
    const rawJson = `{"ownerId":"\\uD800","pid":999999911,"procStart":"dead","pidNs":null,"host":${JSON.stringify(os.hostname())}}`;
    await fs.writeFile(lockPath, `${rawJson}\n`, 'utf8');
    await fs.utimes(lockPath, oldTime, oldTime);
    const st = await fs.lstat(lockPath);

    expect(
      await tryReclaimPublishLockForTest(
        lockPath,
        st,
        {
          reclaimable: true,
          inspected: true,
          owner: {
            ownerId: '\uD800',
            pid: 999999911,
            procStart: 'dead',
            pidNs: null,
            host: os.hostname(),
          },
          raw: rawJson,
        },
        Date.now() + 250,
      ),
    ).toBe('reclaimed');
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // Confirm zero slot leak: 32 concurrent sessions can still all acquire slots.
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 64,
      maxTotalBytes: 64 * 1024 * 1024,
      maxFileBytes: 32 * 1024 * 1024,
    });
    const batch: PersistedTranscriptIndex[] = [];
    for (let i = 0; i < 32; i++) {
      const f = path.join(tmpDir, `slot-check-${i}.jsonl`);
      const s = await createBackingFile(f, 4111 + i);
      batch.push(
        makeSampleIndex(f, {
          fileIdentity: { dev: s.dev, ino: s.ino },
          snapshotSize: s.size,
          lastUpdated: s.lastUpdated,
        }),
      );
    }
    const res = await Promise.all(
      batch.map((index) =>
        writePersistedTranscriptIndex({
          runtimeBaseDir,
          index,
          estimatedIndexBytes: 20000,
        }),
      ),
    );
    expect(res.filter(Boolean).length).toBe(32);
  });

  it('recovers an exhausted queued lock in a partially filled queue when a sibling session publishes (R2-2)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexPendingRetryConfigForTest({
      maxBgRetries: 1,
      initialBackoffMs: 10,
      maxBackoffMs: 10,
      recoveryCooldownMs: 20,
    });

    const fileA = path.join(tmpDir, 'partial-exhaust-a.jsonl');
    const fileB = path.join(tmpDir, 'partial-sibling-b.jsonl');
    const sA = await createBackingFile(fileA, 4111);
    const sB = await createBackingFile(fileB, 4111);
    const idxA = makeSampleIndex(fileA, {
      fileIdentity: { dev: sA.dev, ino: sA.ino },
      snapshotSize: sA.size,
      lastUpdated: sA.lastUpdated,
    });
    const idxB = makeSampleIndex(fileB, {
      fileIdentity: { dev: sB.dev, ino: sB.ino },
      snapshotSize: sB.size,
      lastUpdated: sB.lastUpdated,
    });
    const lockA = `${persistedTranscriptIndexCachePath(runtimeBaseDir, fileA)}.lock`;

    let failA = true;
    let readsA = 0;
    setPersistedTranscriptIndexReleaseReadHookForTest((lp) => {
      if (lp === lockA) {
        readsA += 1;
        if (failA) {
          throw Object.assign(new Error('too many open files'), {
            code: 'EMFILE',
          });
        }
      }
    });

    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxA,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);

    // Wait for the single background retry (5 inline/finally + 1 bg = 6 reads).
    const exhaustDeadline = Date.now() + 1000;
    while (readsA < 6 && Date.now() < exhaustDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(readsA).toBe(6);
    await expect(fs.stat(lockA)).resolves.toBeDefined();

    // Clear fault while queue size is only 1 (well below 32) and publish sibling B.
    failA = false;
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxB,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);

    // Unconditional rate-limited recovery kick at top of acquirePublishLock must
    // unlink session A's exhausted lock in the background.
    const clearDeadline = Date.now() + 1000;
    let lockAGone = false;
    while (Date.now() < clearDeadline) {
      try {
        await fs.stat(lockA);
        await new Promise((r) => setTimeout(r, 15));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          lockAGone = true;
          break;
        }
        throw err;
      }
    }
    expect(lockAGone).toBe(true);
  });

  it('coalesces overlapping background maintenance requests and schedules pruning even after transient release EMFILE (R2-6 & R2-7)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 1,
      maxTotalBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });

    // === R2-6: Second publish while first maintenance is in flight coalesces ===
    const sentinelLock = path.join(
      cacheDir,
      `sentinel.v${PERSISTED_INDEX_CACHE_VERSION}.json.lock`,
    );
    await fs.writeFile(
      sentinelLock,
      `${JSON.stringify({
        ownerId: 'sentinel-live-owner',
        pid: process.pid,
        procStart: null,
        pidNs: null,
        host: os.hostname(),
      })}\n`,
      'utf8',
    );
    const oldTime = new Date(Date.now() - 5_000);
    await fs.utimes(sentinelLock, oldTime, oldTime);

    let firstMaintPaused!: () => void;
    const firstMaintPausedPromise = new Promise<void>((resolve) => {
      firstMaintPaused = resolve;
    });
    let resumeFirstMaint!: () => void;
    const resumeFirstMaintPromise = new Promise<void>((resolve) => {
      resumeFirstMaint = resolve;
    });
    let pausedOnce = false;
    setPersistedTranscriptIndexInspectLockReadHookForTest(async (lp) => {
      if (lp === sentinelLock && !pausedOnce) {
        pausedOnce = true;
        firstMaintPaused();
        await resumeFirstMaintPromise;
      }
    });

    const f1 = path.join(tmpDir, 'coalesce-1.jsonl');
    const f2 = path.join(tmpDir, 'coalesce-2.jsonl');
    const s1 = await createBackingFile(f1, 4111);
    const s2 = await createBackingFile(f2, 4111);
    const idx1 = makeSampleIndex(f1, {
      fileIdentity: { dev: s1.dev, ino: s1.ino },
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
    });
    const idx2 = makeSampleIndex(f2, {
      fileIdentity: { dev: s2.dev, ino: s2.ino },
      snapshotSize: s2.size,
      lastUpdated: s2.lastUpdated,
    });

    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx1,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await firstMaintPausedPromise;
    // Age f1's cache file so f2 is clearly newer, then publish f2 while pass #1
    // is still paused in flight.
    const cache1 = persistedTranscriptIndexCachePath(runtimeBaseDir, f1);
    const olderMtime = new Date(Date.now() - 10_000);
    await fs.utimes(cache1, olderMtime, olderMtime);

    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx2,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);

    resumeFirstMaint();
    setPersistedTranscriptIndexInspectLockReadHookForTest(undefined);
    await flushPersistedTranscriptIndexMaintenanceForTest();
    await fs.unlink(sentinelLock);

    const remainingCoalesced = (await fs.readdir(cacheDir)).filter((n) =>
      n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`),
    );
    expect(remainingCoalesced).toEqual([
      path.basename(persistedTranscriptIndexCachePath(runtimeBaseDir, f2)),
    ]);

    // === R2-7: Pruning still runs when lock release hits EMFILE ===
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 2,
      maxTotalBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
    });
    setPersistedTranscriptIndexReleaseReadHookForTest(() => {
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    });
    for (let i = 0; i < 3; i++) {
      const fp = path.join(tmpDir, `emfile-prune-${i}.jsonl`);
      const st = await createBackingFile(fp, 4111 + i);
      const idx = makeSampleIndex(fp, {
        fileIdentity: { dev: st.dev, ino: st.ino },
        snapshotSize: st.size,
        lastUpdated: st.lastUpdated,
      });
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: idx,
          estimatedIndexBytes: 20000,
        }),
      ).toBe(true);
      await flushPersistedTranscriptIndexMaintenanceForTest();
    }
    setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
    const remainingAfterEmfile = (await fs.readdir(cacheDir)).filter((n) =>
      n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`),
    );
    expect(remainingAfterEmfile).toHaveLength(2);
  });

  it('enforces maxTotalBytes, maxFileBytes, and pre-read heap budget ahead of SHA verification (D3 & D6)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);

    // 1. maxFileBytes ceiling rejects oversized write and oversized read (D3).
    const fBig = path.join(tmpDir, 'file-cap.jsonl');
    const sBig = await createBackingFile(fBig, 4111);
    const idxBig = makeSampleIndex(fBig, {
      fileIdentity: { dev: sBig.dev, ino: sBig.ino },
      snapshotSize: sBig.size,
      lastUpdated: sBig.lastUpdated,
    });
    const rawSize = Buffer.byteLength(
      serializePersistedTranscriptIndex(idxBig, undefined, 20000),
      'utf8',
    );
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 32,
      maxTotalBytes: 10 * 1024 * 1024,
      maxFileBytes: rawSize - 1,
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxBig,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);

    // Write under a generous limit, then lower maxFileBytes below disk size: read must miss.
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 32,
      maxTotalBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
    });
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxBig,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await flushPersistedTranscriptIndexMaintenanceForTest();
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 32,
      maxTotalBytes: 10 * 1024 * 1024,
      maxFileBytes: rawSize - 1,
    });
    expect(
      await lookupPersistedTranscriptIndex({
        runtimeBaseDir,
        filePath: fBig,
        fileIdentity: idxBig.fileIdentity,
        snapshotSize: idxBig.snapshotSize,
        lastUpdated: idxBig.lastUpdated,
      }),
    ).toEqual({ kind: 'miss' });

    // 2. maxTotalBytes prunes oldest entries even when file count <= maxFiles (D3).
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 32,
      maxTotalBytes: Math.floor(rawSize * 1.5),
      maxFileBytes: 10 * 1024 * 1024,
    });
    const fSecond = path.join(tmpDir, 'total-cap-2.jsonl');
    const sSecond = await createBackingFile(fSecond, 4111);
    const idxSecond = makeSampleIndex(fSecond, {
      fileIdentity: { dev: sSecond.dev, ino: sSecond.ino },
      snapshotSize: sSecond.size,
      lastUpdated: sSecond.lastUpdated,
    });
    const cacheFirst = persistedTranscriptIndexCachePath(runtimeBaseDir, fBig);
    const oldTime = new Date(Date.now() - 10_000);
    await fs.utimes(cacheFirst, oldTime, oldTime);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idxSecond,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(true);
    await flushPersistedTranscriptIndexMaintenanceForTest();
    const afterTotalPrune = (await fs.readdir(cacheDir)).filter((n) =>
      n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`),
    );
    expect(afterTotalPrune).toEqual([
      path.basename(persistedTranscriptIndexCachePath(runtimeBaseDir, fSecond)),
    ]);

    // 3. Pre-read OS st.size > maxHeapGrowthBytes gate rejects with budget_exceeded
    // BEFORE reading the body or verifying SHA-256 (distinguishing it from the
    // post-SHA pre-parse gate, which returns 'miss' on corrupted SHA) (D6).
    const cacheSecond = persistedTranscriptIndexCachePath(
      runtimeBaseDir,
      fSecond,
    );
    const [hdrLine, bodyLine] = (await fs.readFile(cacheSecond, 'utf8'))
      .trimEnd()
      .split('\n');
    // Corrupt body SHA so post-SHA path would return 'miss'.
    const corruptBody = `${bodyLine} `;
    await fs.writeFile(cacheSecond, `${hdrLine}\n${corruptBody}\n`, 'utf8');
    const diskSize = (await fs.stat(cacheSecond)).size;
    const preReadRes = await lookupPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath: fSecond,
      fileIdentity: idxSecond.fileIdentity,
      snapshotSize: idxSecond.snapshotSize,
      lastUpdated: idxSecond.lastUpdated,
      heapBudget: {
        maxIndexBuildBytes: 10 * 1024 * 1024,
        maxHeapGrowthBytes: diskSize - 1,
        transientHeapPressure: false,
      },
    });
    expect(preReadRes.kind).toBe('budget_exceeded');
    if (preReadRes.kind === 'budget_exceeded') {
      expect(preReadRes.measuredBytes).toBe(diskSize);
      expect(preReadRes.retryable).toBe(true);
    }
    // Control: raising maxHeapGrowthBytes >= diskSize lets lookup proceed to SHA
    // check, which rejects the corrupted body as 'miss'.
    expect(
      await lookupPersistedTranscriptIndex({
        runtimeBaseDir,
        filePath: fSecond,
        fileIdentity: idxSecond.fileIdentity,
        snapshotSize: idxSecond.snapshotSize,
        lastUpdated: idxSecond.lastUpdated,
        heapBudget: {
          maxIndexBuildBytes: 10 * 1024 * 1024,
          maxHeapGrowthBytes: diskSize + 1024,
          transientHeapPressure: false,
        },
      }),
    ).toEqual({ kind: 'miss' });
  });

  it('spares an aged lock produced by an external live OS process via production lock writer and reclaims it once that child exits', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });

    const fp = path.join(tmpDir, 'external-live-owner.jsonl');
    const st = await createBackingFile(fp, 4111);
    const idx = makeSampleIndex(fp, {
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize: st.size,
      lastUpdated: st.lastUpdated,
    });
    const serialized = serializePersistedTranscriptIndex(idx, undefined, 20000);
    const lockPath = `${persistedTranscriptIndexCachePath(runtimeBaseDir, fp)}.lock`;
    const cacheModuleUrl = new URL(
      './session-transcript-index-cache.ts',
      import.meta.url,
    ).href;

    // Spawn an external child that executes the production writer
    // (`writePersistedTranscriptIndex` -> `buildPublishLockOwnerPayload`) and
    // holds the acquired lock so writer and aged-lock reader are paired end-to-end.
    const childScript = `
      const mod = await import(${JSON.stringify(cacheModuleUrl)});
      mod.setPersistedTranscriptIndexCacheMinBytesForTest(0);
      const hydrated = mod.parsePersistedTranscriptIndex(
        ${JSON.stringify(serialized)},
        ${JSON.stringify(fp)},
      );
      if (!hydrated) throw new Error('failed to hydrate child fixture');
      mod.setPersistedTranscriptIndexInsidePublishLockHookForTest(async () => {
        setInterval(() => {}, 10000);
        process.stdout.write('LOCKED\\n');
        await new Promise(() => {});
      });
      await mod.writePersistedTranscriptIndex({
        runtimeBaseDir: ${JSON.stringify(runtimeBaseDir)},
        index: hydrated.index,
        estimatedIndexBytes: 20000,
      });
    `;
    const childEnv = { ...process.env };
    delete childEnv['QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE'];
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', childScript],
      { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    try {
      let childStderr = '';
      child.stderr!.on('data', (chunk: Buffer) => {
        childStderr += chunk.toString('utf8');
      });
      await new Promise<void>((resolve, reject) => {
        let buf = '';
        child.once('error', reject);
        child.once('exit', (code) =>
          reject(
            new Error(
              `child exited before LOCKED (code=${code}, stderr=${childStderr})`,
            ),
          ),
        );
        child.stdout!.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes('LOCKED')) resolve();
        });
      });

      const childPid = child.pid!;
      expect(childPid).toBeGreaterThan(0);
      expect(childPid).not.toBe(process.pid);

      const childProducedPayload = await fs.readFile(lockPath, 'utf8');
      const parsedOwner = JSON.parse(childProducedPayload.trim()) as {
        pid?: number;
        procStart?: string | null;
        pidNs?: string | null;
        host?: string;
      };
      expect(parsedOwner.pid).toBe(childPid);

      const realProcStart = readProcStartToken(childPid);
      const realPidNs = readPidNamespaceId();
      if (process.platform === 'linux') {
        expect(realProcStart).not.toBeNull();
        expect(realPidNs).not.toBeNull();
      }

      // Age the production-written external lock past both the 2s grace window
      // and the 30s stale threshold.
      const aged = new Date(Date.now() - 60_000);
      await fs.utimes(lockPath, aged, aged);

      // 1. While the external child is alive, publish MUST fail closed and
      // leave the child's aged lock untouched (even well past 30s).
      expect(child.exitCode).toBeNull();
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: idx,
          estimatedIndexBytes: 20000,
        }),
      ).toBe(false);
      expect(child.exitCode).toBeNull();
      expect(await fs.readFile(lockPath, 'utf8')).toBe(childProducedPayload);

      // Background directory maintenance from a sibling publish must also spare
      // the external live child's aged lock.
      const sibling = path.join(tmpDir, 'external-live-sibling.jsonl');
      const sSib = await createBackingFile(sibling, 4111);
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: makeSampleIndex(sibling, {
            fileIdentity: { dev: sSib.dev, ino: sSib.ino },
            snapshotSize: sSib.size,
            lastUpdated: sSib.lastUpdated,
          }),
          estimatedIndexBytes: 20000,
        }),
      ).toBe(true);
      await flushPersistedTranscriptIndexMaintenanceForTest();
      expect(await fs.readFile(lockPath, 'utf8')).toBe(childProducedPayload);

      // 2. On Linux, verify mismatched procStart on the SAME live PID IS
      // treated as a recycled PID (reclaimable), proving procStart is checked.
      if (process.platform === 'linux' && realProcStart !== null) {
        const fpRecycled = path.join(tmpDir, 'external-recycled-pid.jsonl');
        const sRec = await createBackingFile(fpRecycled, 4111);
        const idxRec = makeSampleIndex(fpRecycled, {
          fileIdentity: { dev: sRec.dev, ino: sRec.ino },
          snapshotSize: sRec.size,
          lastUpdated: sRec.lastUpdated,
        });
        const lockRec = `${persistedTranscriptIndexCachePath(runtimeBaseDir, fpRecycled)}.lock`;
        await fs.writeFile(
          lockRec,
          `${JSON.stringify({
            ownerId: 'recycled-pid-stale-owner',
            pid: childPid,
            procStart: `${realProcStart}-mismatch`,
            pidNs: realPidNs,
            host: os.hostname(),
          })}\n`,
          'utf8',
        );
        await fs.utimes(lockRec, aged, aged);
        expect(
          await writePersistedTranscriptIndex({
            runtimeBaseDir,
            index: idxRec,
            estimatedIndexBytes: 20000,
          }),
        ).toBe(true);
        await expect(fs.stat(lockRec)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }

      // 3. Kill the external child and wait for exit: parent MUST now reclaim
      // the dead external lock cleanly and persist the index.
      const exitPromise = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      child.kill('SIGKILL');
      await exitPromise;

      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: idx,
          estimatedIndexBytes: 20000,
        }),
      ).toBe(true);
      await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(
        (
          await lookupPersistedTranscriptIndex({
            runtimeBaseDir,
            filePath: fp,
            fileIdentity: idx.fileIdentity,
            snapshotSize: idx.snapshotSize,
            lastUpdated: idx.lastUpdated,
          })
        ).kind,
      ).toBe('exact');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  });

  it('logs both per-entry eviction and outer prune errors at debug level without failing writes', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 1,
      maxTotalBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    const fp1 = path.join(tmpDir, 'prune-debug-evict-1.jsonl');
    const fp2 = path.join(tmpDir, 'prune-debug-evict-2.jsonl');
    const s1 = await createBackingFile(fp1, 4111);
    const s2 = await createBackingFile(fp2, 4111);
    const idx1 = makeSampleIndex(fp1, {
      fileIdentity: { dev: s1.dev, ino: s1.ino },
      snapshotSize: s1.size,
      lastUpdated: s1.lastUpdated,
    });
    const idx2 = makeSampleIndex(fp2, {
      fileIdentity: { dev: s2.dev, ino: s2.ino },
      snapshotSize: s2.size,
      lastUpdated: s2.lastUpdated,
    });

    const prevDebugLogFile = process.env['QWEN_DEBUG_LOG_FILE'];
    const prevRuntimeBaseDir = Storage.getRuntimeBaseDir();
    const debugSid = '55555555-5555-4555-8555-555555555555';
    process.env['QWEN_DEBUG_LOG_FILE'] = '1';
    Storage.setRuntimeBaseDir(runtimeBaseDir);
    resetDebugLoggingState();
    setDebugLogSession({ getSessionId: () => debugSid });

    try {
      // 1. Per-entry eviction unlink failure logs at debug level without failing write.
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: idx1,
          estimatedIndexBytes: 20000,
        }),
      ).toBe(true);
      await flushPersistedTranscriptIndexMaintenanceForTest();
      const cache1 = persistedTranscriptIndexCachePath(runtimeBaseDir, fp1);
      const older = new Date(Date.now() - 10_000);
      await fs.utimes(cache1, older, older);

      setPersistedTranscriptIndexEvictUnlinkHookForTest((entryPath) => {
        if (entryPath === cache1) {
          throw Object.assign(new Error('permission denied'), {
            code: 'EACCES',
          });
        }
      });
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: idx2,
          estimatedIndexBytes: 20000,
        }),
      ).toBe(true);
      await flushPersistedTranscriptIndexMaintenanceForTest();
      setPersistedTranscriptIndexEvictUnlinkHookForTest(undefined);

      await vi.waitFor(
        async () => {
          const log = await fs.readFile(
            Storage.getDebugLogPath(debugSid),
            'utf8',
          );
          expect(log).toContain(
            `persisted index cache eviction skipped path=${cache1}:`,
          );
        },
        { timeout: 10_000 },
      );

      // 2. Outer directory prune failure (missing cacheDir on readdir) also
      // logs at debug level without failing write.
      let removedOnce = false;
      setPersistedTranscriptIndexReleaseReadHookForTest(async () => {
        if (!removedOnce) {
          removedOnce = true;
          await fs.rm(cacheDir, { recursive: true, force: true });
        }
      });

      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir,
          index: idx1,
          estimatedIndexBytes: 20000,
        }),
      ).toBe(true);
      await flushPersistedTranscriptIndexMaintenanceForTest();

      await vi.waitFor(
        async () => {
          const log = await fs.readFile(
            Storage.getDebugLogPath(debugSid),
            'utf8',
          );
          expect(log).toContain(
            `persisted index cache prune skipped dir=${cacheDir}:`,
          );
        },
        { timeout: 10_000 },
      );
    } finally {
      setPersistedTranscriptIndexEvictUnlinkHookForTest(undefined);
      setPersistedTranscriptIndexReleaseReadHookForTest(undefined);
      setDebugLogSession(null);
      resetDebugLoggingState();
      Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
      if (prevDebugLogFile === undefined) {
        delete process.env['QWEN_DEBUG_LOG_FILE'];
      } else {
        process.env['QWEN_DEBUG_LOG_FILE'] = prevDebugLogFile;
      }
    }
  });

  it('v4 codec reconstructs bijective physicalRecords via pl/po overrides, rejects rt decompression bombs, and round-trips chunk-only incremental states', async () => {
    const filePath = path.join(tmpDir, 'v4-compact.jsonl');
    await fs.writeFile(filePath, 'x'.repeat(2048), 'utf8');
    const st = await fs.stat(filePath);
    const idx = makeSampleIndex(filePath, {
      snapshotSize: 2048,
      fileIdentity: { dev: st.dev, ino: st.ino },
      lastUpdated: new Date(st.mtimeMs).toISOString(),
    });
    // Make physicalRecords bijective with all 4 segments (sequence 0..3), with
    // segment 2 (a1's second fragment) carrying a different parentUuid/subtype
    // to exercise sparse `po` overrides!
    idx.physicalRecords = [
      { uuid: 'u1', parentUuid: null, type: 'user' },
      { uuid: 'a1', parentUuid: 'u1', type: 'assistant' },
      {
        uuid: 'a1',
        parentUuid: 'u1-alt',
        type: 'assistant',
        subtype: 'ui_telemetry',
      },
      {
        uuid: 'cp1',
        parentUuid: 'a1',
        type: 'system',
        subtype: 'branch_checkpoint',
      },
    ];
    // Exercise rt !== rp and chunk-only incremental state (sha = '').
    idx.replayUuids = ['u1', 'a1'];
    idx.navigationTurns = [
      {
        turnId: 'u1',
        replayPosition: 0,
        kind: 'prompt',
        promptId: 'dp-1',
        finalAssistantRecordId: 'a1',
      },
    ];
    idx.goalStatePositions = [];

    const chunkInc = makeSampleIncrementalState(2048, 'chunk-only-secret');
    chunkInc.prefixSha256 = '';

    const serialized = serializePersistedTranscriptIndex(idx, chunkInc, 12345);
    const bodyObj = JSON.parse(serialized.trimEnd().split('\n')[1]!) as Record<
      string,
      unknown
    >;
    expect(bodyObj['pl']).toBe(4);
    expect(bodyObj['phys']).toBeUndefined();
    expect(Array.isArray(bodyObj['po'])).toBe(true);
    expect((bodyObj['po'] as unknown[]).length).toBe(1);
    expect((bodyObj['inc'] as Record<string, unknown>)['sha']).toBeUndefined();
    expect((bodyObj['inc'] as Record<string, unknown>)['cr']).toBe(
      chunkInc.chunkState!.chunkRoot,
    );

    const hydrated = parsePersistedTranscriptIndex(serialized, filePath);
    expect(hydrated).toBeDefined();
    expect(hydrated!.index).toEqual(idx);
    expect(hydrated!.incrementalState?.prefixSha256).toBe('');
    expect(hydrated!.incrementalState?.chunkDigest).toEqual({
      chunkSize: chunkInc.chunkState!.chunkSize,
      totalLength: chunkInc.chunkState!.totalLength,
      fullChunkHashes: chunkInc.chunkState!.fullChunkHashes,
      chunkRoot: chunkInc.chunkState!.chunkRoot,
    });

    // Decompression-bomb guard: crafted huge run count in `rt` is rejected even
    // with a recomputed valid SHA-256.
    const bombBody = { ...bodyObj, rt: [[0, 999_999_999]] };
    const bombBodyStr = JSON.stringify(bombBody);
    const bombHeader = JSON.parse(serialized.split('\n')[0]!) as Record<
      string,
      unknown
    >;
    const canonicalHdr = JSON.stringify({
      v: bombHeader['v'],
      fp: bombHeader['fp'],
      id: bombHeader['id'],
      sz: bombHeader['sz'],
      lu: bombHeader['lu'],
      est: bombHeader['est'],
    });
    bombHeader['sha256'] = crypto
      .createHash('sha256')
      .update(`${canonicalHdr}\n${bombBodyStr}`, 'utf8')
      .digest('hex');
    expect(
      parsePersistedTranscriptIndex(
        `${JSON.stringify(bombHeader)}\n${bombBodyStr}\n`,
        filePath,
      ),
    ).toBeUndefined();

    // Allocation-bomb guard (R1-1): crafted huge `pl` (2**32) must fail closed
    // to undefined / { kind: 'miss' } rather than throwing RangeError.
    const plBombBodyStr = JSON.stringify({ ...bodyObj, pl: 2 ** 32 });
    const plBombHeader = { ...bombHeader };
    plBombHeader['sha256'] = crypto
      .createHash('sha256')
      .update(`${canonicalHdr}\n${plBombBodyStr}`, 'utf8')
      .digest('hex');
    const plBombRaw = `${JSON.stringify(plBombHeader)}\n${plBombBodyStr}\n`;
    expect(parsePersistedTranscriptIndex(plBombRaw, filePath)).toBeUndefined();
    const bombCachePath = persistedTranscriptIndexCachePath(tmpDir, filePath);
    await fs.mkdir(path.dirname(bombCachePath), { recursive: true });
    await fs.writeFile(bombCachePath, plBombRaw, 'utf8');
    expect(
      await lookupPersistedTranscriptIndex({
        runtimeBaseDir: tmpDir,
        filePath,
        fileIdentity: { dev: st.dev, ino: st.ino },
        snapshotSize: 2048,
        lastUpdated: new Date(st.mtimeMs).toISOString(),
      }),
    ).toEqual({ kind: 'miss' });

    // Decoder/encoder symmetry: decodeChunkDigestFields rejects non-canonical chunk sizes
    // (e.g. 64 or 1024) while accepting canonical PREFIX_CHUNK_SIZE (1 MiB) including non-empty fch.
    const smallChunker = PrefixChunkAccumulator.create(1024);
    smallChunker.update(Buffer.alloc(2048, 0x61));
    const smallState = smallChunker.finalizeState();
    expect(encodeChunkDigestFields(smallState, 2048)).toBeUndefined();
    expect(
      decodeChunkDigestFields(
        {
          cs: 1024,
          cr: smallState.chunkRoot,
          fch: smallState.fullChunkHashes.toString('hex'),
        },
        2048,
      ),
    ).toBeNull();
    expect(
      decodeChunkDigestFields(
        {
          cs: 64,
          cr: 'a'.repeat(64),
          fch: '00'.repeat(32 * (2048 / 64)),
        },
        2048,
      ),
    ).toBeNull();
    const fullChunkSize = PREFIX_CHUNK_SIZE + 512;
    const fullChunker = PrefixChunkAccumulator.create(PREFIX_CHUNK_SIZE);
    fullChunker.update(Buffer.alloc(fullChunkSize, 0x62));
    const fullState = fullChunker.finalizeState();
    const encodedCanonical = encodeChunkDigestFields(fullState, fullChunkSize);
    expect(encodedCanonical?.fch).toHaveLength(64);
    expect(decodeChunkDigestFields(encodedCanonical!, fullChunkSize)).toEqual({
      chunkSize: PREFIX_CHUNK_SIZE,
      totalLength: fullChunkSize,
      fullChunkHashes: fullState.fullChunkHashes,
      chunkRoot: fullState.chunkRoot,
    });

    // Chunk-only persisted cache yields a valid prefix lookup when file grows.
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir: tmpDir,
        index: idx,
        incrementalState: chunkInc,
        estimatedIndexBytes: 12345,
      }),
    ).toBe(true);
    const lookup = await lookupPersistedTranscriptIndex({
      runtimeBaseDir: tmpDir,
      filePath,
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize: 4096,
      lastUpdated: new Date(st.mtimeMs + 1000).toISOString(),
    });
    expect(lookup.kind).toBe('prefix');
    if (lookup.kind === 'prefix') {
      expect(lookup.base.state.prefixSha256).toBe('');
      expect(lookup.base.state.chunkDigest?.chunkRoot).toBe(
        chunkInc.chunkState!.chunkRoot,
      );
    }
  });

  it('prunes .v4.json and .v4.proj.json in independent maxFiles buckets while protecting sibling pairs via keepPrefix (R1-5)', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 2,
      maxTotalBytes: 64 * 1024 * 1024,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(tmpDir);
    await fs.mkdir(cacheDir, { recursive: true });

    const files = [
      path.join(tmpDir, 'prune-pair-a.jsonl'),
      path.join(tmpDir, 'prune-pair-b.jsonl'),
      path.join(tmpDir, 'prune-pair-c.jsonl'),
    ];
    for (const fp of files) {
      await createBackingFile(fp, 2048);
    }

    // Write .v4.json for B (older) and C (middle) first.
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [idxPos, mtimeOffset] of [
      [1, 200],
      [2, 100],
    ] as const) {
      const fp = files[idxPos]!;
      const st = await fs.stat(fp);
      const index = makeSampleIndex(fp, {
        snapshotSize: st.size,
        lastUpdated: new Date(st.mtimeMs).toISOString(),
        fileIdentity: { dev: st.dev, ino: st.ino },
      });
      const incrementalState = makeSampleIncrementalState(st.size);
      expect(
        await writePersistedTranscriptIndex({
          runtimeBaseDir: tmpDir,
          index,
          incrementalState,
          estimatedIndexBytes: 4096,
        }),
      ).toBe(true);
      await flushPersistedTranscriptIndexMaintenanceForTest();
      const p = persistedTranscriptIndexCachePath(tmpDir, fp);
      const t = nowSec - mtimeOffset;
      await fs.utimes(p, t, t);
    }

    // Seed sibling .v4.proj.json files for all three sessions right before
    // writing session A's .v4.json, with session A's projection oldest and C's
    // newest. Writing A's .v4.json triggers prune with keepPrefix = A, which
    // must protect BOTH A's .v4.json AND A's oldest .v4.proj.json while evicting
    // B's .v4.json and B's .v4.proj.json.
    const projPaths = files.map((fp) =>
      persistedTranscriptTurnProjectionCachePath(tmpDir, fp),
    );
    for (let i = 0; i < projPaths.length; i++) {
      await fs.writeFile(projPaths[i]!, `{"proj":${i}}\n`, 'utf8');
      const t = nowSec - (300 - i * 60);
      await fs.utimes(projPaths[i]!, t, t);
    }

    const stA = await fs.stat(files[0]!);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir: tmpDir,
        index: makeSampleIndex(files[0]!, {
          snapshotSize: stA.size,
          lastUpdated: new Date(stA.mtimeMs).toISOString(),
          fileIdentity: { dev: stA.dev, ino: stA.ino },
        }),
        incrementalState: makeSampleIncrementalState(stA.size),
        estimatedIndexBytes: 4096,
      }),
    ).toBe(true);
    await flushPersistedTranscriptIndexMaintenanceForTest();

    const remaining = await fs.readdir(cacheDir);
    const remainingIdx = remaining.filter(
      (n) =>
        n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`) &&
        !n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.proj.json`),
    );
    const remainingProj = remaining.filter((n) =>
      n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.proj.json`),
    );
    // Independent buckets: maxFiles=2 retains 2 .v4.json AND 2 .v4.proj.json (4 total).
    expect(remainingIdx).toHaveLength(2);
    expect(remainingProj).toHaveLength(2);
    // Sibling protection: session A's .v4.proj.json survived despite having the oldest mtime,
    // while session B's .v4.proj.json was evicted instead.
    expect(remainingProj).toContain(path.basename(projPaths[0]!));
    expect(remainingProj).toContain(path.basename(projPaths[2]!));
    expect(remainingProj).not.toContain(path.basename(projPaths[1]!));
  });
});
