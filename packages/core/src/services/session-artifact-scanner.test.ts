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
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  stableSessionArtifactId,
} from './session-artifact-persistence.js';
import {
  RUST_ARTIFACT_SCAN_DEFAULT_MIN_BYTES,
  RUST_ARTIFACT_SCAN_DEFAULT_MIN_FILES,
  getRustArtifactScanMinBytes,
  getRustArtifactScanMinFiles,
  hasArtifactScanHelper,
  isRustArtifactScanDisabled,
  resetSessionArtifactScannerForTesting,
  scanSessionArtifactsBatchWithRust,
  setArtifactLibraryMaxRetainedEstimateBytesForTest,
  setSessionArtifactScanSpawnForTesting,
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

const STAMP = '2026-10-20T00:00:00.000Z';

function makeArtifactEventRecord(
  sessionId: string,
  cwd: string,
  opts: {
    uuid: string;
    parentUuid: string | null;
    sequence: number;
    workspacePath: string;
    title?: string;
    action?: 'created' | 'removed';
  },
) {
  const artifactId = stableSessionArtifactId(
    sessionId,
    `workspace:${opts.workspacePath}`,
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
              artifactId,
              reason: 'explicit',
            }
          : {
              action: 'created',
              artifactId,
              artifact: {
                id: artifactId,
                title: opts.title ?? 'Report',
                kind: 'file',
                storage: 'workspace',
                workspacePath: opts.workspacePath,
                source: 'tool',
                status: 'available',
                retention: 'restorable',
                clientRetained: false,
                createdAt: STAMP,
                updatedAt: STAMP,
              },
            },
      ],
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

describe('session-artifact-scanner process lifecycle & fail-closed behavior', () => {
  let tempDir: string;
  let sampleFile: string;
  let sampleId: string;

  beforeEach(async () => {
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
    resetSessionArtifactScannerForTesting();
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('retires binary permanently on exit code 2 (legacy helper without scan-artifacts)', async () => {
    const fakeBin = path.join(tempDir, 'fake-helper');
    await fs.writeFile(fakeBin, '');
    let spawns = 0;
    setSessionArtifactScanSpawnForTesting((() => {
      spawns += 1;
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.exitCode = 2;
        child.stdout.end();
        child.emit('close', 2, null);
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
    const first = await scanSessionArtifactsBatchWithRust([target], {
      binaryPath: fakeBin,
    });
    expect(first).toBeUndefined();
    expect(spawns).toBe(1);
    expect(hasArtifactScanHelper(fakeBin)).toBe(false);

    const second = await scanSessionArtifactsBatchWithRust([target], {
      binaryPath: fakeBin,
    });
    expect(second).toBeUndefined();
    expect(spawns).toBe(1);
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
    ['missing header', '{"type":"done"}\n'],
    ['malformed json', '{"version":1,"type":"header"}\n{broken\n'],
    ['missing done', '{"version":1,"type":"header"}\n'],
    [
      'unexpected key',
      '{"version":1,"type":"header"}\n{"type":"result","key":"other","status":"empty"}\n{"type":"done"}\n',
    ],
  ])('fails closed when helper emits %s', async (_label, stdoutText) => {
    const fakeBin = path.join(tempDir, 'fake-helper-proto');
    await fs.writeFile(fakeBin, '');
    setSessionArtifactScanSpawnForTesting((() => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.end(stdoutText);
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

    async function assertSingleParity(sessionId: string) {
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

      expect(rustOutcome).toEqual(jsOutcome);
      return rustOutcome;
    }

    it('resolves active-chain artifacts and excludes rewound branches identically to JS', async () => {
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
        // Chained side artifact (parent is previous side artifact)
        makeArtifactEventRecord(id, cwd, {
          uuid: 'art-chained',
          parentUuid: 'art-active',
          sequence: 4,
          workspacePath: 'chained.md',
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

      // Verify Rust itself handles this file on the fast track (status === 'ok').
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
        expect(entry.artifactRecords.map((r) => r.uuid)).toEqual([
          'art-pre',
          'art-active',
          'art-chained',
        ]);
      }

      const outcome = await assertSingleParity(id);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        const snap = outcome.value as {
          artifacts: Array<{ workspacePath?: string }>;
        };
        expect(snap.artifacts.map((a) => a.workspacePath)).toEqual([
          'pre.md',
          'active.md',
          'chained.md',
        ]);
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

      const cases: Array<{ name: string; build: (id: string) => Buffer }> = [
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
        },
        {
          name: 'unterminated trailing partial line',
          build: (id) =>
            Buffer.from(`${baseRecord(id, 'u1')}\n{"uuid":"b","type":"sys`),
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
        await assertSingleParity(id);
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

    it('matches JS exact line_too_large and retained_too_large budgets (including >= 4 MiB multi-threaded partition path)', async () => {
      // 1. Line too large (terminated + unterminated)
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

      // 3. >= 4 MiB single file exercising Unix multi-threaded pread partition path
      const largeId = randomUUID();
      const largeFile = path.join(chatsDir, `${largeId}.jsonl`);
      const pad = 'x'.repeat(256 * 1024);
      const largeLines: string[] = [
        JSON.stringify({
          uuid: 'u0',
          parentUuid: null,
          sessionId: largeId,
          cwd,
          timestamp: STAMP,
          version: '0.29.5',
          type: 'user',
        }),
      ];
      let parent = 'u0';
      for (let i = 1; i <= 20; i += 1) {
        const uuid = `turn-${i}`;
        largeLines.push(
          JSON.stringify({
            uuid,
            parentUuid: parent,
            sessionId: largeId,
            cwd,
            timestamp: STAMP,
            version: '0.29.5',
            type: 'tool_result',
            message: { role: 'user', parts: [{ text: pad }] },
          }),
        );
        parent = uuid;
        if (i === 10 || i === 18) {
          largeLines.push(
            JSON.stringify(
              makeArtifactEventRecord(largeId, cwd, {
                uuid: `art-${i}`,
                parentUuid: uuid,
                sequence: i,
                workspacePath: `doc-${i}.md`,
              }),
            ),
          );
        }
      }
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

      // 4. Verify removeSessionArtifactForLibrary works when state came from Rust fast track
      process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = '0';
      const targetArtifactId = stableSessionArtifactId(
        largeId,
        'workspace:doc-10.md',
      );
      const removed = await service.removeSessionArtifactForLibrary(
        largeId,
        targetArtifactId,
        {
          assertStorageUnchanged: async () => {},
          assertCanMutate: () => {},
        },
      );
      expect(removed).toBe(true);
      const afterRemove = await service.readSessionArtifactSnapshot(largeId);
      expect(afterRemove?.artifacts.map((a) => a.workspacePath)).toEqual([
        'doc-18.md',
      ]);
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

    it('scans mixed active, archived, corrupt, and missing sessions in a single Rust spawn via readSessionArtifactSnapshots', async () => {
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

      // Baseline JS batch
      process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'] = '1';
      const jsMap = await service.readSessionArtifactSnapshots(ids);

      // Rust batch: force low threshold and count spawns!
      delete process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'];
      process.env['QWEN_ARTIFACT_SCAN_MIN_FILES'] = '2';
      process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = String(100 * 1024 * 1024);

      let spawnCount = 0;
      setSessionArtifactScanSpawnForTesting(((
        ...args: Parameters<typeof spawn>
      ) => {
        spawnCount += 1;
        return spawn(...args);
      }) as typeof spawn);

      const rustMap = await service.readSessionArtifactSnapshots(ids);
      expect(spawnCount).toBe(1);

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
