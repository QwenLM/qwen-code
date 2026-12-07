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
  setPersistedTranscriptIndexBeforePublishLockHookForTest,
  setPersistedTranscriptIndexBodyDecodeHookForTest,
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

  it('losslessly round-trips TranscriptIndex and prefixSha256 while omitting raw midstate tail bytes', () => {
    const filePath = path.join(tmpDir, 'session.jsonl');
    const tailSecret = 'SECRET_TAIL_FRAGMENT_XYZ_987654321';
    const index = makeSampleIndex(filePath, { snapshotSize: 4111 });
    const inc = makeSampleIncrementalState(index.snapshotSize, tailSecret);
    expect(inc.linearMidstate?.tail.length).toBeGreaterThan(0);

    const serialized = serializePersistedTranscriptIndex(index, inc, 24576);
    // Neither raw plaintext nor hex-encoded tail bytes may appear in cache output.
    expect(serialized).not.toContain(tailSecret);
    expect(serialized).not.toContain(
      Buffer.from(tailSecret, 'utf8').toString('hex'),
    );
    expect(serialized).not.toContain('"lm"');
    expect(serialized).not.toContain('"cs"');

    const hydrated = parsePersistedTranscriptIndex(serialized, filePath);
    expect(hydrated).toBeDefined();
    expect(hydrated!.index).toEqual(index);
    const { linearMidstate: _lm, chunkState: _cs, ...expectedInc } = inc;
    expect(hydrated!.incrementalState).toEqual(expectedInc);
  });

  it('rejects valid-type enum tampering via payload SHA-256 and rejects structural corruption', () => {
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
    // breaking JSON syntax or any field/UUID schema constraint.
    const bodyMutated = JSON.parse(bodyLine!) as Record<string, unknown>;
    const nav = bodyMutated['nav'] as unknown[][];
    expect(nav[0]![2]).toBe(0);
    nav[0]![2] = 1;
    const mutatedRaw = `${headerLine}\n${JSON.stringify(bodyMutated)}\n`;
    expect(parsePersistedTranscriptIndex(mutatedRaw, filePath)).toBeUndefined();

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
    const persisted = await readPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
    });
    expect(persisted?.index.snapshotSize).toBe(st2.size);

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
    const afterTrunc = await readPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
    });
    expect(afterTrunc?.index.snapshotSize).toBe(stTrunc.size);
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
    const persisted = await readPersistedTranscriptIndex({
      runtimeBaseDir,
      filePath,
    });
    expect(persisted?.index.lastUpdated).toBe(newerIso);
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

  it('prunes oldest cache files when maxFiles is exceeded and cleans stale temp, lock, and legacy v1 files', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    setPersistedTranscriptIndexCacheLimitsForTest({
      maxFiles: 2,
      maxTotalBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
    });
    const cacheDir = persistedTranscriptIndexCacheDir(runtimeBaseDir);
    await fs.mkdir(cacheDir, { recursive: true });
    const staleTmp = path.join(cacheDir, '.tmp-stale-1234');
    const staleLock = path.join(cacheDir, 'dead.v2.json.lock');
    const legacyV1 = path.join(cacheDir, 'dead.v1.json');
    await fs.writeFile(staleTmp, 'partial', 'utf8');
    await fs.writeFile(staleLock, '99999\n', 'utf8');
    await fs.writeFile(legacyV1, '{}', 'utf8');
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    await fs.utimes(staleTmp, oldTime, oldTime);
    await fs.utimes(staleLock, oldTime, oldTime);

    const files = ['a.jsonl', 'b.jsonl', 'c.jsonl'].map((f) =>
      path.join(tmpDir, f),
    );
    for (let i = 0; i < files.length; i++) {
      const s = await createBackingFile(files[i]!, 4111);
      const idx = makeSampleIndex(files[i]!, {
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
        files[i]!,
      );
      const t = new Date(Date.now() - (files.length - i) * 5000);
      await fs.utimes(cacheFile, t, t);
    }

    const remaining = (await fs.readdir(cacheDir)).filter((n) =>
      n.endsWith(`.v${PERSISTED_INDEX_CACHE_VERSION}.json`),
    );
    expect(remaining).toHaveLength(2);
    await expect(fs.stat(staleTmp)).rejects.toThrow();
    await expect(fs.stat(staleLock)).rejects.toThrow();
    await expect(fs.stat(legacyV1)).rejects.toThrow();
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
      await readPersistedTranscriptIndex({ runtimeBaseDir, filePath }),
    ).toBeUndefined();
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
    await fs.mkdir(outsideTarget, { recursive: true });
    await fs.symlink(outsideTarget, path.join(altRuntime, 'cache'));
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir: altRuntime,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);
    expect(await fs.readdir(outsideTarget)).toEqual([]);
  });

  it('honors QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE=1 and test disable switch', async () => {
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    const filePath = path.join(tmpDir, 'session.jsonl');
    const s = await createBackingFile(filePath, 4111);
    const idx = makeSampleIndex(filePath, {
      fileIdentity: { dev: s.dev, ino: s.ino },
      snapshotSize: s.size,
      lastUpdated: s.lastUpdated,
    });

    process.env['QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE'] = '1';
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);

    delete process.env['QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE'];
    setPersistedTranscriptIndexCacheDisabledForTest(true);
    expect(
      await writePersistedTranscriptIndex({
        runtimeBaseDir,
        index: idx,
        estimatedIndexBytes: 20000,
      }),
    ).toBe(false);
  });
});
