/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile as realExecFile, execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ARTIFACT_RECORD_SUBTYPES,
  isTranscriptConversationRecord,
  NON_CONVERSATION_RECORD_SUBTYPES,
} from '../utils/transcript-records.js';
import type { ChatRecord } from './chatRecordingService.js';
import { USER_PROMPT_ALLOWED_SUBTYPES } from './last-user-prompt-time.js';
import {
  INDEX_CONTAINER_BASE_BYTES,
  INDEX_ENTRY_BASE_BYTES,
  INDEX_HINT_BASE_BYTES,
  INDEX_MAP_ENTRY_BYTES,
  INDEX_STRING_BYTES,
  RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_BYTES,
  RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_FILES,
  SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
  clearWarmPromptPrefixCache,
  collectPromptTimeScanBatchCandidates,
  estimatePromptScanNodeBytes,
  estimateStringBytes,
  getActivePromptTimeScanBatchLookup,
  getRustPromptTimeScanMinBytes,
  getRustPromptTimeScanMinFiles,
  getWarmPromptPrefixCacheStatsForTesting,
  hasRustPromptTimeScanHelper,
  hasWarmPromptPrefixStateForTesting,
  isMetadataReanchorRecord,
  isPromptTimeSidecarEligibleForFastPath,
  isRustPromptTimeScanDisabled,
  parsePromptScanEnvelope,
  rememberWarmPromptPrefixState,
  resetSessionPromptTimeScannerCacheForTesting,
  runWithPromptTimeScanBatch,
  scanSessionPromptTimesBatchWithRust,
  seedVerifiedPromptPrefixStateAsync,
  setPromptTimeChunkDigestMinBytesForTesting,
  setSessionPromptTimeScanSpawnForTesting,
  startPromptTimeScanBatch,
  tryScanPromptTimeWithRust,
  verifyAndExtendPromptPrefix,
  verifyAndExtendPromptPrefixSha256,
  type PromptScanNode,
  type SessionPromptTimeScanSpawn,
  type WarmPromptPrefixState,
} from './session-prompt-time-scanner.js';
import {
  PREFIX_CHUNK_SIZE,
  Sha256Incremental,
} from './session-transcript-prefix-hash.js';
import {
  buildPromptUuidBloom,
  readSessionPromptTimeSidecarAsync,
  sessionPromptTimeSidecarPath,
} from './session-prompt-time-sidecar.js';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  setSessionScannerExecFileForTesting,
  type SessionScannerExecFile,
} from './session-scanner.js';
import { OpenSslPrefixChunkHasher } from './session-transcript-prefix-hash.js';
import {
  SessionTranscriptPageTooLargeError,
  SessionTranscriptReader,
  SessionTranscriptTooLargeError,
  resetSessionTranscriptIndexCacheForTest,
  setSessionTranscriptAvailableHeapBudgetForTest,
  setSessionTranscriptMaxLineBytesForTest,
  setSessionTranscriptPromptTimeScanModeHookForTest,
  setSessionTranscriptReadStreamBytesHookForTest,
  type PromptTimeScanModeEvent,
} from './session-transcript-reader.js';
import { Storage } from '../config/storage.js';

function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

