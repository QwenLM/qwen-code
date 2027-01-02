/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { Storage } from '../config/storage.js';
import {
  ARTIFACT_RECORD_SUBTYPES,
  MANAGED_SESSION_RECORD_SUBTYPES,
  NON_CONVERSATION_RECORD_SUBTYPES,
} from '../utils/transcript-records.js';
import {
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  stableSessionArtifactId,
} from './session-artifact-persistence.js';
import {
  ARTIFACT_SCAN_CANDIDATE_CONCURRENCY,
  RUST_ARTIFACT_SCAN_DEFAULT_MIN_BYTES,
  RUST_ARTIFACT_SCAN_DEFAULT_MIN_FILES,
  collectArtifactScanBatchCandidates,
  getRustArtifactScanMinBytes,
  getRustArtifactScanMinFiles,
  hasArtifactScanHelper,
  isRustArtifactScanDisabled,
  resetSessionArtifactScannerForTesting,
  runWithArtifactScanBatch,
  scanSessionArtifactsBatchWithRust,
  setArtifactLibraryMaxRetainedEstimateBytesForTest,
  setSessionArtifactScanSpawnForTesting,
  startArtifactScanBatch,
  type PrefetchedArtifactScanIdentity,
} from './session-artifact-scanner.js';
import { resolveSessionScanner } from './session-scanner.js';
import {
  SessionArtifactLibraryError,
  SessionService,
  SessionStorageEntryError,
} from './sessionService.js';
import {
  SessionTranscriptTooLargeError,
  setSessionTranscriptMaxLineBytesForTest,
} from './session-transcript-reader.js';
import { SessionTranscriptChangedError } from './session-writer-lease.js';

const STAMP = '2026-10-20T00:00:00.000Z';

function makeWorkspaceArtifact(
  sessionId: string,
  workspacePath: string,
  title = 'Report',
) {
  return {
    id: stableSessionArtifactId(sessionId, `workspace:${workspacePath}`),
    title,
    kind: 'file',
    storage: 'workspace',
    workspacePath,
    source: 'tool',
    status: 'available',
    retention: 'restorable',
    clientRetained: false,
    createdAt: STAMP,
    updatedAt: STAMP,
  };
}

function makeArtifactEventRecord(
  sessionId: string,
  cwd: string,
  opts: {
    uuid: string;
    parentUuid: string | null;
    sequence: number;
    workspacePath: string;
    title?: string;
    action?: 'created' | 'updated' | 'removed';
  },
) {
  const artifact = makeWorkspaceArtifact(
    sessionId,
    opts.workspacePath,
    opts.title,
  );
  return {
    uuid: opts.uuid,
    parentUuid: opts.parentUuid,
    sessionId,
    cwd,
    timestamp: STAMP,
    version: '0.29.5',
    type: 'system',
    subtype: 'session_artifact_event',
    systemPayload: {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId,
      sequence: opts.sequence,
      recordedAt: STAMP,
      changes: [
        opts.action === 'removed'
          ? {
              action: 'removed',
              artifactId: artifact.id,
              reason: 'explicit',
            }
          : {
              action: opts.action ?? 'created',
              artifactId: artifact.id,
              artifact,
            },
      ],
    },
  };
}

function makeArtifactSnapshotRecord(
  sessionId: string,
  cwd: string,
  opts: {
    uuid: string;
    parentUuid: string | null;
    sequence: number;
    workspacePaths: readonly string[];
    tombstonedPaths?: readonly string[];
  },
) {
  return {
    uuid: opts.uuid,
    parentUuid: opts.parentUuid,
    sessionId,
    cwd,
    timestamp: STAMP,
    version: '0.29.5',
    type: 'system',
    subtype: 'session_artifact_snapshot',
    systemPayload: {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId,
      sequence: opts.sequence,
      recordedAt: STAMP,
      artifacts: opts.workspacePaths.map((wp) =>
        makeWorkspaceArtifact(sessionId, wp, `Snap ${wp}`),
      ),
      tombstonedIds: (opts.tombstonedPaths ?? []).map((wp) =>
        stableSessionArtifactId(sessionId, `workspace:${wp}`),
      ),
      stickyEphemeralIds: [],
    },
  };
}

function makeFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    killed: boolean;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