describe('session-prompt-time-scanner protocol and guards', () => {
  let fakeBinDir: string;
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'QWEN_DISABLE_RUST_SESSION_SCAN',
    'QWEN_DISABLE_RUST_PROMPT_TIME_SCAN',
    'QWEN_PROMPT_TIME_SCAN_MIN_BYTES',
    'QWEN_PROMPT_TIME_SCAN_MIN_FILES',
    'QWEN_DISABLE_RUST_TRANSCRIPT_INDEX',
    'QWEN_HOME',
  ];

  async function makeFakeBinary(name: string): Promise<string> {
    const p = path.join(fakeBinDir, name);
    await fs.writeFile(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return p;
  }

  beforeEach(async () => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    resetSessionPromptTimeScannerCacheForTesting();
    resetSessionScannerCacheForTesting();
    fakeBinDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-prompt-time-fakebin-'),
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetSessionPromptTimeScannerCacheForTesting();
    resetSessionScannerCacheForTesting();
    resetSessionTranscriptIndexCacheForTest();
    setSessionTranscriptMaxLineBytesForTest(undefined);
    setSessionTranscriptAvailableHeapBudgetForTest(undefined);
    setSessionTranscriptPromptTimeScanModeHookForTest(undefined);
    setSessionTranscriptReadStreamBytesHookForTest(undefined);
    await fs.rm(fakeBinDir, { recursive: true, force: true });
  });

  it('honors env switches and validates threshold bounds', () => {
    expect(isRustPromptTimeScanDisabled()).toBe(false);
    expect(getRustPromptTimeScanMinBytes()).toBe(
      RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_BYTES,
    );
    expect(getRustPromptTimeScanMinFiles()).toBe(
      RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_FILES,
    );

    process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'] = '1';
    expect(isRustPromptTimeScanDisabled()).toBe(true);
    process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'] = 'true';
    expect(isRustPromptTimeScanDisabled()).toBe(true);
    delete process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];
    process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = '1';
    expect(isRustPromptTimeScanDisabled()).toBe(true);
    delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];

    process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = '1';
    expect(getRustPromptTimeScanMinBytes()).toBe(0);
    expect(getRustPromptTimeScanMinFiles()).toBe(1);

    process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '-5';
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = 'NaN';
    expect(getRustPromptTimeScanMinBytes()).toBe(
      RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_BYTES,
    );
    expect(getRustPromptTimeScanMinFiles()).toBe(
      RUST_PROMPT_TIME_SCAN_DEFAULT_MIN_FILES,
    );
  });

  it('pins shared index memory-model constants and node estimator against Rust parity', () => {
    expect(INDEX_ENTRY_BASE_BYTES).toBe(256);
    expect(INDEX_HINT_BASE_BYTES).toBe(64);
    expect(INDEX_CONTAINER_BASE_BYTES).toBe(64);
    expect(INDEX_MAP_ENTRY_BYTES).toBe(48);
    expect(INDEX_STRING_BYTES).toBe(2);
    expect(estimateStringBytes('')).toBe(0);
    expect(estimateStringBytes(null)).toBe(0);
    expect(estimateStringBytes('a🚀')).toBe(6);
    expect(
      estimatePromptScanNodeBytes('u1', {
        parentUuid: 'p12',
        conversation: true,
        lastUserPromptAt: '2026-12-09T01:00:00.000Z',
      }),
    ).toBe(432 + 2 * 4 + 3 * 2 + 24 * 2);
  });

  it('short-circuits lone UTF-16 surrogates to fallback without spawning', async () => {
    const fakeBin = await makeFakeBinary('bin-surrogate');
    const spawnSpy = vi.fn();
    setSessionPromptTimeScanSpawnForTesting(
      spawnSpy as unknown as SessionPromptTimeScanSpawn,
    );
    const result = await scanSessionPromptTimesBatchWithRust(
      [
        {
          key: 'bad\uD800key',
          filePath: '/tmp/a.jsonl',
          expectedSessionId: 's1',
          expectedSize: 10,
        },
        {
          key: 'k2',
          filePath: '/tmp/\uDC00bad.jsonl',
          expectedSessionId: 's2',
          expectedSize: 10,
        },
      ],
      {
        maxLineBytes: 1024,
        maxIndexBytes: 1024 * 1024,
        binaryPath: fakeBin,
      },
    );
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(result?.get('bad\uD800key')).toEqual({
      key: 'bad\uD800key',
      status: 'fallback',
    });
    expect(result?.get('k2')).toEqual({ key: 'k2', status: 'fallback' });
  });

  it('retires helper permanently on exit code 2/126/127 and ENOENT, but NOT on exit 1 or malformed protocol', async () => {
    const binTransient = await makeFakeBinary('bin-transient');
    const binExit2 = await makeFakeBinary('bin-exit2');
    const binEnoent = await makeFakeBinary('bin-enoent');
    // 1. Exit code 1 (transient) does NOT retire.
    let spawnCount = 0;
    setSessionPromptTimeScanSpawnForTesting((() => {
      spawnCount += 1;
      const child = createFakeChild();
      queueMicrotask(() => {
        child.stdout.end();
        child.emit('close', 1, null);
      });
      return child;
    }) as unknown as SessionPromptTimeScanSpawn);

    const req = [
      {
        key: 'k1',
        filePath: '/tmp/a.jsonl',
        expectedSessionId: 's1',
        expectedSize: 100,
      },
    ];
    const opts = {
      maxLineBytes: 1024,
      maxIndexBytes: 1024 * 1024,
      binaryPath: binTransient,
    };
    expect(
      await scanSessionPromptTimesBatchWithRust(req, opts),
    ).toBeUndefined();
    expect(
      await scanSessionPromptTimesBatchWithRust(req, opts),
    ).toBeUndefined();
    expect(spawnCount).toBe(2);

    // 2. Exit code 2 (permanent usage/version mismatch) DOES retire.
    spawnCount = 0;
    setSessionPromptTimeScanSpawnForTesting((() => {
      spawnCount += 1;
      const child = createFakeChild();
      queueMicrotask(() => {
        child.stdout.end();
        child.emit('close', 2, null);
      });
      return child;
    }) as unknown as SessionPromptTimeScanSpawn);
    const permOpts = { ...opts, binaryPath: binExit2 };
    expect(
      await scanSessionPromptTimesBatchWithRust(req, permOpts),
    ).toBeUndefined();
    expect(
      await scanSessionPromptTimesBatchWithRust(req, permOpts),
    ).toBeUndefined();
    expect(spawnCount).toBe(1);
    expect(hasRustPromptTimeScanHelper(binExit2)).toBe(false);

    // 3. ENOENT spawn error retires.
    spawnCount = 0;
    setSessionPromptTimeScanSpawnForTesting((() => {
      spawnCount += 1;
      const child = createFakeChild();
      queueMicrotask(() => {
        const err = Object.assign(new Error('missing'), { code: 'ENOENT' });
        child.emit('error', err);
      });
      return child;
    }) as unknown as SessionPromptTimeScanSpawn);
    const enoentOpts = { ...opts, binaryPath: binEnoent };
    expect(
      await scanSessionPromptTimesBatchWithRust(req, enoentOpts),
    ).toBeUndefined();
    expect(
      await scanSessionPromptTimesBatchWithRust(req, enoentOpts),
    ).toBeUndefined();
    expect(spawnCount).toBe(1);
  });

  it('rejects malformed frames, invalid SHA-256, invalid Bloom, duplicate keys, and missing done', async () => {
    const binProto = await makeFakeBinary('bin-proto');
    const validSha = 'a'.repeat(64);
    const validBloom = buildPromptUuidBloom(['u1'], 1)!;
    const badStreams = [
      // Missing header
      `{"type":"result","key":"k1","status":"empty","estimatedBytes":400}\n{"type":"done"}\n`,
      // Missing done
      `{"version":1,"type":"header"}\n{"type":"result","key":"k1","status":"empty","estimatedBytes":400}\n`,
      // Duplicate done
      `{"version":1,"type":"header"}\n{"type":"result","key":"k1","status":"empty","estimatedBytes":400}\n{"type":"done"}\n{"type":"done"}\n`,
      // Duplicate key
      `{"version":1,"type":"header"}\n{"type":"result","key":"k1","status":"empty","estimatedBytes":400}\n{"type":"result","key":"k1","status":"empty","estimatedBytes":400}\n{"type":"done"}\n`,
      // Unknown key
      `{"version":1,"type":"header"}\n{"type":"result","key":"unknown","status":"empty","estimatedBytes":400}\n{"type":"done"}\n`,
      // Bad SHA-256
      `{"version":1,"type":"header"}\n${JSON.stringify({ type: 'result', key: 'k1', status: 'ok', lastUserPromptAt: null, leafUuid: 'u1', firstRecordOwner: { sessionId: 's1' }, prefixSha256: 'not-hex', estimatedBytes: 400 })}\n{"type":"done"}\n`,
      // Bad Bloom
      `{"version":1,"type":"header"}\n${JSON.stringify({ type: 'result', key: 'k1', status: 'ok', lastUserPromptAt: null, leafUuid: 'u1', firstRecordOwner: { sessionId: 's1' }, prefixSha256: validSha, prefixUuidBloom: { bits: '!!!', hashes: 7, count: 1 }, estimatedBytes: 400 })}\n{"type":"done"}\n`,
      // Missing estimatedBytes on ok
      `{"version":1,"type":"header"}\n${JSON.stringify({ type: 'result', key: 'k1', status: 'ok', lastUserPromptAt: null, leafUuid: 'u1', firstRecordOwner: { sessionId: 's1' }, prefixSha256: validSha, prefixUuidBloom: validBloom })}\n{"type":"done"}\n`,
    ];

    for (const stream of badStreams) {
      let spawned = false;
      setSessionPromptTimeScanSpawnForTesting((() => {
        spawned = true;
        const child = createFakeChild();
        queueMicrotask(() => {
          child.stdout.end(stream);
          child.emit('close', 0, null);
        });
        return child;
      }) as unknown as SessionPromptTimeScanSpawn);

      const res = await scanSessionPromptTimesBatchWithRust(
        [
          {
            key: 'k1',
            filePath: '/tmp/a.jsonl',
            expectedSessionId: 's1',
            expectedSize: 100,
          },
        ],
        {
          maxLineBytes: 1024,
          maxIndexBytes: 1024 * 1024,
          binaryPath: binProto,
        },
      );
      expect(spawned).toBe(true);
      expect(res).toBeUndefined();
    }
    // Protocol errors must not retire the binary.
    expect(hasRustPromptTimeScanHelper(binProto)).toBe(true);
  });

  it('kills stalled helper via inactivity watchdog and honors AbortSignal without retiring binary', async () => {
    const binStall = await makeFakeBinary('bin-stall');
    const binAbort = await makeFakeBinary('bin-abort');
    vi.useFakeTimers();
    const stalledChild = createFakeChild();
    setSessionPromptTimeScanSpawnForTesting(
      (() => stalledChild) as unknown as SessionPromptTimeScanSpawn,
    );
    const pendingTimeout = scanSessionPromptTimesBatchWithRust(
      [
        {
          key: 'k1',
          filePath: '/tmp/a.jsonl',
          expectedSessionId: 's1',
          expectedSize: 100,
        },
      ],
      {
        maxLineBytes: 1024,
        maxIndexBytes: 1024 * 1024,
        binaryPath: binStall,
      },
    );
    await vi.advanceTimersByTimeAsync(SESSION_SCAN_INACTIVITY_TIMEOUT_MS + 50);
    expect(await pendingTimeout).toBeUndefined();
    expect(stalledChild.kill).toHaveBeenCalledWith('SIGKILL');
    expect(hasRustPromptTimeScanHelper(binStall)).toBe(true);

    vi.useRealTimers();
    const abortChild = createFakeChild();
    setSessionPromptTimeScanSpawnForTesting(
      (() => abortChild) as unknown as SessionPromptTimeScanSpawn,
    );
    const ac = new AbortController();
    const pendingAbort = scanSessionPromptTimesBatchWithRust(
      [
        {
          key: 'k1',
          filePath: '/tmp/a.jsonl',
          expectedSessionId: 's1',
          expectedSize: 100,
        },
      ],
      {
        maxLineBytes: 1024,
        maxIndexBytes: 1024 * 1024,
        binaryPath: binAbort,
        signal: ac.signal,
      },
    );
    ac.abort(new DOMException('cancelled', 'AbortError'));
    expect(await pendingAbort).toBeUndefined();
    expect(abortChild.kill).toHaveBeenCalledWith('SIGKILL');
    expect(hasRustPromptTimeScanHelper(binAbort)).toBe(true);
  });

  it('batch lookup validates monotonic estimatedBytes across live-heap drift and disposes cleanly', async () => {
    const binBatch = await makeFakeBinary('bin-batch');
    const validSha = 'b'.repeat(64);
    const validBloom = buildPromptUuidBloom(['u1'], 1)!;
    const child = createFakeChild();
    setSessionPromptTimeScanSpawnForTesting(
      (() => child) as unknown as SessionPromptTimeScanSpawn,
    );
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = '1';
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';

    const id1 = {
      filePath: '/tmp/s1.jsonl',
      expectedSessionId: 's1',
      size: 512,
      dev: 1,
      ino: 101,
      lastUpdated: '2026-12-09T00:00:00.000Z',
    };
    const id2 = {
      filePath: '/tmp/s2.jsonl',
      expectedSessionId: 's2',
      size: 512,
      dev: 1,
      ino: 102,
      lastUpdated: '2026-12-09T00:00:00.000Z',
    };
    const batch = startPromptTimeScanBatch([id1, id2], {
      maxLineBytes: 32 * 1024 * 1024,
      maxIndexBuildBytes: 100_000,
      binaryPath: binBatch,
    });
    expect(batch).toBeDefined();
    expect(batch!.lookup.wasIncluded('/tmp/s1.jsonl')).toBe(true);
    expect(batch!.lookup.wasIncluded('/tmp/not-in-batch.jsonl')).toBe(false);

    queueMicrotask(() => {
      child.stdout.write('{"version":1,"type":"header"}\n');
      child.stdout.write(
        JSON.stringify({
          type: 'result',
          key: id1.filePath,
          status: 'ok',
          lastUserPromptAt: '2026-12-09T01:00:00.000Z',
          leafUuid: 'u1',
          firstRecordOwner: { sessionId: 's1', cwd: '/ws' },
          prefixSha256: validSha,
          prefixUuidBloom: validBloom,
          estimatedBytes: 1200,
        }) + '\n',
      );
      child.stdout.write(
        JSON.stringify({
          type: 'result',
          key: id2.filePath,
          status: 'ok',
          lastUserPromptAt: '2026-12-09T02:00:00.000Z',
          leafUuid: 'u2',
          firstRecordOwner: { sessionId: 's2', cwd: '/ws' },
          prefixSha256: validSha,
          prefixUuidBloom: validBloom,
          estimatedBytes: 80_000,
        }) + '\n',
      );
      child.stdout.end('{"type":"done"}\n');
      child.emit('close', 0, null);
    });

    await runWithPromptTimeScanBatch(batch!.lookup, async () => {
      expect(getActivePromptTimeScanBatchLookup()).toBe(batch!.lookup);
      // Slight live-heap drop (100_000 -> 90_000) still accepts estimatedBytes=1200.
      const hit = await batch!.lookup.get(id1, {
        maxLineBytes: 32 * 1024 * 1024,
        maxIndexBuildBytes: 90_000,
      });
      expect(hit?.status).toBe('ok');
      // Tightened budget (50_000 < estimatedBytes=80_000) must fail closed.
      const rejected = await batch!.lookup.get(id2, {
        maxLineBytes: 32 * 1024 * 1024,
        maxIndexBuildBytes: 50_000,
      });
      expect(rejected).toBeUndefined();
    });
    batch!.dispose();
  });

  it('rejects a batch lookup whose file identity drifted since collection', async () => {
    const bin = await makeFakeBinary('bin-identity');
    const child = createFakeChild();
    setSessionPromptTimeScanSpawnForTesting(
      (() => child) as unknown as SessionPromptTimeScanSpawn,
    );
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = '1';
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
    const identity = {
      filePath: '/tmp/identity.jsonl',
      expectedSessionId: 's-identity',
      size: 512,
      dev: 1,
      ino: 301,
      lastUpdated: '2026-12-09T00:00:00.000Z',
    };
    const batch = startPromptTimeScanBatch([identity], {
      maxLineBytes: 32 * 1024 * 1024,
      maxIndexBuildBytes: 100_000,
      binaryPath: bin,
    });
    expect(batch).toBeDefined();
    queueMicrotask(() => {
      child.stdout.write('{"version":1,"type":"header"}\n');
      child.stdout.write(
        JSON.stringify({
          type: 'result',
          key: identity.filePath,
          status: 'ok',
          lastUserPromptAt: '2026-12-09T01:00:00.000Z',
          leafUuid: 'u1',
          firstRecordOwner: { sessionId: identity.expectedSessionId },
          prefixSha256: 'c'.repeat(64),
          prefixUuidBloom: buildPromptUuidBloom(['u1'], 1),
          estimatedBytes: 1200,
        }) + '\n',
      );
      child.stdout.end('{"type":"done"}\n');
      child.emit('close', 0, null);
    });
    const limits = {
      maxLineBytes: 32 * 1024 * 1024,
      maxIndexBuildBytes: 100_000,
    };
    try {
      // Positive control: the exact collected identity is served.
      await expect(batch!.lookup.get(identity, limits)).resolves.toMatchObject({
        status: 'ok',
      });
    } finally {
      batch!.dispose();
    }

    // Each drift dimension must fail closed on its own.
    for (const drift of [
      { size: identity.size + 1 },
      { ino: identity.ino + 1 },
      { dev: identity.dev + 1 },
      { lastUpdated: '2026-12-09T00:00:01.000Z' },
      { expectedSessionId: 'other-session' },
    ]) {
      const driftBin = await makeFakeBinary('bin-identity-drift');
      const driftChild = createFakeChild();
      setSessionPromptTimeScanSpawnForTesting(
        (() => driftChild) as unknown as SessionPromptTimeScanSpawn,
      );
      const driftBatch = startPromptTimeScanBatch([identity], {
        maxLineBytes: 32 * 1024 * 1024,
        maxIndexBuildBytes: 100_000,
        binaryPath: driftBin,
      });
      expect(driftBatch).toBeDefined();
      queueMicrotask(() => {
        driftChild.stdout.write('{"version":1,"type":"header"}\n');
        driftChild.stdout.write(
          JSON.stringify({
            type: 'result',
            key: identity.filePath,
            status: 'ok',
            lastUserPromptAt: '2026-12-09T01:00:00.000Z',
            leafUuid: 'u1',
            firstRecordOwner: { sessionId: identity.expectedSessionId },
            prefixSha256: 'c'.repeat(64),
            prefixUuidBloom: buildPromptUuidBloom(['u1'], 1),
            estimatedBytes: 1200,
          }) + '\n',
        );
        driftChild.stdout.end('{"type":"done"}\n');
        driftChild.emit('close', 0, null);
      });
      try {
        await expect(
          driftBatch!.lookup.get({ ...identity, ...drift }, limits),
        ).resolves.toBeUndefined();
      } finally {
        driftBatch!.dispose();
      }
    }
  });

  it('keeps an unverifiable inode out of the batch on non-Windows', async () => {
    if (process.platform === 'win32') return;
    const bin = await makeFakeBinary('bin-inode');
    setSessionPromptTimeScanSpawnForTesting((() =>
      createFakeChild()) as unknown as SessionPromptTimeScanSpawn);
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = '1';
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
    const base = {
      filePath: '/tmp/inode.jsonl',
      expectedSessionId: 's-inode',
      size: 512,
      dev: 1,
      lastUpdated: '2026-12-09T00:00:00.000Z',
    };
    const opts = {
      maxLineBytes: 32 * 1024 * 1024,
      maxIndexBuildBytes: 100_000,
      binaryPath: bin,
    };
    // ino 0 cannot be verified, so the only candidate is dropped and no batch starts.
    expect(
      startPromptTimeScanBatch([{ ...base, ino: 0 }], opts),
    ).toBeUndefined();
    // Positive control: a verifiable inode does start a batch.
    const ok = startPromptTimeScanBatch([{ ...base, ino: 401 }], opts);
    expect(ok).toBeDefined();
    ok!.dispose();
  });

  it('does not start a batch below both the min-files and min-bytes thresholds', async () => {
    const bin = await makeFakeBinary('bin-min-gate');
    setSessionPromptTimeScanSpawnForTesting((() =>
      createFakeChild()) as unknown as SessionPromptTimeScanSpawn);
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = '8';
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = String(1024 * 1024);
    const small = [0, 1].map((i) => ({
      filePath: `/tmp/small-${i}.jsonl`,
      expectedSessionId: `s-small-${i}`,
      size: 512,
      dev: 1,
      ino: 501 + i,
      lastUpdated: '2026-12-09T00:00:00.000Z',
    }));
    const opts = {
      maxLineBytes: 32 * 1024 * 1024,
      maxIndexBuildBytes: 100_000,
      binaryPath: bin,
    };
    expect(startPromptTimeScanBatch(small, opts)).toBeUndefined();
    // Positive control: crossing the byte threshold alone starts a batch.
    const big = small.map((s) => ({ ...s, size: 1024 * 1024 }));
    const byBytes = startPromptTimeScanBatch(big, opts);
    expect(byBytes).toBeDefined();
    byBytes!.dispose();
    // Positive control: crossing the file-count threshold alone starts a batch.
    const many = Array.from({ length: 8 }, (_, i) => ({
      ...small[0]!,
      filePath: `/tmp/many-${i}.jsonl`,
      expectedSessionId: `s-many-${i}`,
      ino: 601 + i,
    }));
    const byCount = startPromptTimeScanBatch(many, opts);
    expect(byCount).toBeDefined();
    byCount!.dispose();
  });

  it('evicts the batch slot that would exceed the retained-bytes cap', async () => {
    const bin = await makeFakeBinary('bin-retained-cap');
    const child = createFakeChild();
    setSessionPromptTimeScanSpawnForTesting(
      (() => child) as unknown as SessionPromptTimeScanSpawn,
    );
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = '1';
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
    const identities = Array.from({ length: 9 }, (_, i) => ({
      filePath: `/tmp/retained-${i}.jsonl`,
      expectedSessionId: `s-retained-${i}`,
      size: 512,
      dev: 1,
      ino: 701 + i,
      lastUpdated: '2026-12-09T00:00:00.000Z',
    }));
    const batch = startPromptTimeScanBatch(identities, {
      maxLineBytes: 32 * 1024 * 1024,
      maxIndexBuildBytes: 100_000,
      binaryPath: bin,
    });
    expect(batch).toBeDefined();
    // Each frame is padded to 1.9 M chars, so the accounting charges
    // 256 + 1_900_000 * 2 = 3_800_256 bytes: eight fit under the 32 MiB cap
    // (30_402_048) and the ninth (34_202_304) must be evicted.
    const frameFor = (id: (typeof identities)[number]) => {
      const frame = JSON.stringify({
        type: 'result',
        key: id.filePath,
        status: 'ok',
        lastUserPromptAt: '2026-12-09T01:00:00.000Z',
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: id.expectedSessionId, cwd: '/ws' },
        prefixSha256: 'd'.repeat(64),
        prefixUuidBloom: buildPromptUuidBloom(['u1'], 1),
        estimatedBytes: 1200,
      });
      const pad = 1_900_000 - frame.length;
      expect(pad).toBeGreaterThan(0);
      const padded = frame.replace(
        '"cwd":"/ws"',
        `"cwd":"/ws${'x'.repeat(pad)}"`,
      );
      expect(padded.length).toBe(1_900_000);
      return padded;
    };
    queueMicrotask(() => {
      child.stdout.write('{"version":1,"type":"header"}\n');
      for (const id of identities) child.stdout.write(frameFor(id) + '\n');
      child.stdout.end('{"type":"done"}\n');
      child.emit('close', 0, null);
    });
    const limits = {
      maxLineBytes: 32 * 1024 * 1024,
      maxIndexBuildBytes: 100_000,
    };
    try {
      for (const [i, id] of identities.entries()) {
        const got = await batch!.lookup.get(id, limits);
        if (i < 8) {
          expect(got?.status).toBe('ok');
        } else {
          expect(got).toBeUndefined();
        }
      }
    } finally {
      batch!.dispose();
    }
  });

  it('unblocks tryScanPromptTimeWithRust immediately when caller signal aborts during a pending batch', async () => {
    const binStall = await makeFakeBinary('bin-batch-abort');
    const stalledChild = createFakeChild();
    setSessionPromptTimeScanSpawnForTesting(
      (() => stalledChild) as unknown as SessionPromptTimeScanSpawn,
    );
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = '1';
    process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';

    const identity = {
      filePath: '/tmp/stalled.jsonl',
      expectedSessionId: 's-stalled',
      size: 512,
      dev: 1,
      ino: 201,
      lastUpdated: '2026-12-09T00:00:00.000Z',
    };
    const batch = startPromptTimeScanBatch([identity], {
      maxLineBytes: 32 * 1024 * 1024,
      maxIndexBuildBytes: 100_000,
      binaryPath: binStall,
    });
    expect(batch).toBeDefined();

    const callerAbort = new AbortController();
    try {
      await runWithPromptTimeScanBatch(batch!.lookup, async () => {
        const pending = tryScanPromptTimeWithRust({
          filePath: identity.filePath,
          expectedSessionId: identity.expectedSessionId,
          snapshotSize: identity.size,
          dev: identity.dev,
          ino: identity.ino,
          lastUpdated: identity.lastUpdated,
          maxLineBytes: 32 * 1024 * 1024,
          maxIndexBuildBytes: 100_000,
          signal: callerAbort.signal,
        });
        queueMicrotask(() =>
          callerAbort.abort(new DOMException('caller gone', 'AbortError')),
        );
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      });
    } finally {
      batch!.dispose();
    }
  });

  it('collectPromptTimeScanBatchCandidates respects AbortSignal and skips failures', async () => {
    const ac = new AbortController();
    const result = await collectPromptTimeScanBatchCandidates(
      ['a', 'b'],
      async () => undefined,
      { signal: ac.signal },
    );
    expect(result).toEqual([]);
    ac.abort();
    expect(
      await collectPromptTimeScanBatchCandidates(
        ['a'],
        async () => {
          throw new Error('should not run');
        },
        { signal: ac.signal },
      ),
    ).toEqual([]);
  });
});

const realBinary = resolveSessionScanner();
const describeRealHelper = realBinary ? describe : describe.skip;
if (!realBinary) {
  process.stderr.write(
    'Skipping native prompt-time parity tests: qwen-session-scan is disabled or unavailable.\n',
  );
}

describeRealHelper(
  'session-prompt-time-scanner real-helper dual-track parity',
  () => {
    let tmpRoot: string;
    let workspaceDir: string;
    let homeRust: string;
    let homeJs: string;
    const savedEnv: Record<string, string | undefined> = {};
    const envKeys = [
      'QWEN_HOME',
      'QWEN_DISABLE_RUST_SESSION_SCAN',
      'QWEN_DISABLE_RUST_PROMPT_TIME_SCAN',
      'QWEN_PROMPT_TIME_SCAN_MIN_BYTES',
      'QWEN_PROMPT_TIME_SCAN_MIN_FILES',
      'QWEN_DISABLE_RUST_TRANSCRIPT_INDEX',
    ];

    beforeEach(async () => {
      for (const k of envKeys) {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
      resetSessionPromptTimeScannerCacheForTesting();
      resetSessionScannerCacheForTesting();
      resetSessionTranscriptIndexCacheForTest();
      tmpRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-prompt-time-parity-'),
      );
      workspaceDir = path.join(tmpRoot, 'ws');
      homeRust = path.join(tmpRoot, 'home-rust');
      homeJs = path.join(tmpRoot, 'home-js');
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(homeRust, { recursive: true });
      await fs.mkdir(homeJs, { recursive: true });
    });

    afterEach(async () => {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      resetSessionPromptTimeScannerCacheForTesting();
      resetSessionScannerCacheForTesting();
      resetSessionTranscriptIndexCacheForTest();
      setSessionTranscriptMaxLineBytesForTest(undefined);
      setSessionTranscriptAvailableHeapBudgetForTest(undefined);
      setSessionTranscriptPromptTimeScanModeHookForTest(undefined);
      setSessionTranscriptReadStreamBytesHookForTest(undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    async function writeTranscript(
      qwenHome: string,
      sessionId: string,
      content: string | Buffer,
    ): Promise<{ filePath: string; chatsDir: string }> {
      process.env['QWEN_HOME'] = qwenHome;
      const storage = new Storage(workspaceDir);
      const chatsDir = path.join(storage.getProjectDir(), 'chats');
      await fs.mkdir(chatsDir, { recursive: true });
      const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
      await fs.writeFile(filePath, content);
      return { filePath, chatsDir };
    }

    async function compareDualTrack(
      sessionId: string,
      content: string | Buffer,
      options: {
        expectRustStatus?: string;
        maxLineBytes?: number;
        heapBudget?: number;
      } = {},
    ) {
      const rustSetup = await writeTranscript(homeRust, sessionId, content);
      const jsSetup = await writeTranscript(homeJs, sessionId, content);

      if (options.expectRustStatus) {
        const st = await fs.stat(rustSetup.filePath);
        const wire = await scanSessionPromptTimesBatchWithRust(
          [
            {
              key: rustSetup.filePath,
              filePath: rustSetup.filePath,
              expectedSessionId: sessionId,
              expectedSize: st.size,
              expectedDev: st.dev,
              expectedIno: st.ino,
            },
          ],
          {
            maxLineBytes: options.maxLineBytes ?? 32 * 1024 * 1024,
            maxIndexBytes: options.heapBudget ?? 512 * 1024 * 1024,
          },
        );
        const frame = wire?.get(rustSetup.filePath);
        expect(frame?.status).toBe(options.expectRustStatus);

        // Cross-language budget parity: the native frame's estimatedBytes must
        // equal the JS memory model summed over the same fixture's first-wins
        // nodes. Both sides re-encode the model independently, so a unilateral
        // constant edit on either side has to break this assertion.
        if (
          frame &&
          (frame.status === 'ok' ||
            frame.status === 'managed' ||
            frame.status === 'empty' ||
            frame.status === 'session_mismatch')
        ) {
          const jsNodes = new Map<string, PromptScanNode>();
          for (const line of content.toString('utf8').split('\n')) {
            const text = line.trim();
            if (text.length === 0) continue;
            const envelope = parsePromptScanEnvelope(JSON.parse(text));
            if (!envelope || jsNodes.has(envelope.uuid)) continue;
            jsNodes.set(envelope.uuid, {
              parentUuid: envelope.parentUuid,
              conversation: isTranscriptConversationRecord(envelope),
              ...(isMetadataReanchorRecord(envelope)
                ? { metadataReanchor: true }
                : {}),
              ...(envelope.lastUserPromptAt !== undefined
                ? { lastUserPromptAt: envelope.lastUserPromptAt }
                : {}),
            });
          }
          let expectedBytes =
            INDEX_ENTRY_BASE_BYTES +
            INDEX_CONTAINER_BASE_BYTES * 2 +
            estimateStringBytes(rustSetup.filePath);
          for (const [uuid, node] of jsNodes) {
            expectedBytes += estimatePromptScanNodeBytes(uuid, node);
          }
          expect(frame.estimatedBytes).toBe(expectedBytes);
        }
      }

      const runArm = async (qwenHome: string, useRust: boolean) => {
        process.env['QWEN_HOME'] = qwenHome;
        if (useRust) {
          delete process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];
          process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
        } else {
          process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'] = '1';
          delete process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'];
        }
        setSessionTranscriptMaxLineBytesForTest(options.maxLineBytes);
        setSessionTranscriptAvailableHeapBudgetForTest(options.heapBudget);
        resetSessionTranscriptIndexCacheForTest();
        const modes: PromptTimeScanModeEvent[] = [];
        setSessionTranscriptPromptTimeScanModeHookForTest((e) => modes.push(e));
        const reader = new SessionTranscriptReader(workspaceDir);
        let ts: string | undefined;
        let err: unknown;
        try {
          ts = await reader.getLastUserPromptAt(sessionId, 'active', {
            validateFirstRecord: () => true,
          });
        } catch (e) {
          err = e;
        }
        const chatsDir = useRust ? rustSetup.chatsDir : jsSetup.chatsDir;
        const sidecar = await readSessionPromptTimeSidecarAsync(
          sessionPromptTimeSidecarPath(chatsDir, sessionId),
        );
        return { ts, err, sidecar, modes };
      };

      const js = await runArm(homeJs, false);
      const rust = await runArm(homeRust, true);

      if (js.err) {
        expect(rust.err).toBeDefined();
        expect((rust.err as Error).name).toBe((js.err as Error).name);
      } else {
        expect(rust.err).toBeUndefined();
        expect(rust.ts).toBe(js.ts);
      }
      expect(rust.modes.map((m) => m.mode)).toEqual(
        js.modes.map((m) => m.mode),
      );
      if (js.sidecar) {
        expect(rust.sidecar).toBeDefined();
        expect({
          lastUserPromptAt: rust.sidecar!.lastUserPromptAt,
          leafUuid: rust.sidecar!.leafUuid,
          anchorLeafUuid: rust.sidecar!.anchorLeafUuid,
          firstRecordOwner: rust.sidecar!.firstRecordOwner,
          prefixSha256: rust.sidecar!.prefixSha256,
          prefixUuidBloom: rust.sidecar!.prefixUuidBloom,
          managed: rust.sidecar!.managed,
        }).toEqual({
          lastUserPromptAt: js.sidecar.lastUserPromptAt,
          leafUuid: js.sidecar.leafUuid,
          anchorLeafUuid: js.sidecar.anchorLeafUuid,
          firstRecordOwner: js.sidecar.firstRecordOwner,
          prefixSha256: js.sidecar.prefixSha256,
          prefixUuidBloom: js.sidecar.prefixUuidBloom,
          managed: js.sidecar.managed,
        });
      } else {
        expect(rust.sidecar).toBeUndefined();
      }
      return { js, rust };
    }

    it('matches JS byte-for-byte on active chain, rewind, duplicate UUID first-wins, emoji UUID Bloom, and metadata re-anchor', async () => {
      const sid = '11111111-1111-4111-8111-111111111101';
      const content =
        [
          {
            uuid: 'u-root-🚀',
            parentUuid: null,
            sessionId: sid,
            cwd: workspaceDir,
            type: 'user',
            timestamp: '2026-12-09T10:00:00+08:00',
          },
          {
            uuid: 'a-1',
            parentUuid: 'u-root-🚀',
            sessionId: sid,
            cwd: workspaceDir,
            type: 'assistant',
            timestamp: '2026-12-09T02:00:05.000Z',
          },
          // Abandoned branch with newer user prompt.
          {
            uuid: 'u-abandoned',
            parentUuid: 'a-1',
            sessionId: sid,
            cwd: workspaceDir,
            type: 'user',
            timestamp: '2026-12-09T05:00:00.000Z',
          },
          // Duplicate UUID must preserve first-wins timestamp (02:00:00.000Z, not 09:00:00.000Z).
          {
            uuid: 'u-root-🚀',
            parentUuid: null,
            sessionId: sid,
            cwd: workspaceDir,
            type: 'user',
            timestamp: '2026-12-09T09:00:00.000Z',
          },
          // Rewind branch anchored on a-1, followed by chained custom_title + session_source.
          {
            uuid: 'a-active',
            parentUuid: 'a-1',
            sessionId: sid,
            cwd: workspaceDir,
            type: 'assistant',
            timestamp: '2026-12-09T02:01:00.000Z',
          },
          {
            uuid: 'meta-title',
            parentUuid: 'a-active',
            sessionId: sid,
            cwd: workspaceDir,
            type: 'system',
            subtype: 'custom_title',
            timestamp: '2026-12-09T02:02:00.000Z',
          },
          {
            uuid: 'meta-source',
            parentUuid: 'meta-title',
            sessionId: sid,
            cwd: workspaceDir,
            type: 'system',
            subtype: 'session_source',
            timestamp: '2026-12-09T02:03:00.000Z',
          },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n';

      const { rust } = await compareDualTrack(sid, content, {
        expectRustStatus: 'ok',
      });
      expect(rust.ts).toBe('2026-12-09T02:00:00.000Z');
      expect(rust.sidecar?.leafUuid).toBe('a-active');
      expect(rust.sidecar?.anchorLeafUuid).toBe('meta-source');
      expect(rust.sidecar?.prefixSha256).toBe(
        crypto.createHash('sha256').update(content).digest('hex'),
      );
    });

    it('matches JS across all USER_PROMPT_ALLOWED_SUBTYPES, excluded subtypes, provenance/forkedFrom/agentId/isSidechain, and NON_CONVERSATION/ARTIFACT subtypes', async () => {
      // 1. Every allowed user subtype must be recognized natively in Rust.
      // Hardcoded so removing a member from the exported set cannot also
      // remove the fixture that would have caught it.
      const allowedSubtypeLiterals = [
        'mid_turn_user_message',
        'realtime_message',
        'agent_mention',
      ] as const;
      expect([...USER_PROMPT_ALLOWED_SUBTYPES].sort()).toEqual(
        [...allowedSubtypeLiterals].sort(),
      );
      for (const [idx, allowedSubtype] of allowedSubtypeLiterals.entries()) {
        const sid = `22222222-2222-4222-8222-22222222000${idx}`;
        const ts = `2026-12-09T03:0${idx}:00.000Z`;
        const content =
          JSON.stringify({
            uuid: `u-${idx}`,
            parentUuid: null,
            sessionId: sid,
            cwd: workspaceDir,
            type: 'user',
            subtype: allowedSubtype,
            provenance: 'real_user',
            isSidechain: false,
            timestamp: ts,
          }) + '\n';
        const { rust } = await compareDualTrack(sid, content, {
          expectRustStatus: 'ok',
        });
        expect(rust.ts).toBe(ts);
      }

      // 2. Excluded user markers (even null forkedFrom/agentId, cron/notification subtypes, non-real_user provenance, isSidechain=true).
      const sidEx = '22222222-2222-4222-8222-222222220099';
      const records: Array<Record<string, unknown>> = [
        {
          uuid: 'u-base',
          parentUuid: null,
          sessionId: sidEx,
          cwd: workspaceDir,
          type: 'user',
          timestamp: '2026-12-09T01:00:00.000Z',
        },
        {
          uuid: 'u-fork-null',
          parentUuid: 'u-base',
          sessionId: sidEx,
          type: 'user',
          forkedFrom: null,
          timestamp: '2026-12-09T02:00:00.000Z',
        },
        {
          uuid: 'u-agent-null',
          parentUuid: 'u-fork-null',
          sessionId: sidEx,
          type: 'user',
          agentId: null,
          timestamp: '2026-12-09T03:00:00.000Z',
        },
        {
          uuid: 'u-sidechain',
          parentUuid: 'u-agent-null',
          sessionId: sidEx,
          type: 'user',
          isSidechain: true,
          timestamp: '2026-12-09T04:00:00.000Z',
        },
        {
          uuid: 'u-prov-cron',
          parentUuid: 'u-sidechain',
          sessionId: sidEx,
          type: 'user',
          provenance: 'cron',
          timestamp: '2026-12-09T05:00:00.000Z',
        },
        {
          uuid: 'u-sub-notif',
          parentUuid: 'u-prov-cron',
          sessionId: sidEx,
          type: 'user',
          subtype: 'notification',
          timestamp: '2026-12-09T06:00:00.000Z',
        },
      ];
      // Append every non-conversation & artifact system subtype (except managed_session_header_v1)
      // and ensure none replaces the active conversation leaf.
      let prev = 'u-sub-notif';
      for (const nonConvSub of [
        ...ARTIFACT_RECORD_SUBTYPES,
        ...NON_CONVERSATION_RECORD_SUBTYPES,
      ]) {
        if (nonConvSub === 'managed_session_header_v1') continue;
        const uuid = `sys-${nonConvSub}`;
        records.push({
          uuid,
          parentUuid: prev,
          sessionId: sidEx,
          type: 'system',
          subtype: nonConvSub,
          timestamp: '2026-12-09T07:00:00.000Z',
        });
        prev = uuid;
      }
      const { rust } = await compareDualTrack(
        sidEx,
        records.map((r) => JSON.stringify(r)).join('\n') + '\n',
        { expectRustStatus: 'ok' },
      );
      expect(rust.ts).toBe('2026-12-09T01:00:00.000Z');
      expect(rust.sidecar?.leafUuid).toBe('u-sub-notif');
    });

    it('matches JS on empty, non-conversation-only, session_mismatch, and managed header files', async () => {
      // Empty & non-conversation-only -> EmptySessionTranscriptError (memoized as undefined by getLastUserPromptAt)
      const sidEmpty = '33333333-3333-4333-8333-333333330001';
      await compareDualTrack(
        sidEmpty,
        JSON.stringify({
          uuid: 'art-1',
          parentUuid: null,
          sessionId: sidEmpty,
          cwd: workspaceDir,
          type: 'system',
          subtype: 'session_artifact_event',
        }) + '\n',
        { expectRustStatus: 'empty' },
      );

      // Foreign sessionId -> SessionTranscriptSnapshotUnavailableError
      const sidMismatch = '33333333-3333-4333-8333-333333330002';
      const { rust: mis } = await compareDualTrack(
        sidMismatch,
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: 'other-session-id',
          cwd: workspaceDir,
          type: 'user',
          timestamp: '2026-12-09T01:00:00.000Z',
        }) + '\n',
        { expectRustStatus: 'session_mismatch' },
      );
      expect(mis.err).toBeDefined();

      // Managed session header -> status='managed' -> TS readManagedPromptTime & mode='managed_scan'
      const sidManaged = '33333333-3333-4333-8333-333333330003';
      const managedContent =
        [
          {
            uuid: 'hdr-1',
            parentUuid: null,
            sessionId: sidManaged,
            cwd: workspaceDir,
            type: 'system',
            subtype: 'managed_session_header_v1',
            timestamp: '2026-12-09T01:00:00.000Z',
            systemPayload: { version: 1, sessionId: sidManaged },
          },
          {
            uuid: 'u1',
            parentUuid: 'hdr-1',
            sessionId: sidManaged,
            cwd: workspaceDir,
            type: 'user',
            timestamp: '2026-12-09T01:01:00.000Z',
          },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n';
      await compareDualTrack(sidManaged, managedContent, {
        expectRustStatus: 'managed',
      });
    });

    it('enforces the exact depth-256 nesting boundary (256 ok, 257 fallback)', async () => {
      const sid = '44444444-4444-4444-8444-444444440256';
      const makeNested = (depth: number) =>
        `{"uuid":"u1","parentUuid":null,"sessionId":"${sid}","cwd":"${workspaceDir}","type":"user","timestamp":"2026-12-09T01:00:00.000Z","payload":${'['.repeat(depth)}1${']'.repeat(depth)}}\n`;

      const ok256 = await compareDualTrack(sid, makeNested(256), {
        expectRustStatus: 'ok',
      });
      expect(ok256.rust.ts).toBe('2026-12-09T01:00:00.000Z');

      const fb257 = await compareDualTrack(sid, makeNested(257), {
        expectRustStatus: 'fallback',
      });
      expect(fb257.rust.ts).toBe('2026-12-09T01:00:00.000Z');
    });

    it('fails closed to JS fallback on glued JSON, duplicate/escaped keys, lone surrogates, non-strict timestamps, non-UTF-8, symlinks, and FIFOs', async () => {
      const sid = '44444444-4444-4444-8444-444444440001';
      const fallbackCases: Array<{ name: string; content: string | Buffer }> = [
        {
          name: 'glued-objects',
          content: `{"uuid":"u1","parentUuid":null,"sessionId":"${sid}","cwd":"${workspaceDir}","type":"user","timestamp":"2026-12-09T01:00:00.000Z"}{"uuid":"u2","parentUuid":"u1","sessionId":"${sid}","type":"user","timestamp":"2026-12-09T02:00:00.000Z"}\n`,
        },
        {
          name: 'duplicate-key',
          content: `{"uuid":"u1","parentUuid":null,"sessionId":"${sid}","cwd":"${workspaceDir}","type":"assistant","type":"user","timestamp":"2026-12-09T01:00:00.000Z"}\n`,
        },
        {
          name: 'escaped-key',
          content: `{"uuid":"u1","parentUuid":null,"sessionId":"${sid}","cwd":"${workspaceDir}","typ\\u0065":"user","timestamp":"2026-12-09T01:00:00.000Z"}\n`,
        },
        {
          name: 'microsecond-timestamp',
          content: `{"uuid":"u1","parentUuid":null,"sessionId":"${sid}","cwd":"${workspaceDir}","type":"user","timestamp":"2026-12-09T01:00:00.123456Z"}\n`,
        },
        {
          name: 'invalid-timestamp',
          content: `{"uuid":"u1","parentUuid":null,"sessionId":"${sid}","cwd":"${workspaceDir}","type":"user","timestamp":"not-a-date"}\n`,
        },
        {
          name: 'empty-parent-uuid',
          content: `{"uuid":"u1","parentUuid":"","sessionId":"${sid}","cwd":"${workspaceDir}","type":"user","timestamp":"2026-12-09T01:00:00.000Z"}\n`,
        },
        {
          name: 'lone-surrogate',
          content: `{"uuid":"u1","parentUuid":null,"sessionId":"${sid}","cwd":"\\uD800","type":"user","timestamp":"2026-12-09T01:00:00.000Z"}\n`,
        },
        {
          name: 'non-utf8',
          content: Buffer.concat([
            Buffer.from(
              `{"uuid":"u1","parentUuid":null,"sessionId":"${sid}","cwd":"${workspaceDir}","type":"user","timestamp":"2026-12-09T01:00:00.000Z","extra":"`,
            ),
            Buffer.from([0xff, 0xfe]),
            Buffer.from('"}\n'),
          ]),
        },
      ];

      for (const tc of fallbackCases) {
        await compareDualTrack(sid, tc.content, {
          expectRustStatus: 'fallback',
        });
      }

      // Symlink and FIFO must return fallback directly without hanging or following.
      if (process.platform !== 'win32') {
        const target = path.join(tmpRoot, 'real.jsonl');
        await fs.writeFile(
          target,
          JSON.stringify({
            uuid: 'u1',
            parentUuid: null,
            sessionId: sid,
            type: 'user',
            timestamp: '2026-12-09T01:00:00.000Z',
          }) + '\n',
        );
        const sym = path.join(tmpRoot, 'sym.jsonl');
        await fs.symlink(target, sym);
        const fifo = path.join(tmpRoot, 'pipe.jsonl');
        execFileSync('mkfifo', [fifo]);
        const st = await fs.stat(target);
        const wire = await scanSessionPromptTimesBatchWithRust(
          [
            {
              key: 'sym',
              filePath: sym,
              expectedSessionId: sid,
              expectedSize: st.size,
            },
            {
              key: 'fifo',
              filePath: fifo,
              expectedSessionId: sid,
              expectedSize: 10,
            },
          ],
          { maxLineBytes: 1024 * 1024, maxIndexBytes: 16 * 1024 * 1024 },
        );
        expect(wire?.get('sym')?.status).toBe('fallback');
        expect(wire?.get('fifo')?.status).toBe('fallback');
      }
    });

    it('matches JS exact measuredBytes on --max-line-bytes (including cross-chunk unterminated) and --max-index-bytes', async () => {
      const sidLine = '55555555-5555-4555-8555-555555550001';
      const longUnterminated = JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: sidLine,
        cwd: workspaceDir,
        type: 'user',
        timestamp: '2026-12-09T01:00:00.000Z',
        pad: 'x'.repeat(80 * 1024),
      }); // no trailing newline, spans >64 KiB read chunk
      const { filePath: lineFile } = await writeTranscript(
        homeRust,
        sidLine,
        longUnterminated,
      );
      const lineStat = await fs.stat(lineFile);
      const wireLine = await scanSessionPromptTimesBatchWithRust(
        [
          {
            key: lineFile,
            filePath: lineFile,
            expectedSessionId: sidLine,
            expectedSize: lineStat.size,
            expectedDev: lineStat.dev,
            expectedIno: lineStat.ino,
          },
        ],
        { maxLineBytes: 70 * 1024, maxIndexBytes: 16 * 1024 * 1024 },
      );
      expect(wireLine?.get(lineFile)).toMatchObject({
        status: 'line_too_large',
        measuredBytes: lineStat.size,
      });

      // Dense file exceeding index budget must match exact measuredBytes.
      const sidDense = '55555555-5555-4555-8555-555555550002';
      const denseLines: string[] = [];
      for (let i = 0; i < 300; i += 1) {
        denseLines.push(
          JSON.stringify({
            uuid: `u-${String(i).padStart(4, '0')}`,
            parentUuid: i === 0 ? null : `u-${String(i - 1).padStart(4, '0')}`,
            sessionId: sidDense,
            cwd: workspaceDir,
            type: i === 0 ? 'user' : 'assistant',
            timestamp: '2026-12-09T01:00:00.000Z',
          }),
        );
      }
      const denseContent = denseLines.join('\n') + '\n';
      const { filePath: denseRust } = await writeTranscript(
        homeRust,
        sidDense,
        denseContent,
      );
      const { filePath: denseJs } = await writeTranscript(
        homeJs,
        sidDense,
        denseContent,
      );

      const runBudgetError = async (
        qwenHome: string,
        useRust: boolean,
        targetFile: string,
      ) => {
        process.env['QWEN_HOME'] = qwenHome;
        if (useRust) {
          delete process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];
          process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
        } else {
          process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'] = '1';
        }
        resetSessionTranscriptIndexCacheForTest();
        setSessionTranscriptAvailableHeapBudgetForTest(64 * 1024);
        const st = await fs.stat(targetFile);
        const wire = useRust
          ? await scanSessionPromptTimesBatchWithRust(
              [
                {
                  key: targetFile,
                  filePath: targetFile,
                  expectedSessionId: sidDense,
                  expectedSize: st.size,
                },
              ],
              { maxLineBytes: 32 * 1024 * 1024, maxIndexBytes: 64 * 1024 },
            )
          : undefined;
        let caught: unknown;
        try {
          // Call readPage/getLastUserPromptAt; getLastUserPromptAt rethrows retryable TooLargeError.
          await new SessionTranscriptReader(workspaceDir).getLastUserPromptAt(
            sidDense,
            'active',
            { validateFirstRecord: () => true },
          );
        } catch (e) {
          caught = e;
        }
        return { wire: wire?.get(targetFile), caught };
      };

      const rRes = await runBudgetError(homeRust, true, denseRust);
      const jRes = await runBudgetError(homeJs, false, denseJs);
      expect(rRes.wire?.status).toBe('index_too_large');
      expect(rRes.caught).toBeInstanceOf(SessionTranscriptTooLargeError);
      expect(jRes.caught).toBeInstanceOf(SessionTranscriptTooLargeError);
      // Account for homeRust vs homeJs path length difference (2 chars = 4 UTF-16 bytes).
      const pathLenDelta = (denseRust.length - denseJs.length) * 2;
      expect(
        (rRes.caught as SessionTranscriptTooLargeError).measuredBytes! -
          pathLenDelta,
      ).toBe((jRes.caught as SessionTranscriptTooLargeError).measuredBytes);
      expect((rRes.caught as SessionTranscriptTooLargeError).retryable).toBe(
        (jRes.caught as SessionTranscriptTooLargeError).retryable,
      );
    });

    it('produces identical results across --threads 1, --threads 4, and JS on a >= 4 MiB multi-partition transcript', async () => {
      const sid = '66666666-6666-4666-8666-666666660001';
      const pad = 'p'.repeat(8 * 1024);
      const lines: string[] = ['', '   ']; // leading blank lines across partition 0
      for (let i = 0; i < 600; i += 1) {
        lines.push(
          JSON.stringify({
            uuid: `rec-${String(i).padStart(4, '0')}`,
            parentUuid:
              i === 0 ? null : `rec-${String(i - 1).padStart(4, '0')}`,
            sessionId: sid,
            cwd: workspaceDir,
            type: i % 100 === 0 ? 'user' : 'assistant',
            timestamp: `2026-12-09T01:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
            message: { role: 'assistant', parts: [{ text: pad }] },
          }),
        );
      }
      const content = lines.join('\n') + '\n';
      expect(Buffer.byteLength(content)).toBeGreaterThan(4.5 * 1024 * 1024);

      const { filePath } = await writeTranscript(homeRust, sid, content);
      const st = await fs.stat(filePath);
      const target = [
        {
          key: filePath,
          filePath,
          expectedSessionId: sid,
          expectedSize: st.size,
          expectedDev: st.dev,
          expectedIno: st.ino,
        },
      ];
      const r1 = await scanSessionPromptTimesBatchWithRust(target, {
        maxLineBytes: 32 * 1024 * 1024,
        maxIndexBytes: 512 * 1024 * 1024,
        threads: 1,
      });
      const r4 = await scanSessionPromptTimesBatchWithRust(target, {
        maxLineBytes: 32 * 1024 * 1024,
        maxIndexBytes: 512 * 1024 * 1024,
        threads: 4,
      });
      expect(r4?.get(filePath)).toEqual(r1?.get(filePath));
      expect(r4?.get(filePath)?.status).toBe('ok');

      // Early shared-budget truncation across partitions must fall back to
      // sequential scan and produce the exact same measuredBytes as --threads 1.
      const t1Budget = await scanSessionPromptTimesBatchWithRust(target, {
        maxLineBytes: 32 * 1024 * 1024,
        maxIndexBytes: 64 * 1024,
        threads: 1,
      });
      const t4Budget = await scanSessionPromptTimesBatchWithRust(target, {
        maxLineBytes: 32 * 1024 * 1024,
        maxIndexBytes: 64 * 1024,
        threads: 4,
      });
      expect(t4Budget?.get(filePath)).toEqual(t1Budget?.get(filePath));
      expect(t4Budget?.get(filePath)?.status).toBe('index_too_large');

      // Full JS vs Rust end-to-end check on the same >= 4.5 MiB transcript.
      await compareDualTrack(sid, content, { expectRustStatus: 'ok' });
    });

    it('verifyAndExtendPromptPrefixSha256 matches JS, rejects tampered prefix, and rejects non-newline prefix', async () => {
      const file = path.join(tmpRoot, 'tail-verify.jsonl');
      const prefix = Buffer.from('{"uuid":"u1"}\n{"uuid":"a1"}\n', 'utf8');
      const tail = Buffer.from('{"uuid":"u2"}\n', 'utf8');
      await fs.writeFile(file, Buffer.concat([prefix, tail]));
      const prefixSha = crypto
        .createHash('sha256')
        .update(prefix)
        .digest('hex');
      const fullSha = crypto
        .createHash('sha256')
        .update(Buffer.concat([prefix, tail]))
        .digest('hex');

      process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
      const rustOk = await verifyAndExtendPromptPrefixSha256({
        filePath: file,
        prefixSize: prefix.length,
        snapshotSize: prefix.length + tail.length,
        expectedSha256: prefixSha,
        tailChunks: [tail],
        tailBufferedBytes: tail.length,
      });
      expect(rustOk).toEqual({ matched: true, nextPrefixSha256: fullSha });

      // Tampered expectedSha256 must return matched: false.
      const rustBad = await verifyAndExtendPromptPrefixSha256({
        filePath: file,
        prefixSize: prefix.length,
        snapshotSize: prefix.length + tail.length,
        expectedSha256: '0'.repeat(64),
        tailChunks: [tail],
        tailBufferedBytes: tail.length,
      });
      expect(rustBad).toEqual({ matched: false });

      // Non-newline prefix boundary must return matched: false.
      const rustNoNl = await verifyAndExtendPromptPrefixSha256({
        filePath: file,
        prefixSize: prefix.length - 1,
        snapshotSize: prefix.length + tail.length,
        expectedSha256: crypto
          .createHash('sha256')
          .update(prefix.subarray(0, prefix.length - 1))
          .digest('hex'),
        tailChunks: [tail],
        tailBufferedBytes: tail.length,
      });
      expect(rustNoNl).toEqual({ matched: false });

      // Disabled Rust falls back cleanly to JS and returns identical digest.
      process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'] = '1';
      const jsOk = await verifyAndExtendPromptPrefixSha256({
        filePath: file,
        prefixSize: prefix.length,
        snapshotSize: prefix.length + tail.length,
        expectedSha256: prefixSha,
        tailChunks: [tail],
        tailBufferedBytes: tail.length,
      });
      expect(jsOk).toEqual({ matched: true, nextPrefixSha256: fullSha });
    });

    it('rejects oversized line via SessionTranscriptPageTooLargeError on Rust fast track', async () => {
      const sid = '77777777-7777-4777-8777-777777770001';
      const content =
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: sid,
          cwd: workspaceDir,
          type: 'user',
          timestamp: '2026-12-09T01:00:00.000Z',
          pad: 'z'.repeat(12 * 1024),
        }) + '\n';
      await writeTranscript(homeRust, sid, content);
      process.env['QWEN_HOME'] = homeRust;
      process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
      setSessionTranscriptMaxLineBytesForTest(4 * 1024);
      const reader = new SessionTranscriptReader(workspaceDir);
      // getLastUserPromptAt memoizes terminal PageTooLargeError as undefined;
      // verify the direct wire error and reader parity.
      expect(
        await reader.getLastUserPromptAt(sid, 'active', {
          validateFirstRecord: () => true,
        }),
      ).toBeUndefined();
      const st = await fs.stat(reader.getSessionFilePath(sid));
      const wire = await scanSessionPromptTimesBatchWithRust(
        [
          {
            key: 'k',
            filePath: reader.getSessionFilePath(sid),
            expectedSessionId: sid,
            expectedSize: st.size,
          },
        ],
        { maxLineBytes: 4 * 1024, maxIndexBytes: 16 * 1024 * 1024 },
      );
      expect(wire?.get('k')).toMatchObject({
        status: 'line_too_large',
        measuredBytes: Buffer.byteLength(content) - 1,
      });
      expect(new SessionTranscriptPageTooLargeError(sid, 10, 4).name).toBe(
        'SessionTranscriptPageTooLargeError',
      );
    });

    it('serves a multi-session cold batch from a single Rust helper spawn via AsyncLocalStorage', async () => {
      const sids = [
        '88888888-8888-4888-8888-888888880001',
        '88888888-8888-4888-8888-888888880002',
        '88888888-8888-4888-8888-888888880003',
      ];
      for (const [i, sid] of sids.entries()) {
        // Third session uses glued JSON so Rust returns status='fallback';
        // wasIncluded must drop straight to JS without spawning a 2nd helper.
        const content =
          i === 2
            ? `${JSON.stringify({
                uuid: 'u-2a',
                parentUuid: null,
                sessionId: sid,
                cwd: workspaceDir,
                type: 'user',
                timestamp: '2026-12-09T04:00:30.000Z',
              })}${JSON.stringify({
                uuid: 'u-2b',
                parentUuid: 'u-2a',
                sessionId: sid,
                cwd: workspaceDir,
                type: 'user',
                timestamp: '2026-12-09T04:02:00.000Z',
              })}\n`
            : JSON.stringify({
                uuid: `u-${i}`,
                parentUuid: null,
                sessionId: sid,
                cwd: workspaceDir,
                type: 'user',
                timestamp: `2026-12-09T04:0${i}:00.000Z`,
              } as Partial<ChatRecord>) + '\n';
        await writeTranscript(homeRust, sid, content);
      }

      process.env['QWEN_HOME'] = homeRust;
      process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = '2';
      process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';

      // Count actual spawns by wrapping real child_process.spawn.
      const { spawn: realSpawn } = await import('node:child_process');
      let spawnCount = 0;
      setSessionPromptTimeScanSpawnForTesting(((
        ...args: Parameters<typeof realSpawn>
      ) => {
        spawnCount += 1;
        return realSpawn(...args);
      }) as SessionPromptTimeScanSpawn);

      const reader = new SessionTranscriptReader(workspaceDir);
      const candidates = await collectPromptTimeScanBatchCandidates(
        sids,
        (id) => reader.resolveColdPromptTimeScanCandidate(id),
      );
      expect(candidates).toHaveLength(3);
      const batch = startPromptTimeScanBatch(
        candidates,
        reader.getPromptTimeScanLimits(),
      );
      expect(batch).toBeDefined();

      const resolved: Array<string | undefined> = [];
      try {
        await runWithPromptTimeScanBatch(batch!.lookup, async () => {
          for (const sid of sids) {
            resolved.push(
              await reader.getLastUserPromptAt(sid, 'active', {
                validateFirstRecord: () => true,
              }),
            );
          }
        });
      } finally {
        batch!.dispose();
      }

      expect(spawnCount).toBe(1);
      expect(resolved).toEqual([
        '2026-12-09T04:00:00.000Z',
        '2026-12-09T04:01:00.000Z',
        '2026-12-09T04:02:00.000Z',
      ]);

      // After sidecars are written, resolveColdPromptTimeScanCandidate skips all 3!
      resetSessionTranscriptIndexCacheForTest();
      const afterCandidates = await collectPromptTimeScanBatchCandidates(
        sids,
        (id) => reader.resolveColdPromptTimeScanCandidate(id),
      );
      expect(afterCandidates).toEqual([]);
    });

    it('matches JS on parent cycles, non-conversation ancestors, managed-header precedence, escaped emoji UUIDs, and CRLF/NBSP/BOM', async () => {
      const sid = '99999999-aaaa-4999-8999-999999990001';
      // 1. Cycle blocks earlier user prompt
      await compareDualTrack(
        sid,
        [
          {
            uuid: 'u1',
            parentUuid: null,
            sessionId: sid,
            cwd: workspaceDir,
            type: 'user',
            timestamp: '2026-12-09T01:00:00.000Z',
          },
          {
            uuid: 'a1',
            parentUuid: 'a2',
            sessionId: sid,
            cwd: workspaceDir,
            type: 'assistant',
          },
          {
            uuid: 'a2',
            parentUuid: 'a1',
            sessionId: sid,
            cwd: workspaceDir,
            type: 'assistant',
          },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
        { expectRustStatus: 'ok' },
      );

      // 2. Non-conversation ancestor stops active-chain walk
      await compareDualTrack(
        sid,
        [
          {
            uuid: 'u1',
            parentUuid: null,
            sessionId: sid,
            cwd: workspaceDir,
            type: 'user',
            timestamp: '2026-12-09T01:00:00.000Z',
          },
          {
            uuid: 'art1',
            parentUuid: 'u1',
            sessionId: sid,
            cwd: workspaceDir,
            type: 'system',
            subtype: 'session_artifact_event',
          },
          {
            uuid: 'a2',
            parentUuid: 'art1',
            sessionId: sid,
            cwd: workspaceDir,
            type: 'assistant',
          },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
        { expectRustStatus: 'ok' },
      );

      // 3. Managed header without conversation records => empty; foreign sessionId beats managed
      await compareDualTrack(
        sid,
        JSON.stringify({
          uuid: 'h1',
          parentUuid: null,
          sessionId: sid,
          cwd: workspaceDir,
          type: 'system',
          subtype: 'managed_session_header_v1',
        }) + '\n',
        { expectRustStatus: 'empty' },
      );
      await compareDualTrack(
        sid,
        [
          {
            uuid: 'h1',
            parentUuid: null,
            sessionId: sid,
            cwd: workspaceDir,
            type: 'system',
            subtype: 'managed_session_header_v1',
          },
          {
            uuid: 'u1',
            parentUuid: 'h1',
            sessionId: sid.toUpperCase(),
            cwd: workspaceDir,
            type: 'user',
            timestamp: '2026-12-09T01:00:00.000Z',
          },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
        { expectRustStatus: 'session_mismatch' },
      );

      // 4. Escaped/surrogate-pair emoji UUID, CRLF, NBSP blank line, unterminated EOF, and BOM fallback
      await compareDualTrack(
        sid,
        `\u00A0\uFEFF\r\n{"uuid":"\\u0075-\\uD83D\\uDE80","parentUuid":null,"sessionId":"${sid}","cwd":"${workspaceDir}","type":"user","timestamp":"2026-12-09T01:00:00.123\\u005A"}\r\n{"uuid":"a-1","parentUuid":"u-🚀","sessionId":"${sid}","type":"assistant"}`,
        { expectRustStatus: 'ok' },
      );
      await compareDualTrack(
        sid,
        `\uFEFF${JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: sid,
          cwd: workspaceDir,
          type: 'user',
          timestamp: '2026-12-09T01:00:00.000Z',
        })}\n`,
        { expectRustStatus: 'fallback' },
      );
    });

    it('matches --threads 1 across BatchMemoryBudget deferral, allowAppend prefix bounds, and >=4 MiB error precedence', async () => {
      // 1. Concurrent BatchMemoryBudget deferred tail pass parity (10 files x ~50 KiB under 64 KiB budget)
      const deferTargets = [];
      for (let f = 0; f < 10; f += 1) {
        const sid = `aaaaaaaa-2222-4222-8222-${String(f).padStart(12, '0')}`;
        const lines: string[] = [];
        for (let i = 0; i < 100; i += 1) {
          lines.push(
            JSON.stringify({
              uuid: `u-${f}-${i}`,
              parentUuid: i === 0 ? null : `u-${f}-${i - 1}`,
              sessionId: sid,
              cwd: workspaceDir,
              type: i === 50 ? 'user' : 'assistant',
              ...(i === 50
                ? {
                    timestamp: `2026-12-09T01:${String(f).padStart(2, '0')}:00.000Z`,
                  }
                : {}),
            }),
          );
        }
        const { filePath } = await writeTranscript(
          homeRust,
          sid,
          lines.join('\n') + '\n',
        );
        const st = await fs.stat(filePath);
        deferTargets.push({
          key: `d-${f}`,
          filePath,
          expectedSessionId: sid,
          expectedSize: st.size,
          expectedDev: st.dev,
          expectedIno: st.ino,
        });
      }
      const d1 = await scanSessionPromptTimesBatchWithRust(deferTargets, {
        maxLineBytes: 32 * 1024 * 1024,
        maxIndexBytes: 64 * 1024,
        threads: 1,
      });
      const d4 = await scanSessionPromptTimesBatchWithRust(deferTargets, {
        maxLineBytes: 32 * 1024 * 1024,
        maxIndexBytes: 64 * 1024,
        threads: 4,
      });
      expect(d4).toEqual(d1);
      expect(d4?.size).toBe(10);
      for (const t of deferTargets) {
        expect(d4?.get(t.key)?.status).toBe('ok');
      }

      // 2. allowAppend prefix-only scan (expectedSize < actualSize) vs truncation (expectedSize > actualSize)
      const sidApp = 'aaaaaaaa-3333-4333-8333-000000000001';
      const part1 =
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: sidApp,
          cwd: workspaceDir,
          type: 'user',
          timestamp: '2026-12-09T01:00:00.000Z',
        }) + '\n';
      const part2 =
        JSON.stringify({
          uuid: 'u2',
          parentUuid: 'u1',
          sessionId: sidApp,
          cwd: workspaceDir,
          type: 'user',
          timestamp: '2026-12-09T05:00:00.000Z',
        }) + '\n';
      const { filePath: appPath } = await writeTranscript(
        homeRust,
        sidApp,
        part1 + part2,
      );
      const appStat = await fs.stat(appPath);
      const appWire = await scanSessionPromptTimesBatchWithRust(
        [
          {
            key: 'prefix',
            filePath: appPath,
            expectedSessionId: sidApp,
            expectedSize: Buffer.byteLength(part1),
            expectedDev: appStat.dev,
            expectedIno: appStat.ino,
          },
          {
            key: 'trunc',
            filePath: appPath,
            expectedSessionId: sidApp,
            expectedSize: appStat.size + 10,
            expectedDev: appStat.dev,
            expectedIno: appStat.ino,
          },
        ],
        { maxLineBytes: 32 * 1024 * 1024, maxIndexBytes: 512 * 1024 * 1024 },
      );
      expect(appWire?.get('prefix')).toMatchObject({
        status: 'ok',
        lastUserPromptAt: '2026-12-09T01:00:00.000Z',
        prefixSha256: crypto.createHash('sha256').update(part1).digest('hex'),
      });
      expect(appWire?.get('trunc')?.status).toBe('changed');

      // 3. >= 4.5 MiB MT first-error-in-file-order precedence: Fallback in part 1 before LineTooLarge in part 3
      const sidOrd = 'aaaaaaaa-4444-4444-8444-000000000001';
      const pad = 'b'.repeat(8 * 1024);
      const ordLines: string[] = [];
      for (let i = 0; i < 600; i += 1) {
        if (i === 180) {
          ordLines.push(
            `{"uuid":"g1","parentUuid":"r-179","sessionId":"${sidOrd}","type":"assistant"}{"uuid":"g2","parentUuid":"g1","sessionId":"${sidOrd}","type":"assistant"}`,
          );
        } else if (i === 500) {
          ordLines.push(
            JSON.stringify({
              uuid: `r-${i}`,
              parentUuid: `r-${i - 1}`,
              sessionId: sidOrd,
              cwd: workspaceDir,
              type: 'assistant',
              pad: 'L'.repeat(20 * 1024),
            }),
          );
        } else {
          ordLines.push(
            JSON.stringify({
              uuid: `r-${i}`,
              parentUuid: i === 0 ? null : `r-${i - 1}`,
              sessionId: sidOrd,
              cwd: workspaceDir,
              type: i === 0 ? 'user' : 'assistant',
              ...(i === 0 ? { timestamp: '2026-12-09T01:00:00.000Z' } : {}),
              pad,
            }),
          );
        }
      }
      const { filePath: ordPath } = await writeTranscript(
        homeRust,
        sidOrd,
        ordLines.join('\n') + '\n',
      );
      const ordStat = await fs.stat(ordPath);
      const ordTarget = [
        {
          key: 'ord',
          filePath: ordPath,
          expectedSessionId: sidOrd,
          expectedSize: ordStat.size,
          expectedDev: ordStat.dev,
          expectedIno: ordStat.ino,
        },
      ];
      const o1 = await scanSessionPromptTimesBatchWithRust(ordTarget, {
        maxLineBytes: 16 * 1024,
        maxIndexBytes: 512 * 1024 * 1024,
        threads: 1,
      });
      const o4 = await scanSessionPromptTimesBatchWithRust(ordTarget, {
        maxLineBytes: 16 * 1024,
        maxIndexBytes: 512 * 1024 * 1024,
        threads: 4,
      });
      expect(o1?.get('ord')?.status).toBe('fallback');
      expect(o4?.get('ord')).toEqual(o1?.get('ord'));
    });

    it('upgrades legacy prefixSha256 to prefixChunkDigest, prefers Mode A --expected-chunk-root (warm + cold), and fails closed on tamper (#19751)', async () => {
      const prefixChunk = Buffer.from(
        `${'{"uuid":"u0","type":"user"}\n'.repeat(200)}`,
        'utf8',
      );
      const tail1 = Buffer.from('{"uuid":"a1","type":"assistant"}\n', 'utf8');
      const tail2 = Buffer.from('{"uuid":"a2","type":"assistant"}\n', 'utf8');
      const tail3 = Buffer.from('{"uuid":"a3","type":"assistant"}\n', 'utf8');
      const filePath = path.join(tmpRoot, 'chunk-prefix-lifecycle.jsonl');
      await fs.writeFile(filePath, Buffer.concat([prefixChunk, tail1]));
      const st1 = await fs.stat(filePath);
      const fileIdentity = { dev: st1.dev, ino: st1.ino };

      const sha0 = crypto
        .createHash('sha256')
        .update(prefixChunk)
        .digest('hex');
      const sha1 = crypto
        .createHash('sha256')
        .update(Buffer.concat([prefixChunk, tail1]))
        .digest('hex');
      const sha2 = crypto
        .createHash('sha256')
        .update(Buffer.concat([prefixChunk, tail1, tail2]))
        .digest('hex');

      const refHasher = OpenSslPrefixChunkHasher.create();
      refHasher.update(prefixChunk);
      refHasher.update(tail1);
      const expectedChunk1 = refHasher.toSerializedDigest()!;
      refHasher.update(tail2);
      const expectedChunk2 = refHasher.toSerializedDigest()!;
      refHasher.update(tail3);
      const expectedChunk3 = refHasher.toSerializedDigest()!;

      const verifyCalls: string[][] = [];
      setSessionScannerExecFileForTesting(((bin, args, opts, cb) => {
        if (Array.isArray(args) && args[0] === 'verify-prefix') {
          verifyCalls.push([...args]);
        }
        return realExecFile(
          bin,
          args as string[],
          opts as Parameters<typeof realExecFile>[2],
          cb as Parameters<typeof realExecFile>[3],
        );
      }) as SessionScannerExecFile);

      process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
      setPromptTimeChunkDigestMinBytesForTesting(0);
      try {
        // 1. Legacy prefixSha256-only sidecar -> Mode B verifies and upgrades to prefixChunkDigest + warm state.
        const step1 = await verifyAndExtendPromptPrefix({
          filePath,
          fileIdentity,
          prefixSize: prefixChunk.length,
          snapshotSize: st1.size,
          expectedSha256: sha0,
          tailChunks: [tail1],
          tailBufferedBytes: tail1.length,
        });
        expect(step1.matched).toBe(true);
        expect(step1.nextPrefixSha256).toBe(sha1);
        expect(step1.nextPrefixChunkDigest).toEqual(expectedChunk1);
        expect(step1.nextWarmState).toBeDefined();
        expect(verifyCalls).toHaveLength(1);
        expect(verifyCalls[0]).toContain('--expected-sha256');
        expect(verifyCalls[0]).not.toContain('--expected-chunk-root');

        rememberWarmPromptPrefixState(filePath, step1.nextWarmState!);
        expect(getWarmPromptPrefixCacheStatsForTesting().entries).toBe(1);

        // 2. Warm consecutive append -> Fast Path 1 uses Mode A --expected-chunk-root
        //    and preserves BOTH prefixSha256 and prefixChunkDigest.
        await fs.appendFile(filePath, tail2);
        const st2 = await fs.stat(filePath);
        verifyCalls.length = 0;
        const step2 = await verifyAndExtendPromptPrefix({
          filePath,
          fileIdentity,
          prefixSize: st1.size,
          snapshotSize: st2.size,
          expectedSha256: sha1,
          expectedChunkDigest: expectedChunk1,
          tailChunks: [tail2],
          tailBufferedBytes: tail2.length,
        });
        expect(step2.matched).toBe(true);
        expect(step2.nextPrefixSha256).toBe(sha2);
        expect(step2.nextPrefixChunkDigest).toEqual(expectedChunk2);
        expect(verifyCalls).toHaveLength(1);
        expect(verifyCalls[0]).toContain('--expected-chunk-root');
        expect(verifyCalls[0]).not.toContain('--expected-sha256');

        // 3. Cold restart (empty warm cache) with BOTH prefixSha256 and prefixChunkDigest:
        //    MUST prefer Mode A --expected-chunk-root (not linear --expected-sha256!),
        //    and works with streaming tail (tailChunks: undefined).
        clearWarmPromptPrefixCache();
        await fs.appendFile(filePath, tail3);
        const st3 = await fs.stat(filePath);
        verifyCalls.length = 0;
        const step3 = await verifyAndExtendPromptPrefix({
          filePath,
          fileIdentity,
          prefixSize: st2.size,
          snapshotSize: st3.size,
          expectedSha256: sha2,
          expectedChunkDigest: expectedChunk2,
          tailChunks: undefined,
          tailBufferedBytes: 0,
        });
        expect(step3.matched).toBe(true);
        expect(step3.nextPrefixSha256).toBeUndefined();
        expect(step3.nextPrefixChunkDigest).toEqual(expectedChunk3);
        expect(verifyCalls).toHaveLength(1);
        expect(verifyCalls[0]).toContain('--expected-chunk-root');
        expect(verifyCalls[0]).not.toContain('--expected-sha256');

        // 4. Rust-disabled JS fallback produces byte-identical prefixChunkDigest.
        process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'] = '1';
        verifyCalls.length = 0;
        const step3Js = await verifyAndExtendPromptPrefix({
          filePath,
          fileIdentity,
          prefixSize: st2.size,
          snapshotSize: st3.size,
          expectedSha256: sha2,
          expectedChunkDigest: expectedChunk2,
          tailChunks: [tail3],
          tailBufferedBytes: tail3.length,
        });
        expect(step3Js.matched).toBe(true);
        expect(step3Js.nextPrefixChunkDigest).toEqual(expectedChunk3);
        expect(verifyCalls).toHaveLength(0);
        delete process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];

        // 5. Equal-length in-place prefix tamper fails closed & clears warm cache.
        rememberWarmPromptPrefixState(filePath, step3.nextWarmState!);
        const tampered = await fs.readFile(filePath);
        tampered[10] ^= 0x01;
        await fs.writeFile(filePath, tampered);
        const tail4 = Buffer.from('{"uuid":"a4","type":"assistant"}\n', 'utf8');
        await fs.appendFile(filePath, tail4);
        const st4 = await fs.stat(filePath);
        const tamperedRes = await verifyAndExtendPromptPrefix({
          filePath,
          fileIdentity: { dev: st4.dev, ino: st4.ino },
          prefixSize: st3.size,
          snapshotSize: st4.size,
          expectedChunkDigest: expectedChunk3,
          tailChunks: [tail4],
          tailBufferedBytes: tail4.length,
        });
        expect(tamperedRes).toEqual({ matched: false });
        expect(getWarmPromptPrefixCacheStatsForTesting().entries).toBe(0);
      } finally {
        setSessionScannerExecFileForTesting(undefined);
        delete process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'];
        delete process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];
      }
    });

    it('evicts a warm prefix entry whose digest disagrees with the sidecar and fails closed', async () => {
      const base = Buffer.from('{"uuid":"w0","type":"user"}\n'.repeat(200));
      const t1 = Buffer.from('{"uuid":"w1","type":"assistant"}\n');
      const t2 = Buffer.from('{"uuid":"w2","type":"assistant"}\n');
      const filePath = path.join(tmpRoot, 'warm-digest-mismatch.jsonl');
      await fs.writeFile(filePath, Buffer.concat([base, t1]));
      const st1 = await fs.stat(filePath);
      const fileIdentity = { dev: st1.dev, ino: st1.ino };
      const baseSha = crypto.createHash('sha256').update(base).digest('hex');

      process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
      setPromptTimeChunkDigestMinBytesForTesting(0);
      try {
        // Seed a warm entry that describes exactly [0, st1.size).
        const seeded = await verifyAndExtendPromptPrefix({
          filePath,
          fileIdentity,
          prefixSize: base.length,
          snapshotSize: st1.size,
          expectedSha256: baseSha,
          tailChunks: [t1],
          tailBufferedBytes: t1.length,
        });
        expect(seeded.matched).toBe(true);
        expect(seeded.nextWarmState?.snapshotSize).toBe(st1.size);
        rememberWarmPromptPrefixState(filePath, seeded.nextWarmState!);
        expect(getWarmPromptPrefixCacheStatsForTesting().entries).toBe(1);

        // The transcript is untouched, so the warm chunk state still describes
        // the real bytes. Only the warm/sidecar digest agreement guard can
        // reject a sidecar that claims a different chunk root for that prefix.
        await fs.appendFile(filePath, t2);
        const st2 = await fs.stat(filePath);
        const forged = await verifyAndExtendPromptPrefix({
          filePath,
          fileIdentity,
          prefixSize: st1.size,
          snapshotSize: st2.size,
          expectedChunkDigest: {
            ...seeded.nextPrefixChunkDigest!,
            chunkRoot: 'd'.repeat(64),
          },
          tailChunks: [t2],
          tailBufferedBytes: t2.length,
        });
        expect(forged.matched).toBe(false);
        expect(getWarmPromptPrefixCacheStatsForTesting().entries).toBe(0);
      } finally {
        delete process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'];
      }
    });

    it('treats chunk-only sidecars as fast-path eligible and seeds ChatRecordingService state via Mode A / Mode B', async () => {
      const bloom = buildPromptUuidBloom(['u1', 'a1'], 2)!;
      const chunkDigest = {
        chunkSize: 1024 * 1024,
        chunkRoot: 'c'.repeat(64),
        fullChunkHashes: '',
      };
      const baseSidecar = {
        version: 1 as const,
        fileIdentity: { dev: 1, ino: 99 },
        snapshotSize: 500,
        lastUpdated: '2026-12-10T00:00:00.000Z',
        lastUserPromptAt: '2026-12-10T00:00:00.000Z',
        leafUuid: 'a1',
        firstRecordOwner: { sessionId: 's1', cwd: '/repo' },
        prefixUuidBloom: bloom,
      };
      expect(
        isPromptTimeSidecarEligibleForFastPath(
          { ...baseSidecar, prefixChunkDigest: chunkDigest },
          { dev: 1, ino: 99 },
          800,
          '2026-12-10T00:01:00.000Z',
        ),
      ).toBe(true);
      expect(
        isPromptTimeSidecarEligibleForFastPath(
          baseSidecar,
          { dev: 1, ino: 99 },
          800,
          '2026-12-10T00:01:00.000Z',
        ),
      ).toBe(false);
      expect(
        isPromptTimeSidecarEligibleForFastPath(
          {
            ...baseSidecar,
            prefixUuidBloom: undefined,
            prefixChunkDigest: chunkDigest,
          },
          { dev: 1, ino: 99 },
          800,
          '2026-12-10T00:01:00.000Z',
        ),
      ).toBe(false);

      // seedVerifiedPromptPrefixStateAsync: Mode A chunk adopt, Mode B legacy upgrade,
      // sub-threshold OpenSSL dual-state, and fail-closed on tamper.
      const payload = Buffer.from('{"uuid":"u0","type":"user"}\n'.repeat(120));
      const filePath = path.join(tmpRoot, 'seed-writer-prefix.jsonl');
      await fs.writeFile(filePath, payload);
      const sha = crypto.createHash('sha256').update(payload).digest('hex');
      const hasher = OpenSslPrefixChunkHasher.create();
      hasher.update(payload);
      const digest = hasher.toSerializedDigest()!;

      const verifyCalls: string[][] = [];
      setSessionScannerExecFileForTesting(((bin, args, opts, cb) => {
        if (Array.isArray(args) && args[0] === 'verify-prefix') {
          verifyCalls.push([...args]);
        }
        return realExecFile(
          bin,
          args as string[],
          opts as Parameters<typeof realExecFile>[2],
          cb as Parameters<typeof realExecFile>[3],
        );
      }) as SessionScannerExecFile);

      process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
      setPromptTimeChunkDigestMinBytesForTesting(0);
      try {
        const modeA = await seedVerifiedPromptPrefixStateAsync({
          filePath,
          prefixSize: payload.length,
          expectedSha256: sha,
          expectedChunkDigest: digest,
          requireTrailingNewline: true,
        });
        expect(modeA?.linearHash).toBeUndefined();
        expect(modeA?.chunkHasher.toSerializedDigest()).toEqual(digest);
        expect(verifyCalls).toHaveLength(1);
        expect(verifyCalls[0]).toContain('--expected-chunk-root');

        verifyCalls.length = 0;
        const modeB = await seedVerifiedPromptPrefixStateAsync({
          filePath,
          prefixSize: payload.length,
          expectedSha256: sha,
          requireTrailingNewline: true,
        });
        expect(modeB?.linearHash).toBeUndefined();
        expect(modeB?.chunkHasher.toSerializedDigest()).toEqual(digest);
        expect(verifyCalls).toHaveLength(1);
        expect(verifyCalls[0]).toContain('--expected-sha256');

        // Sub-threshold legacy sidecar keeps both linearHash + chunkHasher via OpenSSL.
        setPromptTimeChunkDigestMinBytesForTesting(payload.length + 1024);
        verifyCalls.length = 0;
        const subThreshold = await seedVerifiedPromptPrefixStateAsync({
          filePath,
          prefixSize: payload.length,
          expectedSha256: sha,
          requireTrailingNewline: true,
        });
        expect(subThreshold?.linearHash?.copy().digest('hex')).toBe(sha);
        expect(subThreshold?.chunkHasher.toSerializedDigest()).toEqual(digest);
        expect(verifyCalls).toHaveLength(0);

        // Tamper rejects both Mode A and Mode B.
        setPromptTimeChunkDigestMinBytesForTesting(0);
        const tampered = Buffer.from(payload);
        tampered[5] ^= 0x01;
        await fs.writeFile(filePath, tampered);
        expect(
          await seedVerifiedPromptPrefixStateAsync({
            filePath,
            prefixSize: tampered.length,
            expectedChunkDigest: digest,
            requireTrailingNewline: true,
          }),
        ).toBeUndefined();
        expect(
          await seedVerifiedPromptPrefixStateAsync({
            filePath,
            prefixSize: tampered.length,
            expectedSha256: sha,
            requireTrailingNewline: true,
          }),
        ).toBeUndefined();
      } finally {
        setSessionScannerExecFileForTesting(undefined);
        delete process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'];
      }
    });
  },
);

describe('warm prompt prefix cache bounds', () => {
  const MAX_ENTRIES = 256;
  const MAX_BYTES = 8 * 1024 * 1024;
  const BASE_BYTES = 256;

  const mkState = (ino: number, fullChunks: number): WarmPromptPrefixState => {
    const totalLength = fullChunks * PREFIX_CHUNK_SIZE;
    return {
      dev: 1,
      ino,
      snapshotSize: totalLength,
      chunkState: {
        chunkSize: PREFIX_CHUNK_SIZE,
        totalLength,
        fullChunkHashes: Buffer.alloc(fullChunks * 32),
        chunkRoot: 'a'.repeat(64),
        tailMidstate: Sha256Incremental.create().exportMidstate(),
      },
    };
  };

  beforeEach(() => {
    clearWarmPromptPrefixCache();
  });

  afterEach(() => {
    clearWarmPromptPrefixCache();
  });

  it('evicts the oldest entries once the entry cap is exceeded', () => {
    for (let i = 0; i < MAX_ENTRIES + 44; i++) {
      rememberWarmPromptPrefixState(`/repo/s-${i}.jsonl`, mkState(i + 1, 1));
    }
    const stats = getWarmPromptPrefixCacheStatsForTesting();
    expect(stats.entries).toBe(MAX_ENTRIES);
    expect(stats.bytes).toBe(MAX_ENTRIES * (BASE_BYTES + 32));
    // The 44 oldest keys are gone; the boundary and newest survive.
    for (let i = 0; i < 44; i++) {
      expect(hasWarmPromptPrefixStateForTesting(`/repo/s-${i}.jsonl`)).toBe(
        false,
      );
    }
    expect(hasWarmPromptPrefixStateForTesting('/repo/s-44.jsonl')).toBe(true);
    expect(
      hasWarmPromptPrefixStateForTesting(`/repo/s-${MAX_ENTRIES + 43}.jsonl`),
    ).toBe(true);
  });

  it('evicts on the byte cap even while under the entry cap', () => {
    // 2048 full chunks => 64 KiB + 256 B per entry; seeding 140 entries stays
    // strictly below the 256-entry cap so every eviction is driven solely by
    // the 8 MiB byte budget.
    const perEntry = BASE_BYTES + 2048 * 32;
    const seeded = 140;
    expect(seeded).toBeLessThan(MAX_ENTRIES);
    for (let i = 0; i < seeded; i++) {
      rememberWarmPromptPrefixState(
        `/repo/big-${i}.jsonl`,
        mkState(i + 1, 2048),
      );
    }
    const stats = getWarmPromptPrefixCacheStatsForTesting();
    expect(stats.bytes).toBeLessThanOrEqual(MAX_BYTES);
    expect(stats.entries).toBe(Math.floor(MAX_BYTES / perEntry));
    expect(stats.entries).toBeLessThan(seeded);
    expect(stats.bytes).toBe(stats.entries * perEntry);
    expect(hasWarmPromptPrefixStateForTesting('/repo/big-0.jsonl')).toBe(false);
    expect(
      hasWarmPromptPrefixStateForTesting(`/repo/big-${seeded - 1}.jsonl`),
    ).toBe(true);
  });

  it('accepts an exact-budget state and rejects an oversize state without disturbing entries already cached', () => {
    const exactBudgetChunks = (MAX_BYTES - BASE_BYTES) / 32;
    rememberWarmPromptPrefixState(
      '/repo/exact.jsonl',
      mkState(1, exactBudgetChunks),
    );
    expect(getWarmPromptPrefixCacheStatsForTesting()).toEqual({
      entries: 1,
      bytes: MAX_BYTES,
    });
    expect(hasWarmPromptPrefixStateForTesting('/repo/exact.jsonl')).toBe(true);

    clearWarmPromptPrefixCache();
    rememberWarmPromptPrefixState('/repo/keep.jsonl', mkState(2, 1));
    rememberWarmPromptPrefixState(
      '/repo/huge.jsonl',
      mkState(3, exactBudgetChunks + 1),
    );
    // Rejecting up front matters: relying on the eviction loop instead would
    // insert the oversize state and then evict the whole cache, including the
    // unrelated entry that was already warm.
    expect(getWarmPromptPrefixCacheStatsForTesting()).toEqual({
      entries: 1,
      bytes: BASE_BYTES + 32,
    });
    expect(hasWarmPromptPrefixStateForTesting('/repo/huge.jsonl')).toBe(false);
    expect(hasWarmPromptPrefixStateForTesting('/repo/keep.jsonl')).toBe(true);
  });

  it('does not double-count bytes when re-remembering or clearing a path', () => {
    rememberWarmPromptPrefixState('/repo/a.jsonl', mkState(1, 1));
    expect(getWarmPromptPrefixCacheStatsForTesting().bytes).toBe(
      BASE_BYTES + 32,
    );
    // Same path, larger state: replaces rather than accumulates.
    rememberWarmPromptPrefixState('/repo/a.jsonl', mkState(1, 3));
    expect(getWarmPromptPrefixCacheStatsForTesting()).toEqual({
      entries: 1,
      bytes: BASE_BYTES + 96,
    });
    // Re-remembering also refreshes recency, so a later insert evicts the
    // other path rather than this one.
    rememberWarmPromptPrefixState('/repo/b.jsonl', mkState(2, 1));
    rememberWarmPromptPrefixState('/repo/a.jsonl', mkState(1, 3));
    // One insert past the cap: exactly one eviction, which must take the
    // least-recently-used 'b' rather than the refreshed 'a'.
    for (let i = 0; i < MAX_ENTRIES - 1; i++) {
      rememberWarmPromptPrefixState(`/repo/f-${i}.jsonl`, mkState(i + 3, 1));
    }
    expect(getWarmPromptPrefixCacheStatsForTesting().entries).toBe(MAX_ENTRIES);
    expect(hasWarmPromptPrefixStateForTesting('/repo/b.jsonl')).toBe(false);
    expect(hasWarmPromptPrefixStateForTesting('/repo/a.jsonl')).toBe(true);
    clearWarmPromptPrefixCache();
    expect(getWarmPromptPrefixCacheStatsForTesting()).toEqual({
      entries: 0,
      bytes: 0,
    });
  });
});