describe('session-artifact-scanner env controls', () => {
  const envKeys = [
    'QWEN_DISABLE_RUST_SESSION_SCAN',
    'QWEN_DISABLE_RUST_ARTIFACT_SCAN',
    'QWEN_ARTIFACT_SCAN_MIN_BYTES',
    'QWEN_ARTIFACT_SCAN_MIN_FILES',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('respects per-feature and global kill switches', () => {
    expect(isRustArtifactScanDisabled()).toBe(false);
    process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'] = '1';
    expect(isRustArtifactScanDisabled()).toBe(true);
    process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'] = 'true';
    expect(isRustArtifactScanDisabled()).toBe(true);
    delete process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'];
    process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = '1';
    expect(isRustArtifactScanDisabled()).toBe(true);
  });

  it('parses byte and file thresholds with safe defaults', () => {
    expect(getRustArtifactScanMinBytes()).toBe(
      RUST_ARTIFACT_SCAN_DEFAULT_MIN_BYTES,
    );
    expect(getRustArtifactScanMinFiles()).toBe(
      RUST_ARTIFACT_SCAN_DEFAULT_MIN_FILES,
    );
    process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = '0';
    process.env['QWEN_ARTIFACT_SCAN_MIN_FILES'] = '3';
    expect(getRustArtifactScanMinBytes()).toBe(0);
    expect(getRustArtifactScanMinFiles()).toBe(3);

    process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = '-10';
    process.env['QWEN_ARTIFACT_SCAN_MIN_FILES'] = 'not-a-number';
    expect(getRustArtifactScanMinBytes()).toBe(
      RUST_ARTIFACT_SCAN_DEFAULT_MIN_BYTES,
    );
    expect(getRustArtifactScanMinFiles()).toBe(
      RUST_ARTIFACT_SCAN_DEFAULT_MIN_FILES,
    );
  });
});

describe('session-artifact-scanner wire contract, lifecycle & fail-closed behavior (always-run)', () => {
  const envKeys = [
    'QWEN_DISABLE_RUST_SESSION_SCAN',
    'QWEN_DISABLE_RUST_ARTIFACT_SCAN',
    'QWEN_ARTIFACT_SCAN_MIN_BYTES',
    'QWEN_ARTIFACT_SCAN_MIN_FILES',
    'QWEN_SESSION_SCAN_BIN',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};

  let tempDir: string;
  let sampleFile: string;
  let sampleId: string;

  beforeEach(async () => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    resetSessionArtifactScannerForTesting();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-art-scan-life-'));
    sampleId = randomUUID();
    sampleFile = path.join(tempDir, `${sampleId}.jsonl`);
    await fs.writeFile(
      sampleFile,
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: sampleId,
        cwd: tempDir,
        timestamp: STAMP,
        version: '0.29.5',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hi' }] },
      }) + '\n',
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    setArtifactLibraryMaxRetainedEstimateBytesForTest(undefined);
    resetSessionArtifactScannerForTesting();
    vi.restoreAllMocks();
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('sends exact argv and NDJSON stdin payload and parses a successful header->result->done stream', async () => {
    const fakeBin = path.join(tempDir, 'fake-helper-ok');
    await fs.writeFile(fakeBin, '');
    const st = await fs.lstat(sampleFile);
    let capturedArgs: readonly string[] = [];
    let capturedStdin = '';

    const artRec = makeArtifactEventRecord(sampleId, tempDir, {
      uuid: 'art-wire',
      parentUuid: 'u1',
      sequence: 1,
      workspacePath: 'wire.md',
    });

    setSessionArtifactScanSpawnForTesting(((
      _cmd: string,
      args: readonly string[],
    ) => {
      capturedArgs = args;
      const child = makeFakeChild();
      child.stdin.on('data', (chunk: Buffer) => {
        capturedStdin += chunk.toString('utf8');
      });
      child.stdin.on('end', () => {
        child.stdout.write('{"version":1,"type":"header"}\n');
        child.stdout.write(
          JSON.stringify({
            type: 'result',
            key: sampleFile,
            status: 'ok',
            firstCwd: tempDir,
            firstVersion: '0.29.5',
            artifactParentUuid: 'u1',
            artifactRecords: [artRec],
          }) + '\n',
        );
        child.stdout.end('{"type":"done"}\n');
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as typeof spawn);

    const res = await scanSessionArtifactsBatchWithRust(
      [
        {
          key: sampleFile,
          filePath: sampleFile,
          expectedSessionId: sampleId,
          expectedSize: st.size,
          expectedDev: st.dev,
          expectedIno: st.ino,
        },
      ],
      {
        binaryPath: fakeBin,
        maxLineBytes: 8192,
        maxRetainedBytes: 65536,
        threads: 2,
      },
    );

    expect(capturedArgs).toEqual([
      'scan-artifacts',
      '-',
      '--max-line-bytes',
      '8192',
      '--max-retained-bytes',
      '65536',
      '--threads',
      '2',
    ]);
    expect(JSON.parse(capturedStdin.trim())).toEqual({
      key: sampleFile,
      path: sampleFile,
      expectedSessionId: sampleId,
      expectedSize: st.size,
      expectedDev: st.dev,
      expectedIno: st.ino,
    });
    expect(res?.get(sampleFile)).toEqual({
      key: sampleFile,
      status: 'ok',
      firstCwd: tempDir,
      firstVersion: '0.29.5',
      artifactParentUuid: 'u1',
      artifactRecords: [artRec],
    });
  });

  it('returns fallback for lone-surrogate targets without spawning or retiring the helper', async () => {
    const fakeBin = path.join(tempDir, 'fake-helper-surrogate');
    await fs.writeFile(fakeBin, '');
    let spawns = 0;
    setSessionArtifactScanSpawnForTesting((() => {
      spawns += 1;
      return makeFakeChild();
    }) as unknown as typeof spawn);

    const badKey = 'bad-\uD800-key';
    const res = await scanSessionArtifactsBatchWithRust(
      [
        {
          key: badKey,
          filePath: sampleFile,
          expectedSessionId: 'id-\uD800',
          expectedSize: 10,
        },
      ],
      { binaryPath: fakeBin },
    );
    expect(spawns).toBe(0);
    expect(res?.get(badKey)).toEqual({ key: badKey, status: 'fallback' });
    expect(hasArtifactScanHelper(fakeBin)).toBe(true);
  });

  it.each([2, 126, 127])(
    'retires binary permanently on exit code %i',
    async (code) => {
      const fakeBin = path.join(tempDir, `fake-helper-exit-${code}`);
      await fs.writeFile(fakeBin, '');
      let spawns = 0;
      setSessionArtifactScanSpawnForTesting((() => {
        spawns += 1;
        const child = makeFakeChild();
        queueMicrotask(() => {
          child.exitCode = code;
          child.stdout.end();
          child.emit('close', code, null);
        });
        return child;
      }) as unknown as typeof spawn);

      const st = await fs.lstat(sampleFile);
      const target = {
        key: sampleFile,
        filePath: sampleFile,
        expectedSessionId: sampleId,
        expectedSize: st.size,
      };
      expect(
        await scanSessionArtifactsBatchWithRust([target], {
          binaryPath: fakeBin,
        }),
      ).toBeUndefined();
      expect(spawns).toBe(1);
      expect(hasArtifactScanHelper(fakeBin)).toBe(false);

      expect(
        await scanSessionArtifactsBatchWithRust([target], {
          binaryPath: fakeBin,
        }),
      ).toBeUndefined();
      expect(spawns).toBe(1);
    },
  );

  it('retires binary on synchronous spawn ENOENT throw and async ENOEXEC error event', async () => {
    const binSync = path.join(tempDir, 'fake-helper-sync-enoent');
    const binAsync = path.join(tempDir, 'fake-helper-async-enoexec');
    await fs.writeFile(binSync, '');
    await fs.writeFile(binAsync, '');
    const st = await fs.lstat(sampleFile);
    const target = {
      key: sampleFile,
      filePath: sampleFile,
      expectedSessionId: sampleId,
      expectedSize: st.size,
    };

    setSessionArtifactScanSpawnForTesting((() => {
      const err = Object.assign(new Error('not found'), { code: 'ENOENT' });
      throw err;
    }) as unknown as typeof spawn);
    expect(
      await scanSessionArtifactsBatchWithRust([target], {
        binaryPath: binSync,
      }),
    ).toBeUndefined();
    expect(hasArtifactScanHelper(binSync)).toBe(false);

    setSessionArtifactScanSpawnForTesting((() => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.emit(
          'error',
          Object.assign(new Error('exec format'), { code: 'ENOEXEC' }),
        );
      });
      return child;
    }) as unknown as typeof spawn);
    expect(
      await scanSessionArtifactsBatchWithRust([target], {
        binaryPath: binAsync,
      }),
    ).toBeUndefined();
    expect(hasArtifactScanHelper(binAsync)).toBe(false);
  });

  it('ignores stdin EPIPE without throwing or retiring when helper still succeeds', async () => {
    const fakeBin = path.join(tempDir, 'fake-helper-epipe');
    await fs.writeFile(fakeBin, '');
    setSessionArtifactScanSpawnForTesting((() => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdin.emit(
          'error',
          Object.assign(new Error('epipe'), { code: 'EPIPE' }),
        );
        child.stdout.end(
          `{"version":1,"type":"header"}\n{"type":"result","key":${JSON.stringify(sampleFile)},"status":"empty"}\n{"type":"done"}\n`,
        );
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as typeof spawn);

    const st = await fs.lstat(sampleFile);
    const res = await scanSessionArtifactsBatchWithRust(
      [
        {
          key: sampleFile,
          filePath: sampleFile,
          expectedSessionId: sampleId,
          expectedSize: st.size,
        },
      ],
      { binaryPath: fakeBin },
    );
    expect(res?.get(sampleFile)).toEqual({ key: sampleFile, status: 'empty' });
    expect(hasArtifactScanHelper(fakeBin)).toBe(true);
  });

  it('does not retire binary on transient exit code 1', async () => {
    const fakeBin = path.join(tempDir, 'fake-helper-transient');
    await fs.writeFile(fakeBin, '');
    let spawns = 0;
    setSessionArtifactScanSpawnForTesting((() => {
      spawns += 1;
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.exitCode = 1;
        child.stdout.end();
        child.emit('close', 1, null);
      });
      return child;
    }) as unknown as typeof spawn);

    const st = await fs.lstat(sampleFile);
    const target = {
      key: sampleFile,
      filePath: sampleFile,
      expectedSessionId: sampleId,
      expectedSize: st.size,
    };
    expect(
      await scanSessionArtifactsBatchWithRust([target], {
        binaryPath: fakeBin,
      }),
    ).toBeUndefined();
    expect(hasArtifactScanHelper(fakeBin)).toBe(true);
    expect(
      await scanSessionArtifactsBatchWithRust([target], {
        binaryPath: fakeBin,
      }),
    ).toBeUndefined();
    expect(spawns).toBe(2);
  });

  it.each([
    ['missing header', '{"type":"done"}\n', true],
    ['malformed json', '{"version":1,"type":"header"}\n{broken\n', true],
    ['missing done', '{"version":1,"type":"header"}\n', false],
    [
      'unexpected key',
      '{"version":1,"type":"header"}\n{"type":"result","key":"other","status":"empty"}\n{"type":"done"}\n',
      true,
    ],
    [
      'duplicate result key',
      (key: string) =>
        `{"version":1,"type":"header"}\n{"type":"result","key":${JSON.stringify(key)},"status":"empty"}\n{"type":"result","key":${JSON.stringify(key)},"status":"empty"}\n{"type":"done"}\n`,
      true,
    ],
    // The one-shot arm used to accept a second `done` and to ignore empty
    // lines entirely, while this module's worker arm rejected both.
    [
      'duplicate done',
      '{"version":1,"type":"header"}\n{"type":"done"}\n{"type":"done"}\n',
      true,
    ],
    [
      'empty-line flood',
      `{"version":1,"type":"header"}\n${'\n'.repeat(1025)}{"type":"done"}\n`,
      true,
    ],
  ])(
    'fails closed and kills child on protocol violation (%s)',
    async (_label, stdoutSpec, expectKill) => {
      const fakeBin = path.join(tempDir, 'fake-helper-proto');
      await fs.writeFile(fakeBin, '');
      let capturedChild: ReturnType<typeof makeFakeChild> | undefined;
      setSessionArtifactScanSpawnForTesting((() => {
        capturedChild = makeFakeChild();
        const child = capturedChild;
        const payload =
          typeof stdoutSpec === 'function'
            ? stdoutSpec(sampleFile)
            : stdoutSpec;
        queueMicrotask(() => {
          child.stdout.write(payload);
          child.stdout.end();
          child.exitCode = 0;
          child.emit('close', 0, null);
        });
        return child;
      }) as unknown as typeof spawn);

      const st = await fs.lstat(sampleFile);
      const res = await scanSessionArtifactsBatchWithRust(
        [
          {
            key: sampleFile,
            filePath: sampleFile,
            expectedSessionId: sampleId,
            expectedSize: st.size,
          },
        ],
        { binaryPath: fakeBin },
      );
      expect(res).toBeUndefined();
      if (expectKill) {
        expect(capturedChild?.kill).toHaveBeenCalled();
      }
    },
  );

  it('enforces 30s inactivity watchdog without retiring binary, and resets timer on progress', async () => {
    vi.useFakeTimers();
    const fakeBin = path.join(tempDir, 'fake-helper-watchdog');
    await fs.writeFile(fakeBin, '');
    const st = await fs.lstat(sampleFile);
    const target = {
      key: sampleFile,
      filePath: sampleFile,
      expectedSessionId: sampleId,
      expectedSize: st.size,
    };

    // 1. Silent hang -> killed at 30s, not retired.
    let stalledChild: ReturnType<typeof makeFakeChild> | undefined;
    setSessionArtifactScanSpawnForTesting((() => {
      stalledChild = makeFakeChild();
      return stalledChild;
    }) as unknown as typeof spawn);
    const stalledPromise = scanSessionArtifactsBatchWithRust([target], {
      binaryPath: fakeBin,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await stalledPromise).toBeUndefined();
    expect(stalledChild?.kill).toHaveBeenCalledOnce();
    expect(hasArtifactScanHelper(fakeBin)).toBe(true);

    // 2. Progress at 20s and completion at 40s -> succeeds without kill.
    let activeChild: ReturnType<typeof makeFakeChild> | undefined;
    setSessionArtifactScanSpawnForTesting((() => {
      activeChild = makeFakeChild();
      return activeChild;
    }) as unknown as typeof spawn);
    const activePromise = scanSessionArtifactsBatchWithRust([target], {
      binaryPath: fakeBin,
    });
    await vi.advanceTimersByTimeAsync(20_000);
    activeChild?.stdout.write('{"version":1,"type":"header"}\n');
    await vi.advanceTimersByTimeAsync(20_000);
    activeChild?.stdout.end(
      `{"type":"result","key":${JSON.stringify(sampleFile)},"status":"empty"}\n{"type":"done"}\n`,
    );
    activeChild!.exitCode = 0;
    activeChild?.emit('close', 0, null);
    const res = await activePromise;
    expect(res?.get(sampleFile)).toEqual({ key: sampleFile, status: 'empty' });
    expect(activeChild?.kill).not.toHaveBeenCalled();
  });

  it('kills child and resolves undefined when aborted via AbortSignal', async () => {
    const fakeBin = path.join(tempDir, 'fake-helper-abort');
    await fs.writeFile(fakeBin, '');
    let capturedChild: ReturnType<typeof makeFakeChild> | undefined;
    setSessionArtifactScanSpawnForTesting((() => {
      capturedChild = makeFakeChild();
      return capturedChild;
    }) as unknown as typeof spawn);

    const controller = new AbortController();
    const st = await fs.lstat(sampleFile);
    const pending = scanSessionArtifactsBatchWithRust(
      [
        {
          key: sampleFile,
          filePath: sampleFile,
          expectedSessionId: sampleId,
          expectedSize: st.size,
        },
      ],
      { binaryPath: fakeBin, signal: controller.signal },
    );
    controller.abort();
    expect(await pending).toBeUndefined();
    expect(capturedChild?.kill).toHaveBeenCalledOnce();
  });

  it('does not spawn a replacement single-session helper when an active batch lookup was aborted', async () => {
    const ws = path.join(tempDir, 'ws-abort-batch');
    const rt = path.join(tempDir, 'rt-abort-batch');
    await fs.mkdir(ws);
    const storage = new Storage(ws, rt);
    const chats = path.join(storage.getProjectDir(), 'chats');
    await fs.mkdir(chats, { recursive: true });

    const sid = randomUUID();
    await fs.writeFile(
      path.join(chats, `${sid}.jsonl`),
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: sid,
        cwd: ws,
        timestamp: STAMP,
        version: '0.29.5',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      }) + '\n',
    );

    let spawnsAfterAbort = 0;
    setSessionArtifactScanSpawnForTesting((() => {
      spawnsAfterAbort += 1;
      return makeFakeChild();
    }) as unknown as typeof spawn);
    process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = '0';

    const service = new SessionService(ws, { runtimeBaseDir: rt });
    const snapshot = await runWithArtifactScanBatch(
      { get: async () => undefined },
      () => service.readSessionArtifactSnapshot(sid),
    );
    expect(spawnsAfterAbort).toBe(0);
    expect(snapshot?.artifacts).toEqual([]);
  });

  it('bounds aggregate TS batch retained payloads and releases consumed slots immediately', async () => {
    const fakeBin = path.join(tempDir, 'fake-helper-batch-cap');
    await fs.writeFile(fakeBin, '');
    process.env['QWEN_SESSION_SCAN_BIN'] = fakeBin;
    process.env['QWEN_ARTIFACT_SCAN_MIN_FILES'] = '2';

    const identities: PrefetchedArtifactScanIdentity[] = [];
    for (let i = 0; i < 4; i += 1) {
      const sid = randomUUID();
      const fp = path.join(tempDir, `cap-${i}-${sid}.jsonl`);
      await fs.writeFile(fp, '{"u":1}\n');
      const st = await fs.lstat(fp);
      identities.push({
        filePath: fp,
        expectedSessionId: sid,
        size: st.size,
        dev: st.dev,
        ino: st.ino,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
      });
    }

    const bigTitle = 't'.repeat(600);
    const resultLines = identities.map((id) => {
      const art = makeArtifactEventRecord(id.expectedSessionId, tempDir, {
        uuid: 'art-big',
        parentUuid: 'u1',
        sequence: 1,
        workspacePath: 'big.md',
        title: bigTitle,
      });
      return JSON.stringify({
        type: 'result',
        key: id.filePath,
        status: 'ok',
        firstCwd: tempDir,
        firstVersion: '0.29.5',
        artifactParentUuid: 'u1',
        artifactRecords: [art],
      });
    });

    // Derive the per-file cap directly from the measured JSON line length so
    // the 2x multiplier pin is independent of tempDir path length:
    // - at 2x (1.6 * est): result[0] fits (1.0x), results[1..3] drop (2.0x > 1.6x)
    // - at 3x (2.4 * est): result[1] would also fit (2.0x <= 2.4x), failing the test.
    const perResultEstimate = 256 + resultLines[0]!.length * 2;
    const perFileCap = Math.ceil(perResultEstimate * 0.8);
    setArtifactLibraryMaxRetainedEstimateBytesForTest(perFileCap);

    let streamFinished!: () => void;
    const streamDone = new Promise<void>((resolve) => {
      streamFinished = resolve;
    });

    setSessionArtifactScanSpawnForTesting((() => {
      const child = makeFakeChild();
      child.stdin.resume();
      child.stdin.on('end', () => {
        child.stdout.write('{"version":1,"type":"header"}\n');
        for (const line of resultLines) {
          child.stdout.write(`${line}\n`);
        }
        child.stdout.end('{"type":"done"}\n');
        child.exitCode = 0;
        child.emit('close', 0, null);
        streamFinished();
      });
      return child;
    }) as unknown as typeof spawn);

    const batch = startArtifactScanBatch(identities);
    expect(batch).toBeDefined();
    await streamDone;
    const limits = {
      maxLineBytes: 32 * 1024 * 1024,
      maxRetainedBytes: perFileCap,
    };
    try {
      const firstHit = await batch!.lookup.get(identities[0]!, limits);
      expect(firstHit?.status).toBe('ok');
      // Consumed slot is immediately evicted (re-reading returns undefined).
      expect(await batch!.lookup.get(identities[0]!, limits)).toBeUndefined();

      // Exact 2x ceiling admits only identities[0]; all remaining 3 entries drop.
      const remaining = await Promise.all(
        identities.slice(1).map((id) => batch!.lookup.get(id, limits)),
      );
      expect(remaining).toEqual([undefined, undefined, undefined]);
    } finally {
      batch!.dispose();
    }
  });

  it('frees retained bytes upon interleaved consumption so subsequent near-cap results are admitted', async () => {
    const fakeBin = path.join(tempDir, 'fake-helper-interleaved');
    await fs.writeFile(fakeBin, '');
    process.env['QWEN_SESSION_SCAN_BIN'] = fakeBin;
    process.env['QWEN_ARTIFACT_SCAN_MIN_FILES'] = '2';

    const identities: PrefetchedArtifactScanIdentity[] = [];
    for (let i = 0; i < 2; i += 1) {
      const sid = randomUUID();
      const fp = path.join(tempDir, `interleave-${i}-${sid}.jsonl`);
      await fs.writeFile(fp, '{"u":1}\n');
      const st = await fs.lstat(fp);
      identities.push({
        filePath: fp,
        expectedSessionId: sid,
        size: st.size,
        dev: st.dev,
        ino: st.ino,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
      });
    }

    const nearCapLines = identities.map((identity) =>
      JSON.stringify({
        type: 'result',
        key: identity.filePath,
        status: 'ok',
        firstCwd: tempDir,
        firstVersion: '0.29.5',
        artifactParentUuid: 'u1',
        artifactRecords: [
          makeArtifactEventRecord(identity.expectedSessionId, tempDir, {
            uuid: 'art-near-cap',
            parentUuid: 'u1',
            sequence: 1,
            workspacePath: 'near-cap.md',
            title: 't'.repeat(600),
          }),
        ],
      }),
    );
    const perResultEstimate = 256 + nearCapLines[0]!.length * 2;
    const perFileCap = Math.ceil(perResultEstimate * 0.8);
    setArtifactLibraryMaxRetainedEstimateBytesForTest(perFileCap);

    let childRef: ReturnType<typeof makeFakeChild> | undefined;
    let stdinEnded!: () => void;
    const stdinReady = new Promise<void>((resolve) => {
      stdinEnded = resolve;
    });
    setSessionArtifactScanSpawnForTesting((() => {
      childRef = makeFakeChild();
      childRef.stdin.resume();
      childRef.stdin.on('end', () => {
        childRef!.stdout.write('{"version":1,"type":"header"}\n');
        stdinEnded();
      });
      return childRef;
    }) as unknown as typeof spawn);

    const batch = startArtifactScanBatch(identities);
    expect(batch).toBeDefined();
    await stdinReady;
    const limits = {
      maxLineBytes: 32 * 1024 * 1024,
      maxRetainedBytes: perFileCap,
    };
    try {
      // Emit only result[0] (1.0x <= 1.6x cap), consume it to free its bytes,
      // then emit result[1] (1.0x <= 1.6x). Without release-on-consume, live
      // bytes would stay at 1.0x and result[1] (2.0x > 1.6x) would be dropped.
      childRef!.stdout.write(`${nearCapLines[0]!}\n`);
      const first = await batch!.lookup.get(identities[0]!, limits);
      expect(first?.status).toBe('ok');

      childRef!.stdout.write(`${nearCapLines[1]!}\n`);
      childRef!.stdout.end('{"type":"done"}\n');
      childRef!.exitCode = 0;
      childRef!.emit('close', 0, null);

      const second = await batch!.lookup.get(identities[1]!, limits);
      expect(second?.status).toBe('ok');
    } finally {
      batch!.dispose();
    }
  });

  it('accounts for metadata on empty-artifact ok results under the batch aggregate ceiling', async () => {
    const fakeBin = path.join(tempDir, 'fake-helper-empty-meta-cap');
    await fs.writeFile(fakeBin, '');
    process.env['QWEN_SESSION_SCAN_BIN'] = fakeBin;
    process.env['QWEN_ARTIFACT_SCAN_MIN_FILES'] = '2';
    // Per-file cap = 1024 -> batch aggregate ceiling = 2048 bytes.
    setArtifactLibraryMaxRetainedEstimateBytesForTest(1024);

    const identities: PrefetchedArtifactScanIdentity[] = [];
    for (let i = 0; i < 6; i += 1) {
      const sid = randomUUID();
      const fp = path.join(tempDir, `meta-empty-${i}-${sid}.jsonl`);
      await fs.writeFile(fp, '{"u":1}\n');
      const st = await fs.lstat(fp);
      identities.push({
        filePath: fp,
        expectedSessionId: sid,
        size: st.size,
        dev: st.dev,
        ino: st.ino,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
      });
    }

    let streamFinished!: () => void;
    const streamDone = new Promise<void>((resolve) => {
      streamFinished = resolve;
    });
    setSessionArtifactScanSpawnForTesting((() => {
      const child = makeFakeChild();
      child.stdin.resume();
      child.stdin.on('end', () => {
        child.stdout.write('{"version":1,"type":"header"}\n');
        // Each empty-artifact result line is ~450 chars -> ~1156 B estimate.
        // Under a 2048 B aggregate cap, only result[0] fits; results[1..5]
        // must drop to undefined even though artifactRecords is [].
        for (const id of identities) {
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              key: id.filePath,
              status: 'ok',
              firstCwd: tempDir,
              firstVersion: 'v'.repeat(180),
              artifactParentUuid: 'p'.repeat(180),
              artifactRecords: [],
            }) + '\n',
          );
        }
        child.stdout.end('{"type":"done"}\n');
        child.exitCode = 0;
        child.emit('close', 0, null);
        streamFinished();
      });
      return child;
    }) as unknown as typeof spawn);

    const batch = startArtifactScanBatch(identities);
    expect(batch).toBeDefined();
    await streamDone;
    const limits = { maxLineBytes: 32 * 1024 * 1024, maxRetainedBytes: 1024 };
    try {
      const hits = await Promise.all(
        identities.map((id) => batch!.lookup.get(id, limits)),
      );
      expect(hits[0]?.status).toBe('ok');
      expect(hits.slice(1)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    } finally {
      batch!.dispose();
    }
  });

  it('bounds candidate inspection concurrency and stops dispatching further checks after abort', async () => {
    const ids = Array.from({ length: 24 }, () => randomUUID());

    // 1. Bounded concurrency <= ARTIFACT_SCAN_CANDIDATE_CONCURRENCY (8) across 24 IDs.
    let inFlight = 0;
    let maxInFlight = 0;
    const resolved = await collectArtifactScanBatchCandidates(
      ids,
      async (sid) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return {
          filePath: path.join(tempDir, `${sid}.jsonl`),
          expectedSessionId: sid,
          size: 100,
          dev: 1,
          ino: 1,
          mtimeMs: 1,
          ctimeMs: 1,
        };
      },
    );
    expect(resolved).toHaveLength(24);
    expect(maxInFlight).toBeLessThanOrEqual(
      ARTIFACT_SCAN_CANDIDATE_CONCURRENCY,
    );

    // 2. Aborting mid-collection stops submitting remaining session IDs.
    const abortController = new AbortController();
    let invoked = 0;
    const aborted = await collectArtifactScanBatchCandidates(
      ids,
      async (sid) => {
        invoked += 1;
        if (invoked === 2) {
          abortController.abort();
        }
        await new Promise((r) => setTimeout(r, 5));
        return {
          filePath: path.join(tempDir, `${sid}.jsonl`),
          expectedSessionId: sid,
          size: 100,
          dev: 1,
          ino: 1,
          mtimeMs: 1,
          ctimeMs: 1,
        };
      },
      { signal: abortController.signal },
    );
    expect(aborted).toEqual([]);
    expect(invoked).toBeLessThan(ids.length);
  });

  it('excludes foreign-workspace transcripts sharing the same sanitized chats directory before prefetch', async () => {
    const wsA = path.join(tempDir, 'shared_ws');
    const wsB = path.join(tempDir, 'shared-ws');
    const rt = path.join(tempDir, 'shared-rt');
    await fs.mkdir(wsA);
    await fs.mkdir(wsB);
    const storageA = new Storage(wsA, rt);
    const storageB = new Storage(wsB, rt);
    // Confirm both workspaces collide onto the exact same sanitized chats dir.
    expect(storageA.getProjectDir()).toBe(storageB.getProjectDir());
    const sharedChats = path.join(storageA.getProjectDir(), 'chats');
    await fs.mkdir(sharedChats, { recursive: true });

    const idA = randomUUID();
    const idB = randomUUID();
    const idTruncated = randomUUID();
    const idWhitespace = randomUUID();
    await fs.writeFile(
      path.join(sharedChats, `${idA}.jsonl`),
      JSON.stringify({
        uuid: 'uA',
        parentUuid: null,
        sessionId: idA,
        cwd: wsA,
        timestamp: STAMP,
        version: '0.29.5',
        type: 'user',
      }) + '\n',
    );
    await fs.writeFile(
      path.join(sharedChats, `${idB}.jsonl`),
      JSON.stringify({
        uuid: 'uB',
        parentUuid: null,
        sessionId: idB,
        cwd: wsB,
        timestamp: STAMP,
        version: '0.29.5',
        type: 'user',
      }) + '\n',
    );
    // Truncated and whitespace-only files have no verifiable first record and
    // must be excluded from prefetch so unknown-ownership files are never sent
    // to the native helper.
    await fs.writeFile(
      path.join(sharedChats, `${idTruncated}.jsonl`),
      '{"uuid":"uT","type":"user"',
    );
    await fs.writeFile(
      path.join(sharedChats, `${idWhitespace}.jsonl`),
      '   \n\t\n',
    );

    const serviceA = new SessionService(wsA, { runtimeBaseDir: rt });
    const candidates = await collectArtifactScanBatchCandidates(
      [idA, idB, idTruncated, idWhitespace],
      (sid) => serviceA.resolveArtifactScanCandidate(sid),
    );
    expect(candidates.map((c) => c.expectedSessionId)).toEqual([idA]);
  });

  it('exercises both service-level changed arms: throws on real post-lstat mutation and falls back to JS on transient mismatch', async () => {
    const ws = path.join(tempDir, 'ws-changed');
    const rt = path.join(tempDir, 'rt-changed');
    await fs.mkdir(ws);
    const storage = new Storage(ws, rt);
    const chats = path.join(storage.getProjectDir(), 'chats');
    await fs.mkdir(chats, { recursive: true });

    const fakeBin = path.join(tempDir, 'fake-helper-changed');
    await fs.writeFile(fakeBin, '');
    process.env['QWEN_SESSION_SCAN_BIN'] = fakeBin;
    process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = '0';

    const service = new SessionService(ws, { runtimeBaseDir: rt });

    // (a) Real post-lstat mutation while helper runs -> verifyUnchanged() throws SessionTranscriptChangedError.
    const mutatedId = randomUUID();
    const mutatedFile = path.join(chats, `${mutatedId}.jsonl`);
    const u1 = JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId: mutatedId,
      cwd: ws,
      timestamp: STAMP,
      version: '0.29.5',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'initial' }] },
    });
    await fs.writeFile(mutatedFile, `${u1}\n`);

    setSessionArtifactScanSpawnForTesting((() => {
      const child = makeFakeChild();
      child.stdin.resume();
      child.stdin.on('end', () => {
        void fs
          .appendFile(
            mutatedFile,
            JSON.stringify({
              uuid: 'u2',
              parentUuid: 'u1',
              sessionId: mutatedId,
              cwd: ws,
              timestamp: STAMP,
              version: '0.29.5',
              type: 'assistant',
            }) + '\n',
          )
          .then(() => {
            child.stdout.end(
              `{"version":1,"type":"header"}\n{"type":"result","key":${JSON.stringify(mutatedFile)},"status":"changed"}\n{"type":"done"}\n`,
            );
            child.exitCode = 0;
            child.emit('close', 0, null);
          });
      });
      return child;
    }) as unknown as typeof spawn);

    await expect(
      service.readSessionArtifactSnapshot(mutatedId),
    ).rejects.toThrow(SessionTranscriptChangedError);

    // (b) Transient batch 'changed' while on-disk file is actually unchanged -> verifyUnchanged() succeeds and falls through to JS.
    const stableId = randomUUID();
    const stableFile = path.join(chats, `${stableId}.jsonl`);
    await fs.writeFile(
      stableFile,
      [
        {
          uuid: 'u1',
          parentUuid: null,
          sessionId: stableId,
          cwd: ws,
          timestamp: STAMP,
          version: '0.29.5',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'stable' }] },
        },
        makeArtifactEventRecord(stableId, ws, {
          uuid: 'art-stable',
          parentUuid: 'u1',
          sequence: 1,
          workspacePath: 'stable.md',
        }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );

    const snap = await runWithArtifactScanBatch(
      {
        get: async (expected) => ({
          key: expected.filePath,
          status: 'changed',
        }),
      },
      () => service.readSessionArtifactSnapshot(stableId),
    );
    expect(snap?.artifacts.map((a) => a.workspacePath)).toEqual(['stable.md']);
  });
});

const hasRealBinary = Boolean(resolveSessionScanner());

describe.skipIf(!hasRealBinary)(
  'session-artifact-scanner dual-track parity with real Rust helper',
  () => {
    const envKeys = [
      'QWEN_DISABLE_RUST_SESSION_SCAN',
      'QWEN_DISABLE_RUST_ARTIFACT_SCAN',
      'QWEN_ARTIFACT_SCAN_MIN_BYTES',
      'QWEN_ARTIFACT_SCAN_MIN_FILES',
    ] as const;
    const savedEnv: Record<string, string | undefined> = {};

    let temp: string;
    let cwd: string;
    let runtime: string;
    let chatsDir: string;
    let archiveDir: string;
    let service: SessionService;

    beforeEach(async () => {
      for (const key of envKeys) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }
      resetSessionArtifactScannerForTesting();
      temp = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-art-parity-'));
      cwd = path.join(temp, 'workspace');
      runtime = path.join(temp, 'runtime');
      await fs.mkdir(cwd);
      const storage = new Storage(cwd, runtime);
      chatsDir = path.join(storage.getProjectDir(), 'chats');
      archiveDir = path.join(chatsDir, 'archive');
      await fs.mkdir(archiveDir, { recursive: true });
      service = new SessionService(cwd, { runtimeBaseDir: runtime });
    });

    afterEach(async () => {
      setArtifactLibraryMaxRetainedEstimateBytesForTest(undefined);
      setSessionTranscriptMaxLineBytesForTest(undefined);
      resetSessionArtifactScannerForTesting();
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      await fs.rm(temp, { recursive: true, force: true });
    });

    async function assertSingleParity(
      sessionId: string,
      opts: { expectRustSpawn?: boolean } = {},
    ) {
      const expectRustSpawn = opts.expectRustSpawn ?? true;
      let spawnCount = 0;
      setSessionArtifactScanSpawnForTesting(((
        ...args: Parameters<typeof spawn>
      ) => {
        spawnCount += 1;
        return spawn(...args);
      }) as typeof spawn);

      try {
        process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'] = '1';
        let jsOutcome:
          | { ok: true; value: unknown }
          | {
              ok: false;
              name?: string;
              code?: string;
              dimension?: string;
              measuredBytes?: number;
            };
        try {
          jsOutcome = {
            ok: true,
            value: await service.readSessionArtifactSnapshot(sessionId),
          };
        } catch (err) {
          const e = err as Error & {
            code?: string;
            dimension?: string;
            measuredBytes?: number;
          };
          jsOutcome = {
            ok: false,
            name: e.name,
            code: e.code,
            dimension: e.dimension,
            measuredBytes: e.measuredBytes,
          };
        }
        expect(spawnCount).toBe(0);

        delete process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'];
        process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = '0';
        let rustOutcome: typeof jsOutcome;
        try {
          rustOutcome = {
            ok: true,
            value: await service.readSessionArtifactSnapshot(sessionId),
          };
        } catch (err) {
          const e = err as Error & {
            code?: string;
            dimension?: string;
            measuredBytes?: number;
          };
          rustOutcome = {
            ok: false,
            name: e.name,
            code: e.code,
            dimension: e.dimension,
            measuredBytes: e.measuredBytes,
          };
        }
        if (expectRustSpawn) {
          expect(spawnCount).toBe(1);
        }

        expect(rustOutcome).toEqual(jsOutcome);
        return rustOutcome;
      } finally {
        setSessionArtifactScanSpawnForTesting(undefined);
      }
    }

    it('resolves active-chain artifacts, updated changes, and session_artifact_snapshot resets identically to JS', async () => {
      const id = randomUUID();
      const common = {
        sessionId: id,
        cwd,
        timestamp: STAMP,
        version: '0.29.5',
      };
      const records = [
        // Pre-first-prompt root artifact (parentUuid: null)
        makeArtifactEventRecord(id, cwd, {
          uuid: 'art-pre',
          parentUuid: null,
          sequence: 1,
          workspacePath: 'pre.md',
          title: 'Pre 🚀',
        }),
        {
          ...common,
          uuid: 'u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'first' }] },
        },
        // Abandoned branch after u1 -> should NOT appear in active snapshot
        {
          ...common,
          uuid: 'a-abandoned',
          parentUuid: 'u1',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'abandoned' }] },
        },
        makeArtifactEventRecord(id, cwd, {
          uuid: 'art-abandoned',
          parentUuid: 'a-abandoned',
          sequence: 2,
          workspacePath: 'abandoned.md',
        }),
        // Active branch from u1
        {
          ...common,
          uuid: 'a-active',
          parentUuid: 'u1',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'active' }] },
        },
        makeArtifactEventRecord(id, cwd, {
          uuid: 'art-active',
          parentUuid: 'a-active',
          sequence: 3,
          workspacePath: 'active.md',
        }),
        makeArtifactEventRecord(id, cwd, {
          uuid: 'art-updated',
          parentUuid: 'art-active',
          sequence: 4,
          workspacePath: 'active.md',
          title: 'Active Updated',
          action: 'updated',
        }),
        // Compaction/fork snapshot resets accumulator: drops pre.md/active.md and seeds snap.md
        makeArtifactSnapshotRecord(id, cwd, {
          uuid: 'art-snapshot',
          parentUuid: 'art-updated',
          sequence: 5,
          workspacePaths: ['snap.md'],
          tombstonedPaths: ['pre.md'],
        }),
        makeArtifactEventRecord(id, cwd, {
          uuid: 'art-after-snap',
          parentUuid: 'art-snapshot',
          sequence: 6,
          workspacePath: 'after-snap.md',
        }),
        // Trailing non-blocking side records
        {
          ...common,
          uuid: 'sources-1',
          parentUuid: 'a-active',
          type: 'system',
          subtype: 'session_sources_snapshot',
          systemPayload: { version: 1, revision: 1, sources: [] },
        },
        {
          ...common,
          uuid: 'title-1',
          parentUuid: 'a-active',
          type: 'system',
          subtype: 'custom_title',
          systemPayload: { customTitle: 'Active Title', titleSource: 'manual' },
        },
      ];
      const filePath = path.join(chatsDir, `${id}.jsonl`);
      await fs.writeFile(
        filePath,
        records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      );

      const st = await fs.lstat(filePath);
      const raw = await scanSessionArtifactsBatchWithRust([
        {
          key: filePath,
          filePath,
          expectedSessionId: id,
          expectedSize: st.size,
          expectedDev: st.dev,
          expectedIno: st.ino,
        },
      ]);
      const entry = raw?.get(filePath);
      expect(entry?.status).toBe('ok');
      if (entry?.status === 'ok') {
        expect(entry.artifactParentUuid).toBe('title-1');
        expect(entry.firstCwd).toBe(cwd);
        expect(entry.firstVersion).toBe('0.29.5');
        expect(entry.artifactRecords.map((r) => r.uuid)).toEqual([
          'art-pre',
          'art-active',
          'art-updated',
          'art-snapshot',
          'art-after-snap',
        ]);
      }

      const outcome = await assertSingleParity(id);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        const snap = outcome.value as {
          artifacts: Array<{ workspacePath?: string }>;
          tombstonedIds: string[];
        };
        expect(snap.artifacts.map((a) => a.workspacePath)).toEqual([
          'snap.md',
          'after-snap.md',
        ]);
        expect(snap.tombstonedIds).toContain(
          stableSessionArtifactId(id, 'workspace:pre.md'),
        );
      }
    });

    it('matches JS classification for every subtype in ARTIFACT_RECORD_SUBTYPES, MANAGED_SESSION_RECORD_SUBTYPES, and NON_CONVERSATION_RECORD_SUBTYPES', async () => {
      expect(ARTIFACT_RECORD_SUBTYPES.size).toBeGreaterThanOrEqual(2);
      expect(MANAGED_SESSION_RECORD_SUBTYPES.size).toBeGreaterThanOrEqual(4);
      expect(NON_CONVERSATION_RECORD_SUBTYPES.size).toBeGreaterThanOrEqual(6);

      for (const subtype of NON_CONVERSATION_RECORD_SUBTYPES) {
        const id = randomUUID();
        const common = {
          sessionId: id,
          cwd,
          timestamp: STAMP,
          version: '0.29.5',
        };
        // Place the side subtype between an active artifact and the next active turn
        // AND at the tail after an active artifact so both blocking vs non-blocking
        // and conversation vs non-conversation classification are exercised.
        const records = [
          { ...common, uuid: 'u1', parentUuid: null, type: 'user' },
          makeArtifactEventRecord(id, cwd, {
            uuid: 'art-mid',
            parentUuid: 'u1',
            sequence: 1,
            workspacePath: `mid-${subtype}.md`,
          }),
          {
            ...common,
            uuid: `side-mid-${subtype}`,
            parentUuid: 'u1',
            type: 'system',
            subtype,
          },
          { ...common, uuid: 'a1', parentUuid: 'u1', type: 'assistant' },
          makeArtifactEventRecord(id, cwd, {
            uuid: 'art-tail',
            parentUuid: 'a1',
            sequence: 2,
            workspacePath: `tail-${subtype}.md`,
          }),
          {
            ...common,
            uuid: `side-tail-${subtype}`,
            parentUuid: 'a1',
            type: 'system',
            subtype,
          },
        ];
        const filePath = path.join(chatsDir, `${id}.jsonl`);
        await fs.writeFile(
          filePath,
          records.map((r) => JSON.stringify(r)).join('\n') + '\n',
        );
        const st = await fs.lstat(filePath);
        const raw = await scanSessionArtifactsBatchWithRust([
          {
            key: filePath,
            filePath,
            expectedSessionId: id,
            expectedSize: st.size,
          },
        ]);
        expect({ subtype, status: raw?.get(filePath)?.status }).toEqual({
          subtype,
          status: 'ok',
        });
        await assertSingleParity(id);
      }
    });

    it('falls back cleanly on malformed, glued, duplicate-key, escaped-key, non-UTF-8, bare-CR, BOM, and whitespace-only files', async () => {
      const baseRecord = (id: string, uuid = 'u1') =>
        JSON.stringify({
          uuid,
          parentUuid: null,
          sessionId: id,
          cwd,
          timestamp: STAMP,
          version: '0.29.5',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
        });

      const cases: Array<{
        name: string;
        build: (id: string) => Buffer;
        assertOutcome?: (
          outcome: Awaited<ReturnType<typeof assertSingleParity>>,
        ) => void;
      }> = [
        {
          name: 'glued valid JSON objects',
          build: (id) =>
            Buffer.from(
              baseRecord(id, 'u1') +
                JSON.stringify({
                  uuid: 'a1',
                  parentUuid: 'u1',
                  sessionId: id,
                  cwd,
                  timestamp: STAMP,
                  version: '0.29.5',
                  type: 'assistant',
                  message: { role: 'model', parts: [{ text: 'ok' }] },
                }) +
                '\n',
            ),
          assertOutcome: (outcome) => {
            expect(outcome.ok).toBe(true);
          },
        },
        {
          name: 'glued artifact event recovered by JS after Rust fallback',
          build: (id) =>
            Buffer.from(
              baseRecord(id, 'u1') +
                JSON.stringify(
                  makeArtifactEventRecord(id, cwd, {
                    uuid: 'art-glued',
                    parentUuid: 'u1',
                    sequence: 1,
                    workspacePath: 'glued.md',
                  }),
                ) +
                '\n',
            ),
          assertOutcome: (outcome) => {
            expect(outcome.ok).toBe(true);
            if (outcome.ok) {
              const snap = outcome.value as {
                artifacts: Array<{ workspacePath?: string }>;
              };
              expect(snap.artifacts.map((a) => a.workspacePath)).toEqual([
                'glued.md',
              ]);
            }
          },
        },
        {
          name: 'unterminated trailing partial line',
          build: (id) =>
            Buffer.from(`${baseRecord(id, 'u1')}\n{"uuid":"b","type":"sys`),
          assertOutcome: (outcome) => {
            expect(outcome.ok).toBe(false);
          },
        },
        {
          name: 'truncated JSON line',
          build: (id) => Buffer.from(baseRecord(id) + '\n{broken\n'),
        },
        {
          name: 'duplicate top-level key',
          build: (id) =>
            Buffer.from(
              `{"uuid":"u1","uuid":"u2","parentUuid":null,"sessionId":"${id}","cwd":${JSON.stringify(cwd)},"timestamp":"${STAMP}","version":"0.29.5","type":"user"}\n`,
            ),
        },
        {
          name: 'escaped top-level key',
          build: (id) =>
            Buffer.from(
              `{"\\u0075uid":"u1","parentUuid":null,"sessionId":"${id}","cwd":${JSON.stringify(cwd)},"timestamp":"${STAMP}","version":"0.29.5","type":"user"}\n`,
            ),
        },
        {
          name: 'invalid UTF-8 bytes in payload',
          build: (id) =>
            Buffer.concat([
              Buffer.from(baseRecord(id) + '\n'),
              Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d, 0x0a]),
            ]),
        },
        {
          name: 'invalid UTF-8 bytes buried past 32 KiB inside systemPayload',
          build: (id) => {
            const prefix = `{"uuid":"u2","parentUuid":"u1","sessionId":"${id}","cwd":${JSON.stringify(cwd)},"timestamp":"${STAMP}","version":"0.29.5","type":"system","subtype":"attribution_snapshot","systemPayload":{"blob":"${'a'.repeat(40 * 1024)}`;
            return Buffer.concat([
              Buffer.from(baseRecord(id) + '\n' + prefix),
              Buffer.from([0xed, 0xa0, 0x80]),
              Buffer.from('"}}\n'),
            ]);
          },
        },
        {
          name: 'overlong UTF-8 bytes buried past 32 KiB inside systemPayload',
          build: (id) => {
            const prefix = `{"uuid":"u2","parentUuid":"u1","sessionId":"${id}","cwd":${JSON.stringify(cwd)},"timestamp":"${STAMP}","version":"0.29.5","type":"system","subtype":"attribution_snapshot","systemPayload":{"blob":"${'a'.repeat(40 * 1024)}`;
            return Buffer.concat([
              Buffer.from(baseRecord(id) + '\n' + prefix),
              Buffer.from([0xc0, 0x80]),
              Buffer.from('"}}\n'),
            ]);
          },
        },
        {
          name: '3-byte overlong UTF-8 bytes buried past 32 KiB inside systemPayload',
          build: (id) => {
            const prefix = `{"uuid":"u2","parentUuid":"u1","sessionId":"${id}","cwd":${JSON.stringify(cwd)},"timestamp":"${STAMP}","version":"0.29.5","type":"system","subtype":"attribution_snapshot","systemPayload":{"blob":"${'a'.repeat(40 * 1024)}`;
            return Buffer.concat([
              Buffer.from(baseRecord(id) + '\n' + prefix),
              Buffer.from([0xe0, 0x9f, 0x80]),
              Buffer.from('"}}\n'),
            ]);
          },
        },
        {
          name: 'form-feed control whitespace before JSON object',
          build: (id) => Buffer.from(`\x0c${baseRecord(id)}\n`),
        },
        {
          name: 'deep nesting (>256) inside systemPayload',
          build: (id) =>
            Buffer.from(
              `${baseRecord(id)}\n{"uuid":"u2","parentUuid":"u1","sessionId":"${id}","cwd":${JSON.stringify(cwd)},"timestamp":"${STAMP}","version":"0.29.5","type":"system","subtype":"attribution_snapshot","systemPayload":${'['.repeat(257)}1${']'.repeat(257)}}\n`,
            ),
        },
        {
          name: 'bare CR inside artifact record JSON',
          build: (id) => {
            const art = JSON.stringify(
              makeArtifactEventRecord(id, cwd, {
                uuid: 'art-cr',
                parentUuid: 'u1',
                sequence: 1,
                workspacePath: 'cr.md',
              }),
            ).replace('"subtype":', '\r"subtype":');
            expect(art).toContain('\r"subtype":');
            return Buffer.from(`${baseRecord(id)}\n${art}\n`);
          },
        },
        {
          name: 'UTF-8 BOM before JSON object',
          build: (id) => Buffer.from(`\uFEFF${baseRecord(id)}\n`),
        },
        {
          name: 'whitespace-only non-empty file',
          build: () => Buffer.from('   \n\t\n'),
        },
        {
          name: 'broken parent chain gap',
          build: (id) =>
            Buffer.from(
              baseRecord(id, 'u1') +
                '\n' +
                JSON.stringify({
                  uuid: 'u2',
                  parentUuid: 'missing-parent',
                  sessionId: id,
                  cwd,
                  timestamp: STAMP,
                  version: '0.29.5',
                  type: 'assistant',
                }) +
                '\n',
            ),
        },
        {
          name: 'parent cycle',
          build: (id) =>
            Buffer.from(
              JSON.stringify({
                uuid: 'u1',
                parentUuid: 'u2',
                sessionId: id,
                cwd,
                timestamp: STAMP,
                version: '0.29.5',
                type: 'user',
              }) +
                '\n' +
                JSON.stringify({
                  uuid: 'u2',
                  parentUuid: 'u1',
                  sessionId: id,
                  cwd,
                  timestamp: STAMP,
                  version: '0.29.5',
                  type: 'assistant',
                }) +
                '\n',
            ),
        },
      ];

      for (const testCase of cases) {
        const id = randomUUID();
        const filePath = path.join(chatsDir, `${id}.jsonl`);
        await fs.writeFile(filePath, testCase.build(id));
        const st = await fs.lstat(filePath);
        const raw = await scanSessionArtifactsBatchWithRust([
          {
            key: filePath,
            filePath,
            expectedSessionId: id,
            expectedSize: st.size,
          },
        ]);
        expect({
          caseName: testCase.name,
          status: raw?.get(filePath)?.status,
        }).toEqual({
          caseName: testCase.name,
          status: 'fallback',
        });
        const outcome = await assertSingleParity(id);
        testCase.assertOutcome?.(outcome);
      }
    });

    it.skipIf(process.platform === 'win32')(
      'refuses symlinks and FIFOs non-blockingly and matches JS errors',
      async () => {
        const targetId = randomUUID();
        const realPath = path.join(temp, 'outside.jsonl');
        await fs.writeFile(
          realPath,
          JSON.stringify({
            uuid: 'u1',
            parentUuid: null,
            sessionId: targetId,
            cwd,
            timestamp: STAMP,
            version: '0.29.5',
            type: 'user',
          }) + '\n',
        );
        const symlinkPath = path.join(chatsDir, `${targetId}.jsonl`);
        await fs.symlink(realPath, symlinkPath);

        const fifoId = randomUUID();
        const fifoPath = path.join(chatsDir, `${fifoId}.jsonl`);
        execFileSync('mkfifo', [fifoPath]);

        const started = Date.now();
        const raw = await scanSessionArtifactsBatchWithRust([
          {
            key: symlinkPath,
            filePath: symlinkPath,
            expectedSessionId: targetId,
            expectedSize: 100,
          },
          {
            key: fifoPath,
            filePath: fifoPath,
            expectedSessionId: fifoId,
            expectedSize: 0,
          },
        ]);
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(raw?.get(symlinkPath)?.status).toBe('fallback');
        expect(raw?.get(fifoPath)?.status).toBe('fallback');

        process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = '0';
        await expect(
          service.readSessionArtifactSnapshot(targetId),
        ).rejects.toThrow(SessionStorageEntryError);
        await expect(
          service.readSessionArtifactSnapshot(fifoId),
        ).rejects.toThrow(SessionStorageEntryError);

        process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'] = '1';
        await expect(
          service.readSessionArtifactSnapshot(targetId),
        ).rejects.toThrow(SessionStorageEntryError);
        await expect(
          service.readSessionArtifactSnapshot(fifoId),
        ).rejects.toThrow(SessionStorageEntryError);
      },
    );

    it('classifies unicode-escaped subtype values identically on both Rust and JS paths', async () => {
      const id = randomUUID();
      const filePath = path.join(chatsDir, `${id}.jsonl`);
      const u1 = JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: id,
        cwd,
        timestamp: STAMP,
        version: '0.29.5',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hi' }] },
      });
      const art = JSON.stringify(
        makeArtifactEventRecord(id, cwd, {
          uuid: 'art-esc',
          parentUuid: 'u1',
          sequence: 1,
          workspacePath: 'escaped.md',
        }),
      ).replace(
        '"subtype":"session_artifact_event"',
        '"subtype":"\\u0073ession_artifact_event"',
      );
      expect(art).toContain('"subtype":"\\u0073ession_artifact_event"');
      await fs.writeFile(filePath, `${u1}\n${art}\n`);
      const st = await fs.lstat(filePath);
      const raw = await scanSessionArtifactsBatchWithRust([
        {
          key: filePath,
          filePath,
          expectedSessionId: id,
          expectedSize: st.size,
        },
      ]);
      expect(raw?.get(filePath)?.status).toBe('ok');
      const outcome = await assertSingleParity(id);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        const snap = outcome.value as {
          artifacts: Array<{ workspacePath?: string }>;
        };
        expect(snap.artifacts.map((a) => a.workspacePath)).toEqual([
          'escaped.md',
        ]);
      }
    });

    it('matches JS exact line_too_large and retained_too_large budgets across sequential and >= 4 MiB multi-threaded paths', async () => {
      // 1. Small line_too_large (newline-terminated)
      const lineId = randomUUID();
      const lineFile = path.join(chatsDir, `${lineId}.jsonl`);
      await fs.writeFile(
        lineFile,
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: lineId,
          cwd,
          timestamp: STAMP,
          version: '0.29.5',
          type: 'user',
        }) +
          '\n' +
          JSON.stringify({
            uuid: 'u2',
            parentUuid: 'u1',
            sessionId: lineId,
            cwd,
            timestamp: STAMP,
            version: '0.29.5',
            type: 'tool_result',
            message: { role: 'user', parts: [{ text: 'g'.repeat(16 * 1024) }] },
          }) +
          '\n',
      );
      setSessionTranscriptMaxLineBytesForTest(4 * 1024);
      const lineStat = await fs.lstat(lineFile);
      const rawLineRes = await scanSessionArtifactsBatchWithRust(
        [
          {
            key: lineFile,
            filePath: lineFile,
            expectedSessionId: lineId,
            expectedSize: lineStat.size,
          },
        ],
        { maxLineBytes: 4 * 1024 },
      );
      expect(rawLineRes?.get(lineFile)?.status).toBe('line_too_large');
      const lineOutcome = await assertSingleParity(lineId);
      expect(lineOutcome.ok).toBe(false);
      if (!lineOutcome.ok) {
        expect(lineOutcome.dimension).toBe('line');
      }

      // 1b. Cross-64 KiB (within 256 KiB read buffer) newline-terminated line_too_large:
      // Rust must report the exact 64 KiB boundary (131072) matching Node createReadStream,
      // not the full physical line length (~184 KiB).
      const cross64kId = randomUUID();
      const cross64kFile = path.join(chatsDir, `${cross64kId}.jsonl`);
      await fs.writeFile(
        cross64kFile,
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: cross64kId,
          cwd,
          timestamp: STAMP,
          version: '0.29.5',
          type: 'tool_result',
          message: { role: 'user', parts: [{ text: 'g'.repeat(180 * 1024) }] },
        }) + '\n',
      );
      setSessionTranscriptMaxLineBytesForTest(100 * 1024);
      const cross64kStat = await fs.lstat(cross64kFile);
      const rawCross64k = await scanSessionArtifactsBatchWithRust(
        [
          {
            key: cross64kFile,
            filePath: cross64kFile,
            expectedSessionId: cross64kId,
            expectedSize: cross64kStat.size,
          },
        ],
        { maxLineBytes: 100 * 1024 },
      );
      expect(rawCross64k?.get(cross64kFile)).toEqual({
        key: cross64kFile,
        status: 'line_too_large',
        measuredBytes: 128 * 1024,
      });
      const cross64kOutcome = await assertSingleParity(cross64kId);
      expect(cross64kOutcome.ok).toBe(false);
      if (!cross64kOutcome.ok) {
        expect(cross64kOutcome.dimension).toBe('line');
        expect(cross64kOutcome.measuredBytes).toBe(128 * 1024);
      }
      setSessionTranscriptMaxLineBytesForTest(undefined);

      // 2. Dense minimal records exceeding retained estimate budget (including emoji UTF-16 parity)
      const denseId = randomUUID();
      const denseFile = path.join(chatsDir, `${denseId}.jsonl`);
      const lines: string[] = [];
      let prev: string | null = null;
      for (let i = 0; i < 40; i += 1) {
        const uuid = `dense-🚀-${i}`;
        lines.push(
          JSON.stringify({
            uuid,
            parentUuid: prev,
            sessionId: denseId,
            cwd,
            timestamp: STAMP,
            version: '0.29.5',
            type: 'user',
          }),
        );
        prev = uuid;
      }
      await fs.writeFile(denseFile, lines.join('\n') + '\n');
      setArtifactLibraryMaxRetainedEstimateBytesForTest(6 * 1024);
      const denseStat = await fs.lstat(denseFile);
      const rawDenseRes = await scanSessionArtifactsBatchWithRust(
        [
          {
            key: denseFile,
            filePath: denseFile,
            expectedSessionId: denseId,
            expectedSize: denseStat.size,
          },
        ],
        { maxRetainedBytes: 6 * 1024 },
      );
      expect(rawDenseRes?.get(denseFile)?.status).toBe('retained_too_large');
      const denseOutcome = await assertSingleParity(denseId);
      expect(denseOutcome.ok).toBe(false);
      if (!denseOutcome.ok) {
        expect(denseOutcome.dimension).toBe('artifact_library');
      }
      setArtifactLibraryMaxRetainedEstimateBytesForTest(undefined);

      // 3. >= 4 MiB single file: multi-threaded pread partition happy path + metadata parity
      const pad = 'x'.repeat(256 * 1024);
      const buildLargeLines = (sessionId: string) => {
        const built: string[] = [
          JSON.stringify({
            uuid: 'u0',
            parentUuid: null,
            sessionId,
            cwd,
            timestamp: STAMP,
            version: '0.29.5',
            type: 'user',
          }),
        ];
        let prevUuid = 'u0';
        for (let i = 1; i <= 20; i += 1) {
          const uuid = `turn-${i}`;
          built.push(
            JSON.stringify({
              uuid,
              parentUuid: prevUuid,
              sessionId,
              cwd,
              timestamp: STAMP,
              version: '0.29.5',
              type: 'tool_result',
              message: { role: 'user', parts: [{ text: pad }] },
            }),
          );
          prevUuid = uuid;
          if (i === 10 || i === 18) {
            built.push(
              JSON.stringify(
                makeArtifactEventRecord(sessionId, cwd, {
                  uuid: `art-${i}`,
                  parentUuid: uuid,
                  sequence: i,
                  workspacePath: `doc-${i}.md`,
                }),
              ),
            );
          }
        }
        return { lines: built, leafUuid: prevUuid };
      };

      const largeId = randomUUID();
      const largeFile = path.join(chatsDir, `${largeId}.jsonl`);
      const { lines: largeLines } = buildLargeLines(largeId);
      await fs.writeFile(largeFile, largeLines.join('\n') + '\n');
      const largeStat = await fs.lstat(largeFile);
      expect(largeStat.size).toBeGreaterThan(5 * 1024 * 1024);

      const rawLargeRes = await scanSessionArtifactsBatchWithRust(
        [
          {
            key: largeFile,
            filePath: largeFile,
            expectedSessionId: largeId,
            expectedSize: largeStat.size,
            expectedDev: largeStat.dev,
            expectedIno: largeStat.ino,
          },
        ],
        { threads: 4 },
      );
      expect(rawLargeRes?.get(largeFile)?.status).toBe('ok');
      const largeOutcome = await assertSingleParity(largeId);
      expect(largeOutcome.ok).toBe(true);
      if (largeOutcome.ok) {
        const snap = largeOutcome.value as {
          artifacts: Array<{ workspacePath?: string }>;
        };
        expect(snap.artifacts.map((a) => a.workspacePath)).toEqual([
          'doc-10.md',
          'doc-18.md',
        ]);
      }

      // 4. >= 4 MiB multi-partition retained_too_large (exercises shared AtomicUsize truncation + exact sequential merge)
      setArtifactLibraryMaxRetainedEstimateBytesForTest(4 * 1024);
      const rawLargeRetained = await scanSessionArtifactsBatchWithRust(
        [
          {
            key: largeFile,
            filePath: largeFile,
            expectedSessionId: largeId,
            expectedSize: largeStat.size,
          },
        ],
        { threads: 4, maxRetainedBytes: 4 * 1024 },
      );
      expect(rawLargeRetained?.get(largeFile)?.status).toBe(
        'retained_too_large',
      );
      const largeRetainedOutcome = await assertSingleParity(largeId);
      expect(largeRetainedOutcome.ok).toBe(false);
      if (!largeRetainedOutcome.ok) {
        expect(largeRetainedOutcome.dimension).toBe('artifact_library');
      }
      setArtifactLibraryMaxRetainedEstimateBytesForTest(undefined);

      // 5. >= 4 MiB multi-partition unterminated oversized tail line (no trailing newline)
      const unterminatedId = randomUUID();
      const unterminatedFile = path.join(chatsDir, `${unterminatedId}.jsonl`);
      const { lines: unterminatedLines, leafUuid: unterminatedLeaf } =
        buildLargeLines(unterminatedId);
      const oversizedTail = JSON.stringify({
        uuid: 'tail-huge',
        parentUuid: unterminatedLeaf,
        sessionId: unterminatedId,
        cwd,
        timestamp: STAMP,
        version: '0.29.5',
        type: 'tool_result',
        message: { role: 'user', parts: [{ text: 'z'.repeat(600 * 1024) }] },
      });
      await fs.writeFile(
        unterminatedFile,
        unterminatedLines.join('\n') + '\n' + oversizedTail,
      );
      const unterminatedStat = await fs.lstat(unterminatedFile);
      expect(unterminatedStat.size).toBeGreaterThan(5 * 1024 * 1024);
      setSessionTranscriptMaxLineBytesForTest(300 * 1024);
      const rawUnterm = await scanSessionArtifactsBatchWithRust(
        [
          {
            key: unterminatedFile,
            filePath: unterminatedFile,
            expectedSessionId: unterminatedId,
            expectedSize: unterminatedStat.size,
          },
        ],
        { threads: 4, maxLineBytes: 300 * 1024 },
      );
      expect(rawUnterm?.get(unterminatedFile)?.status).toBe('line_too_large');
      const untermOutcome = await assertSingleParity(unterminatedId);
      expect(untermOutcome.ok).toBe(false);
      if (!untermOutcome.ok) {
        expect(untermOutcome.dimension).toBe('line');
      }
      setSessionTranscriptMaxLineBytesForTest(undefined);

      // 6. Metadata parity on removeSessionArtifactForLibrary (parentUuid, cwd, version)
      const cloneId = randomUUID();
      const cloneFile = path.join(chatsDir, `${cloneId}.jsonl`);
      const { lines: cloneLines } = buildLargeLines(cloneId);
      await fs.writeFile(cloneFile, cloneLines.join('\n') + '\n');
      const targetRust = stableSessionArtifactId(
        largeId,
        'workspace:doc-10.md',
      );
      const targetJs = stableSessionArtifactId(cloneId, 'workspace:doc-10.md');

      delete process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'];
      process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = '0';
      expect(
        await service.removeSessionArtifactForLibrary(largeId, targetRust, {
          assertStorageUnchanged: async () => {},
          assertCanMutate: () => {},
        }),
      ).toBe(true);

      process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'] = '1';
      expect(
        await service.removeSessionArtifactForLibrary(cloneId, targetJs, {
          assertStorageUnchanged: async () => {},
          assertCanMutate: () => {},
        }),
      ).toBe(true);

      const lastRecord = async (file: string) => {
        const content = await fs.readFile(file, 'utf8');
        const parts = content.trim().split('\n');
        return JSON.parse(parts[parts.length - 1]!) as {
          parentUuid: string | null;
          cwd: string;
          version: string;
        };
      };
      const rustAppended = await lastRecord(largeFile);
      const jsAppended = await lastRecord(cloneFile);
      expect({
        parentUuid: rustAppended.parentUuid,
        cwd: rustAppended.cwd,
        version: rustAppended.version,
      }).toEqual({
        parentUuid: jsAppended.parentUuid,
        cwd: jsAppended.cwd,
        version: jsAppended.version,
      });
    });

    it('produces identical status at threads=1 and threads=8 when a non-first partition record carries null cwd/version', async () => {
      const id = randomUUID();
      const filePath = path.join(chatsDir, `${id}.jsonl`);
      const pad = 'm'.repeat(256 * 1024);
      const lines: string[] = [
        JSON.stringify({
          uuid: 'u0',
          parentUuid: null,
          sessionId: id,
          cwd,
          timestamp: STAMP,
          version: '0.29.5',
          type: 'user',
        }),
      ];
      let prev = 'u0';
      for (let i = 1; i <= 22; i += 1) {
        const uuid = `rec-${i}`;
        lines.push(
          JSON.stringify({
            uuid,
            parentUuid: prev,
            sessionId: id,
            cwd: null,
            version: null,
            timestamp: STAMP,
            type: 'tool_result',
            message: { role: 'user', parts: [{ text: pad }] },
          }),
        );
        prev = uuid;
      }
      await fs.writeFile(filePath, lines.join('\n') + '\n');
      const st = await fs.lstat(filePath);
      expect(st.size).toBeGreaterThan(5 * 1024 * 1024);

      const t1 = await scanSessionArtifactsBatchWithRust(
        [
          {
            key: filePath,
            filePath,
            expectedSessionId: id,
            expectedSize: st.size,
          },
        ],
        { threads: 1 },
      );
      const t8 = await scanSessionArtifactsBatchWithRust(
        [
          {
            key: filePath,
            filePath,
            expectedSessionId: id,
            expectedSize: st.size,
          },
        ],
        { threads: 8 },
      );
      expect(t1?.get(filePath)?.status).toBe('ok');
      expect(t8?.get(filePath)).toEqual(t1?.get(filePath));
      await assertSingleParity(id);
    });

    it('reports changed when expectedSize differs from the on-disk file', async () => {
      const id = randomUUID();
      const filePath = path.join(chatsDir, `${id}.jsonl`);
      await fs.writeFile(
        filePath,
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: id,
          cwd,
          timestamp: STAMP,
          version: '0.29.5',
          type: 'user',
        }) + '\n',
      );
      const st = await fs.lstat(filePath);
      const res = await scanSessionArtifactsBatchWithRust([
        {
          key: filePath,
          filePath,
          expectedSessionId: id,
          expectedSize: st.size + 10,
        },
      ]);
      expect(res?.get(filePath)?.status).toBe('changed');
    });

    it('scans mixed active, archived, corrupt, and missing sessions in a single Rust spawn via startArtifactScanBatch (including tight shared budget deferral)', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        const id = randomUUID();
        ids.push(id);
        const dir = i % 2 === 0 ? chatsDir : archiveDir;
        const filePath = path.join(dir, `${id}.jsonl`);
        const common = {
          sessionId: id,
          cwd,
          timestamp: STAMP,
          version: '0.29.5',
        };
        if (i === 8) {
          await fs.writeFile(
            filePath,
            JSON.stringify({
              ...common,
              uuid: 'u1',
              parentUuid: null,
              type: 'user',
            }) + '\n{broken\n',
          );
          continue;
        }
        const recs: unknown[] = [
          { ...common, uuid: 'u1', parentUuid: null, type: 'user' },
          { ...common, uuid: 'a1', parentUuid: 'u1', type: 'assistant' },
        ];
        if (i % 3 === 0) {
          recs.push(
            makeArtifactEventRecord(id, cwd, {
              uuid: `art-${i}`,
              parentUuid: 'a1',
              sequence: 1,
              workspacePath: `file-${i}.md`,
            }),
          );
        }
        await fs.writeFile(
          filePath,
          recs.map((r) => JSON.stringify(r)).join('\n') + '\n',
        );
      }
      const missingId = randomUUID();
      ids.push(missingId);

      const readAll = async () => {
        const map = new Map<
          string,
          | { status: 'ok'; snapshot: unknown }
          | { status: 'error'; error: unknown }
        >();
        for (const id of ids) {
          try {
            map.set(id, {
              status: 'ok',
              snapshot: await service.readSessionArtifactSnapshot(id),
            });
          } catch (error) {
            map.set(id, { status: 'error', error });
          }
        }
        return map;
      };

      // Baseline JS
      process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'] = '1';
      const jsMap = await readAll();

      // Rust batch with low threshold + tight shared budget to also exercise
      // multi-worker deferral in cmd_scan_artifacts while fitting all 10 small
      // results (including empty-artifact metadata) under the 2x TS ceiling.
      delete process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'];
      process.env['QWEN_ARTIFACT_SCAN_MIN_FILES'] = '2';
      process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = String(100 * 1024 * 1024);
      setArtifactLibraryMaxRetainedEstimateBytesForTest(16384);

      let spawnCount = 0;
      setSessionArtifactScanSpawnForTesting(((
        ...args: Parameters<typeof spawn>
      ) => {
        spawnCount += 1;
        return spawn(...args);
      }) as typeof spawn);

      const candidates = await collectArtifactScanBatchCandidates(ids, (sid) =>
        service.resolveArtifactScanCandidate(sid),
      );
      const batch = startArtifactScanBatch(candidates);
      expect(batch).toBeDefined();

      let lookupHits = 0;
      const wrappedLookup = {
        get: async (
          expected: Parameters<NonNullable<typeof batch>['lookup']['get']>[0],
          limits: Parameters<NonNullable<typeof batch>['lookup']['get']>[1],
        ) => {
          const hit = await batch!.lookup.get(expected, limits);
          if (hit !== undefined) lookupHits += 1;
          return hit;
        },
      };

      let rustMap: Awaited<ReturnType<typeof readAll>>;
      try {
        rustMap = await runWithArtifactScanBatch(wrappedLookup, readAll);
      } finally {
        batch!.dispose();
      }

      expect(spawnCount).toBe(1);
      expect(lookupHits).toBe(10);

      for (const id of ids) {
        const j = jsMap.get(id)!;
        const r = rustMap.get(id)!;
        expect(r.status).toBe(j.status);
        if (r.status === 'ok' && j.status === 'ok') {
          expect(r.snapshot).toEqual(j.snapshot);
        } else if (r.status === 'error' && j.status === 'error') {
          expect(r.error).toBeInstanceOf(SessionArtifactLibraryError);
          expect((r.error as Error).name).toBe((j.error as Error).name);
        }
      }
      expect(rustMap.get(missingId)).toEqual({
        status: 'ok',
        snapshot: undefined,
      });
      expect(rustMap.get(ids[8]!)?.status).toBe('error');
    });

    it('canonicalizes a duplicate conversation UUID to its first occurrence on both tracks', async () => {
      const id = randomUUID();
      const common = {
        sessionId: id,
        cwd,
        timestamp: STAMP,
        version: '0.29.5',
      };
      // `v` appears twice. JS keeps the first entry in its byUuid map while the leaf
      // advances to the last conversation record, so the active chain is w -> v(first)
      // and `u1` stays inactive. The artifact hanging off `u1` must therefore be dropped
      // and only the artifact on the active leaf survives. Without the adjacency guard
      // Rust would walk onto the later duplicate `v`, activate `u1`, and keep both.
      const records = [
        { ...common, uuid: 'v', parentUuid: null, type: 'user' },
        { ...common, uuid: 'u1', parentUuid: 'v', type: 'assistant' },
        makeArtifactEventRecord(id, cwd, {
          uuid: 'art-abandoned',
          parentUuid: 'u1',
          sequence: 1,
          workspacePath: 'abandoned.md',
        }),
        { ...common, uuid: 'v', parentUuid: 'u1', type: 'assistant' },
        { ...common, uuid: 'w', parentUuid: 'v', type: 'assistant' },
        makeArtifactEventRecord(id, cwd, {
          uuid: 'art-active',
          parentUuid: 'w',
          sequence: 2,
          workspacePath: 'active.md',
        }),
      ];
      const filePath = path.join(chatsDir, `${id}.jsonl`);
      await fs.writeFile(
        filePath,
        records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      );

      // assertSingleParity alone cannot enforce the cross-track claim here: a
      // Rust `fallback` has no branch in the dual-track switch and is answered
      // by JS, so the comparison would degenerate to JS-vs-JS. Pin the native
      // status for this exact fixture as well.
      const st = await fs.lstat(filePath);
      const raw = await scanSessionArtifactsBatchWithRust(
        [
          {
            key: filePath,
            filePath,
            expectedSessionId: id,
            expectedSize: st.size,
            expectedDev: st.dev,
            expectedIno: st.ino,
          },
        ],
        { threads: 1 },
      );
      expect(raw?.get(filePath)?.status).toBe('ok');

      const outcome = await assertSingleParity(id);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        const snap = outcome.value as {
          artifacts: Array<{ workspacePath?: string }>;
        };
        expect(snap.artifacts.map((a) => a.workspacePath)).toEqual([
          'active.md',
        ]);
      }
    });

    it('canonicalizes a duplicate UUID that is itself the leaf, on both tracks', async () => {
      const id = randomUUID();
      const common = {
        sessionId: id,
        cwd,
        timestamp: STAMP,
        version: '0.29.5',
      };
      // The previous fixture's leaf `w` is unique, so canonicalising the leaf and
      // taking leaf_idx are the same value there and it cannot tell them apart.
      // Here the leaf itself repeats `v`: canonicalising walks only the first `v`,
      // leaving `x` inactive and its artifact unselected, while taking leaf_idx
      // walks v(dup) -> x -> v(first) and wrongly selects it.
      const records = [
        { ...common, uuid: 'v', parentUuid: null, type: 'user' },
        { ...common, uuid: 'x', parentUuid: 'v', type: 'assistant' },
        makeArtifactEventRecord(id, cwd, {
          uuid: 'art-off-x',
          parentUuid: 'x',
          sequence: 1,
          workspacePath: 'off-inactive.md',
        }),
        { ...common, uuid: 'v', parentUuid: 'x', type: 'assistant' },
      ];
      const filePath = path.join(chatsDir, `${id}.jsonl`);
      await fs.writeFile(
        filePath,
        records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      );

      const st = await fs.lstat(filePath);
      const raw = await scanSessionArtifactsBatchWithRust(
        [
          {
            key: filePath,
            filePath,
            expectedSessionId: id,
            expectedSize: st.size,
            expectedDev: st.dev,
            expectedIno: st.ino,
          },
        ],
        { threads: 1 },
      );
      expect(raw?.get(filePath)?.status).toBe('ok');

      const outcome = await assertSingleParity(id);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        const snap = outcome.value as {
          artifacts: Array<{ workspacePath?: string }>;
        };
        expect(snap.artifacts.map((a) => a.workspacePath)).toEqual([]);
      }
    });

    it('reuses one batch worker scratch across files without gluing an unterminated tail into the next file', async () => {
      const record = (id: string, uuid: string, parentUuid: string | null) =>
        JSON.stringify({
          uuid,
          parentUuid,
          sessionId: id,
          cwd,
          timestamp: STAMP,
          version: '0.29.5',
          type: 'user',
        });

      // Both files end with a complete-but-unterminated record, so whichever one the
      // single worker scans second is the one that must not inherit the first one's
      // `pending` tail. The invariant therefore does not depend on the batch's scheduling
      // order: flipping the largest-first sort still exercises `reset_for_next_file`.
      const tailId = randomUUID();
      const tailFile = path.join(chatsDir, `${tailId}.jsonl`);
      const tailPadding = JSON.stringify({
        uuid: 'pad',
        parentUuid: null,
        sessionId: tailId,
        cwd,
        timestamp: STAMP,
        version: '0.29.5',
        type: 'tool_result',
        message: { role: 'user', parts: [{ text: 'p'.repeat(4096) }] },
      });
      await fs.writeFile(
        tailFile,
        `${tailPadding}\n${record(tailId, 'u1', 'pad')}`,
      );

      const cleanId = randomUUID();
      const cleanFile = path.join(chatsDir, `${cleanId}.jsonl`);
      await fs.writeFile(
        cleanFile,
        `${record(cleanId, 'u1', null)}\n${record(cleanId, 'u2', 'u1')}`,
      );

      const targets = [];
      for (const [id, filePath] of [
        [tailId, tailFile],
        [cleanId, cleanFile],
      ] as const) {
        const st = await fs.lstat(filePath);
        targets.push({
          key: filePath,
          filePath,
          expectedSessionId: id,
          expectedSize: st.size,
          expectedDev: st.dev,
          expectedIno: st.ino,
        });
      }
      const raw = await scanSessionArtifactsBatchWithRust(targets, {
        threads: 1,
      });
      expect(raw?.get(tailFile)?.status).toBe('ok');
      expect(raw?.get(cleanFile)?.status).toBe('ok');
      expect(raw?.get(tailFile)).toMatchObject({
        artifactParentUuid: 'u1',
        artifactRecords: [],
      });
      expect(raw?.get(cleanFile)).toMatchObject({
        artifactParentUuid: 'u2',
        artifactRecords: [],
      });

      for (const id of [tailId, cleanId]) {
        const outcome = await assertSingleParity(id);
        expect(outcome.ok).toBe(true);
      }
    });

    it('rejects oversized single-session files via SessionTranscriptTooLargeError without invoking Rust', async () => {
      const id = randomUUID();
      const filePath = path.join(chatsDir, `${id}.jsonl`);
      await fs.writeFile(
        filePath,
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: id,
          cwd,
          timestamp: STAMP,
          version: '0.29.5',
          type: 'user',
        }) + '\n',
      );
      await fs.truncate(filePath, 1024 * 1024 * 1024 + 1);
      let spawns = 0;
      setSessionArtifactScanSpawnForTesting(((
        ...args: Parameters<typeof spawn>
      ) => {
        spawns += 1;
        return spawn(...args);
      }) as typeof spawn);
      process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = '0';
      await expect(service.readSessionArtifactSnapshot(id)).rejects.toThrow(
        SessionTranscriptTooLargeError,
      );
      expect(spawns).toBe(0);
    });
  },
);
