/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RustTranscriptLineTooLargeError } from './session-scanner.js';
import {
  forEachPrunedTranscriptLine,
  inspectSessionScannerHealth,
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  setSessionScannerSpawnForTesting,
  type RustPrunedTranscriptMeta,
  type SessionScannerSpawn,
} from './session-scanner.js';
import {
  buildPrefixChunkStateFromRustHash,
  PrefixChunkAccumulator,
  serializeSha256Midstate,
  tryRunRustTranscriptIndexPass,
} from './session-transcript-prefix-hash.js';

const scannerDebug = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      if (tag !== 'SESSION_SCANNER') return logger;
      return {
        ...logger,
        debug: (...args: unknown[]) => {
          scannerDebug.lines.push(args.map(String).join(' '));
          logger.debug(...args);
        },
      };
    },
  };
});

interface CompactEntry {
  offset: number;
  length: number;
  value: Record<string, unknown> | null;
}

interface MockSpawnWitness {
  calls: Array<{ binary: string; args: readonly string[] }>;
  kills: string[];
}

const mockBinaryDirs: string[] = [];

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);
const buildScript = path.join(repoRoot, 'scripts/build_session_scan.mjs');

afterEach(() => {
  vi.unstubAllEnvs();
  setSessionScannerSpawnForTesting(undefined);
  resetSessionScannerCacheForTesting();
  for (const dir of mockBinaryDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function useMockScannerBinary(): MockSpawnWitness {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scanner-mock-'));
  mockBinaryDirs.push(dir);
  const binaryPath = path.join(dir, 'qwen-session-scan');
  fs.writeFileSync(binaryPath, '#!/bin/sh\nexit 0\n', 'utf8');
  fs.chmodSync(binaryPath, 0o755);
  vi.stubEnv('QWEN_SESSION_SCAN_BIN', binaryPath);
  resetSessionScannerCacheForTesting();
  return { calls: [], kills: [] };
}

function parseCompactBatch(text: string): CompactEntry[] {
  const batch: unknown = JSON.parse(text);
  expect(Array.isArray(batch)).toBe(true);
  return (batch as unknown[]).map((entry) => {
    expect(Array.isArray(entry)).toBe(true);
    const [offset, length, value] = entry as unknown[];
    expect(Number.isSafeInteger(offset)).toBe(true);
    expect(Number.isSafeInteger(length)).toBe(true);
    expect(
      value === null || (typeof value === 'object' && !Array.isArray(value)),
    ).toBe(true);
    return { offset: offset as number, length: length as number, value } as {
      offset: number;
      length: number;
      value: Record<string, unknown> | null;
    };
  });
}

function normalize(value: Record<string, unknown> | null): unknown {
  if (!value) return null;
  const message = value['message'] as
    | { parts?: Array<Record<string, unknown>> }
    | undefined;
  return {
    uuid: value['uuid'],
    parentUuid: value['parentUuid'],
    sessionId: value['sessionId'],
    type: value['type'],
    subtype: value['subtype'],
    timestamp: value['timestamp'],
    parts:
      value['type'] === 'tool_result'
        ? []
        : (message?.parts ?? []).map((part) => ({
            text: part['text'],
            thought: part['thought'],
            inlineData: part['inlineData'],
          })),
  };
}

function fakeChild(
  output: string,
  witness?: MockSpawnWitness,
): SessionScannerSpawn {
  return ((binary: string, args: readonly string[]) => {
    witness?.calls.push({ binary, args });
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      kill: (signal?: string) => boolean;
      unref: () => void;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = (signal = 'SIGTERM') => {
      witness?.kills.push(signal);
      return true;
    };
    child.unref = () => undefined;
    queueMicrotask(() => {
      child.stdout.end(output);
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  }) as unknown as SessionScannerSpawn;
}

describe('compact-turn native protocol', () => {
  it.each([true, false])(
    'checks UTF-8 bytes before parsing long fallback frames (allowed=%s)',
    async (allowed) => {
      useMockScannerBinary();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      const header = JSON.stringify({
        version: 1,
        bytesRead: 10,
        endsWithNewline: true,
        projection: 'compact-turn-v2',
      });
      const marker = JSON.stringify({
        version: 1,
        status: 'fallback',
        reason: '长'.repeat(150),
      });
      setSessionScannerSpawnForTesting(
        fakeChild(`${header}\n#proj\t${marker}\n`),
      );
      const parse = vi.spyOn(JSON, 'parse');
      try {
        const result = forEachPrunedTranscriptLine(
          'session.jsonl',
          {
            startOffset: 0,
            endOffset: 10,
            maxLineBytes: 1024,
            compactTurnProjection: true,
            collapseTurnProjection: true,
            expectedSessionId: 'sid',
            emitHash: true,
            chunkOnly: true,
            checkProjectionBytes(bytes) {
              expect(bytes).toBe(Buffer.byteLength(marker));
              if (!allowed) throw new Error('frame budget');
            },
          },
          () => undefined,
        );
        if (allowed) {
          await expect(result).resolves.toMatchObject({
            collapsedFallback: true,
          });
        } else {
          await expect(result).rejects.toThrow('frame budget');
        }
        expect(
          parse.mock.calls.filter(([text]) => text === marker),
        ).toHaveLength(allowed ? 1 : 0);
      } finally {
        parse.mockRestore();
      }
    },
  );

  it.each([
    ['{not json', 'malformed #proj frame'],
    [
      '{"version":2,"status":"ok","secret":"leak-me"}',
      '#proj envelope version=2',
    ],
  ])(
    'reports a rejected #proj frame with the file path and without its payload (%s)',
    async (payload, expected) => {
      useMockScannerBinary();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      const header = JSON.stringify({
        version: 1,
        bytesRead: 10,
        endsWithNewline: true,
        projection: 'compact-turn-v2',
      });
      setSessionScannerSpawnForTesting(
        fakeChild(`${header}\n#proj\t${payload}\n`),
      );
      scannerDebug.lines.length = 0;
      const seen: unknown[] = [];
      await expect(
        forEachPrunedTranscriptLine(
          'session.jsonl',
          {
            startOffset: 0,
            endOffset: 10,
            maxLineBytes: 1024,
            compactTurnProjection: true,
            collapseTurnProjection: true,
            expectedSessionId: 'sid',
            emitHash: true,
            chunkOnly: true,
            onCollapsedProjection: (f) => {
              seen.push(f);
            },
          },
          () => undefined,
        ),
      ).resolves.toBeUndefined();
      expect(seen).toEqual([]);
      const line = scannerDebug.lines.find((l) => l.includes(expected));
      expect(line).toBeDefined();
      expect(line).toContain('file=session.jsonl');
      expect(line).not.toContain('leak-me');
    },
  );

  it.each(['ok', 'fallback', 'unknown'])(
    'admits only ok/fallback envelopes to the projection callback (%s)',
    async (status) => {
      useMockScannerBinary();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      const header = JSON.stringify({
        version: 1,
        bytesRead: 10,
        endsWithNewline: true,
        projection: 'compact-turn-v2',
      });
      const frame = JSON.stringify({ version: 1, status });
      // A trailing #hash keeps the missing-trailer rule from masking the
      // envelope verdict, so only the status clause can reject 'unknown'.
      const hash = JSON.stringify({
        version: 1,
        linearOmitted: true,
        chunkSize: 1048576,
        deltaFullChunkHashes: '',
        tailMidstate: '',
        snapshotStable: true,
      });
      setSessionScannerSpawnForTesting(
        fakeChild(`${header}\n#proj\t${frame}\n#hash\t${hash}\n`),
      );
      const seen: string[] = [];
      const meta = await forEachPrunedTranscriptLine(
        'session.jsonl',
        {
          startOffset: 0,
          endOffset: 10,
          maxLineBytes: 1024,
          compactTurnProjection: true,
          collapseTurnProjection: true,
          expectedSessionId: 'sid',
          emitHash: true,
          chunkOnly: true,
          onCollapsedProjection: (f) => {
            seen.push(String(f['status']));
          },
        },
        () => undefined,
      );
      if (status === 'unknown') {
        expect(seen).toEqual([]);
        expect(meta).toBeUndefined();
      } else {
        expect(seen).toEqual([status]);
      }
    },
  );

  // On targets that ship a prebuilt helper a missing binary is a degraded
  // install and must fail loudly; ripgrep-only targets (darwin-x64, win32-x64)
  // skip visibly instead of reporting a vacuous pass.
  it.skipIf(
    !inspectSessionScannerHealth().sessionScanShipped ||
      !fs.existsSync(buildScript),
  )(
    'verifies the active vendored helper embeds the current crate source digest',
    () => {
      const binary = resolveSessionScanner();
      expect(
        binary,
        'this target ships a prebuilt session-scan helper but none resolved',
      ).toBeDefined();
      const expectedSha = execFileSync(
        process.execPath,
        [buildScript, '--print-source-sha256'],
        { encoding: 'utf8' },
      ).trim();
      const actualSha = execFileSync(binary!, ['--source-sha256'], {
        encoding: 'utf8',
      }).trim();
      expect(
        actualSha,
        `vendored helper ${binary} is stale against session-scan sources; rebuild it before relying on compact-turn tests`,
      ).toBe(expectedSha);
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'preserves records, boundaries and chunk hashes across one and four threads',
    async () => {
      const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-compact-turn-'));
      try {
        const filePath = path.join(dir, 'session.jsonl');
        const lines = Array.from({ length: 65 }, (_, i) =>
          JSON.stringify({
            uuid: `record-${i}`,
            parentUuid: i === 0 ? null : `record-${i - 1}`,
            sessionId: '11111111-2222-4333-8444-555555555555',
            timestamp: '2026-12-06T00:00:00.000Z',
            type: i % 3 === 0 ? 'tool_result' : i % 2 ? 'assistant' : 'user',
            toolCallResult: {
              big: 'x'.repeat(i === 12 ? 80 * 1024 : 24 * 1024),
            },
            message: {
              role: i % 2 ? 'model' : 'user',
              parts: [{ text: `line-${i}` }],
            },
          }),
        );
        const payload = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
        fs.writeFileSync(filePath, payload);
        expect(payload.length).toBeGreaterThan(1024 * 1024);

        const legacyValues: unknown[] = [];
        let legacyMeta: RustPrunedTranscriptMeta | undefined;
        for (const threads of [1, 4]) {
          const values: unknown[] = [];
          const meta = await forEachPrunedTranscriptLine(
            filePath,
            {
              startOffset: 0,
              endOffset: payload.length,
              maxLineBytes: 32 * 1024 * 1024,
              threads,
              emitHash: true,
              chunkSize: 128 * 1024,
            },
            (text, offset, length) => {
              const value = JSON.parse(text) as Record<string, unknown>;
              values.push({ offset, length, normalized: normalize(value) });
            },
          );
          expect(meta).toBeDefined();
          if (threads === 1) {
            legacyValues.push(...values);
            legacyMeta = meta;
          } else {
            expect(values).toEqual(legacyValues);
            expect(meta).toEqual(legacyMeta);
          }
        }

        let compactMeta: RustPrunedTranscriptMeta | undefined;
        let compactValues: unknown[] = [];
        let batchCount = 0;
        for (const threads of [1, 4]) {
          const values: unknown[] = [];
          const meta = await forEachPrunedTranscriptLine(
            filePath,
            {
              startOffset: 0,
              endOffset: payload.length,
              maxLineBytes: 32 * 1024 * 1024,
              threads,
              emitHash: true,
              chunkOnly: true,
              compactTurnProjection: true,
              chunkSize: 128 * 1024,
            },
            (text) => {
              batchCount += 1;
              const entries = parseCompactBatch(text);
              values.push(
                ...entries.map((entry) => ({
                  offset: entry.offset,
                  length: entry.length,
                  normalized: normalize(entry.value),
                })),
              );
            },
          );
          expect(meta?.hash?.linearOmitted).toBe(true);
          expect(meta?.hash?.sha256).toBeUndefined();
          expect(meta?.hash?.linearMidstate).toBeUndefined();
          expect(meta?.hash?.chunkRoot).toBe(legacyMeta?.hash?.chunkRoot);
          expect(meta?.hash?.deltaFullChunkHashes).toBe(
            legacyMeta?.hash?.deltaFullChunkHashes,
          );
          expect(meta?.hash?.tailMidstate).toBe(legacyMeta?.hash?.tailMidstate);
          expect(meta?.bytesRead).toBe(payload.length);
          expect(meta?.endsWithNewline).toBe(true);
          if (threads === 1) {
            compactValues = values;
            compactMeta = meta;
          } else {
            expect(values).toEqual(compactValues);
            expect(meta).toEqual(compactMeta);
          }
        }
        expect(compactValues).toEqual(legacyValues);
        expect(batchCount).toBeGreaterThan(0);
        expect(batchCount).toBeLessThan(65);

        for (const threads of [1, 4]) {
          await expect(
            forEachPrunedTranscriptLine(
              filePath,
              {
                startOffset: 0,
                endOffset: payload.length,
                maxLineBytes: 70 * 1024,
                threads,
                emitHash: true,
                chunkOnly: true,
                compactTurnProjection: true,
              },
              () => {},
            ),
          ).rejects.toMatchObject({
            name: 'RustTranscriptLineTooLargeError',
            measuredBytes: expect.any(Number),
          } satisfies Partial<RustTranscriptLineTooLargeError>);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { compact: false, projection: 'compact-turn-v1' },
    { compact: true, projection: undefined },
  ])(
    'rejects a projection header mismatch',
    async ({ compact, projection }) => {
      const output = `${JSON.stringify({ version: 1, bytesRead: 0, endsWithNewline: false, ...(projection ? { projection } : {}) })}\n`;
      const witness = useMockScannerBinary();
      setSessionScannerSpawnForTesting(fakeChild(output, witness));
      await expect(
        forEachPrunedTranscriptLine(
          '/tmp/unused-s7.jsonl',
          {
            startOffset: 0,
            endOffset: 1,
            maxLineBytes: 1024,
            compactTurnProjection: compact,
          },
          () => {},
        ),
      ).resolves.toBeUndefined();
      expect(witness.calls).toHaveLength(1);
      expect(witness.calls[0]!.args.includes('--compact-turn-projection')).toBe(
        compact,
      );
      expect(witness.kills).toContain('SIGTERM');
    },
  );

  it('rejects contradictory linear omission metadata', async () => {
    const header = `${JSON.stringify({ version: 1, bytesRead: 0, endsWithNewline: false })}\n`;
    const trailer = `#hash\t${JSON.stringify({ version: 1, linearOmitted: true, sha256: 'a'.repeat(64), linearMidstate: `${'0'.repeat(64)}:0:`, chunkSize: 1024, deltaFullChunkHashes: '', tailMidstate: `${'0'.repeat(64)}:0:`, snapshotStable: true })}\n`;
    const witness = useMockScannerBinary();
    setSessionScannerSpawnForTesting(fakeChild(header + trailer, witness));
    await expect(
      forEachPrunedTranscriptLine(
        '/tmp/unused-s7.jsonl',
        {
          startOffset: 0,
          endOffset: 1,
          maxLineBytes: 1024,
          emitHash: true,
          chunkOnly: true,
        },
        () => {},
      ),
    ).resolves.toBeUndefined();
    expect(witness.calls).toHaveLength(1);
    expect(witness.kills).toContain('SIGTERM');
  });

  it.each([
    {
      name: 'chunkOnly=true receiving linear fields',
      chunkOnly: true,
      trailer: {
        version: 1,
        sha256: 'a'.repeat(64),
        linearMidstate: `${'0'.repeat(64)}:0:`,
        chunkSize: 1024,
        deltaFullChunkHashes: '',
        tailMidstate: `${'0'.repeat(64)}:0:`,
        snapshotStable: true,
      },
    },
    {
      name: 'chunkOnly=false receiving linearOmitted=true',
      chunkOnly: false,
      trailer: {
        version: 1,
        linearOmitted: true,
        chunkSize: 1024,
        deltaFullChunkHashes: '',
        tailMidstate: `${'0'.repeat(64)}:0:`,
        snapshotStable: true,
      },
    },
    {
      // Valid sha256 + linearMidstate alongside linearOmitted: only the
      // explicit linearOmitted !== undefined guard on the non-chunkOnly arm
      // can reject this trailer.
      name: 'chunkOnly=false receiving linearOmitted alongside valid linear fields',
      chunkOnly: false,
      trailer: {
        version: 1,
        linearOmitted: true,
        sha256: 'a'.repeat(64),
        linearMidstate: `${'0'.repeat(64)}:0:`,
        chunkSize: 1024,
        deltaFullChunkHashes: '',
        tailMidstate: `${'0'.repeat(64)}:0:`,
        snapshotStable: true,
      },
    },
  ])(
    'rejects hash trailer mismatched with chunkOnly ($name)',
    async ({ chunkOnly, trailer }) => {
      const header = `${JSON.stringify({ version: 1, bytesRead: 0, endsWithNewline: false })}\n`;
      const witness = useMockScannerBinary();
      setSessionScannerSpawnForTesting(
        fakeChild(`${header}#hash\t${JSON.stringify(trailer)}\n`, witness),
      );
      await expect(
        forEachPrunedTranscriptLine(
          '/tmp/unused-s7.jsonl',
          {
            startOffset: 0,
            endOffset: 1,
            maxLineBytes: 1024,
            emitHash: true,
            chunkOnly,
          },
          () => {},
        ),
      ).resolves.toBeUndefined();
      expect(witness.calls).toHaveLength(1);
      expect(witness.kills).toContain('SIGTERM');
    },
  );

  it('refuses chunkOnly combined with initialLinearMidstate without spawning', async () => {
    const witness = useMockScannerBinary();
    setSessionScannerSpawnForTesting((() => {
      witness.calls.push({ binary: 'unexpected', args: [] });
      throw new Error('must not spawn');
    }) as unknown as SessionScannerSpawn);
    await expect(
      forEachPrunedTranscriptLine(
        '/tmp/unused-s7.jsonl',
        {
          startOffset: 0,
          endOffset: 1,
          maxLineBytes: 1024,
          emitHash: true,
          chunkOnly: true,
          initialLinearMidstate: `${'0'.repeat(64)}:0:`,
        },
        () => {},
      ),
    ).resolves.toBeUndefined();
    expect(witness.calls).toHaveLength(0);
    expect(witness.kills).toHaveLength(0);
  });

  it('returns undefined without spawning when the Rust transcript index is disabled', async () => {
    const witness = useMockScannerBinary();
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '1');
    setSessionScannerSpawnForTesting(fakeChild('', witness));
    await expect(
      forEachPrunedTranscriptLine(
        '/tmp/unused-s7.jsonl',
        {
          startOffset: 0,
          endOffset: 1,
          maxLineBytes: 1024,
        },
        () => {},
      ),
    ).resolves.toBeUndefined();
    expect(witness.calls).toHaveLength(0);
    expect(witness.kills).toHaveLength(0);
  });

  it.each([
    {
      name: 'non-zero batch frame prefix',
      frame: `1\t2\t${JSON.stringify([[10, 5, { uuid: 'a' }]])}\n`,
    },
    {
      name: 'empty batch array',
      frame: `0\t0\t[]\n`,
    },
    {
      name: 'entryOffset before scanStartOffset',
      frame: `0\t0\t${JSON.stringify([[4, 5, { uuid: 'a' }]])}\n`,
    },
    {
      name: 'entry exceeding snapshotSize',
      frame: `0\t0\t${JSON.stringify([[10, 20, { uuid: 'a' }]])}\n`,
    },
    {
      name: 'negative entryLength',
      frame: `0\t0\t${JSON.stringify([[10, -1, { uuid: 'a' }]])}\n`,
    },
    {
      // Four elements with valid first three: only the arity clause can
      // reject this; a two-element tuple would also fail the value-type
      // clause and leave the arity guard unwitnessed.
      name: 'tuple is not a 3-element array',
      frame: `0\t0\t${JSON.stringify([[10, 5, { uuid: 'a' }, 'extra']])}\n`,
    },
    {
      name: 'value is neither object nor null',
      frame: `0\t0\t${JSON.stringify([[10, 5, 'not-an-object']])}\n`,
    },
  ])(
    'rejects malformed compact-turn batch frame ($name)',
    async ({ frame }) => {
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      const header = `${JSON.stringify({ version: 1, bytesRead: 10, endsWithNewline: true, projection: 'compact-turn-v1' })}\n`;
      const trailer = `#hash\t${JSON.stringify({ version: 1, linearOmitted: true, chunkSize: 1024, deltaFullChunkHashes: '', tailMidstate: `${'0'.repeat(64)}:10:${'00'.repeat(10)}`, snapshotStable: true })}\n`;
      const witness = useMockScannerBinary();
      setSessionScannerSpawnForTesting(
        fakeChild(header + frame + trailer, witness),
      );
      const baseChunks = PrefixChunkAccumulator.create(1024);
      baseChunks.update(Buffer.alloc(10));
      await expect(
        tryRunRustTranscriptIndexPass({
          filePath: '/tmp/unused-s7.jsonl',
          scanStartOffset: 10,
          snapshotSize: 20,
          maxLineBytes: 1024,
          verifiedBase: {
            kind: 'chunk_only',
            chunkState: baseChunks.finalizeState(),
          },
          chunkOnly: true,
          compactTurnProjection: true,
          verifySnapshotStable: async () => true,
          afterUnit: async () => {},
          onLine: () => {},
          onRecord: () => true,
        }),
      ).rejects.toThrow(/invalid compact-turn batch/);
      expect(witness.calls).toHaveLength(1);
      expect(witness.kills).toContain('SIGTERM');
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'matches full-file chunkRoot across non-aligned multi-chunk incremental compact scans on 1 and 4 threads',
    async () => {
      const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-compact-incr-'));
      try {
        const filePath = path.join(dir, 'incr.jsonl');
        const chunkSize = 128 * 1024;
        const pad = 'p'.repeat(24 * 1024);
        const baseLines = Array.from({ length: 14 }, (_, i) =>
          JSON.stringify({
            uuid: `b-${i}`,
            parentUuid: i === 0 ? null : `b-${i - 1}`,
            sessionId: '11111111-2222-4333-8444-555555555555',
            timestamp: '2026-12-11T00:00:00.000Z',
            type: i === 0 ? 'user' : 'tool_result',
            toolCallResult: { pad },
            ...(i === 0
              ? { message: { role: 'user', parts: [{ text: 'base prompt' }] } }
              : {}),
          }),
        );
        const basePayload = `${baseLines.join('\n')}\n`;
        const baseLen = Buffer.byteLength(basePayload, 'utf8');
        expect(baseLen % chunkSize).not.toBe(0);

        const deltaLines = Array.from({ length: 60 }, (_, i) =>
          JSON.stringify({
            uuid: `d-${i}`,
            parentUuid: i === 0 ? 'b-13' : `d-${i - 1}`,
            sessionId: '11111111-2222-4333-8444-555555555555',
            timestamp: '2026-12-11T00:01:00.000Z',
            type: i % 10 === 0 ? 'user' : 'tool_result',
            toolCallResult: { pad: i === 25 ? 'q'.repeat(90 * 1024) : pad },
            ...(i % 10 === 0
              ? {
                  message: {
                    role: 'user',
                    parts: [{ text: `delta prompt ${i}` }],
                  },
                }
              : {}),
          }),
        );
        const fullPayload = Buffer.from(
          basePayload + `${deltaLines.join('\n')}\n`,
          'utf8',
        );
        expect(fullPayload.length - baseLen).toBeGreaterThan(1024 * 1024);
        fs.writeFileSync(filePath, fullPayload);

        const fullMeta = await forEachPrunedTranscriptLine(
          filePath,
          {
            startOffset: 0,
            endOffset: fullPayload.length,
            maxLineBytes: 32 * 1024 * 1024,
            threads: 4,
            emitHash: true,
            chunkOnly: true,
            compactTurnProjection: true,
            chunkSize,
          },
          () => {},
        );
        expect(fullMeta?.hash?.chunkRoot).toBeDefined();

        const baseMeta = await forEachPrunedTranscriptLine(
          filePath,
          {
            startOffset: 0,
            endOffset: baseLen,
            maxLineBytes: 32 * 1024 * 1024,
            threads: 1,
            emitHash: true,
            chunkOnly: true,
            compactTurnProjection: true,
            chunkSize,
          },
          () => {},
        );
        expect(baseMeta?.hash).toBeDefined();
        const baseChunkState = buildPrefixChunkStateFromRustHash(
          baseMeta!.hash!,
          undefined,
          baseLen,
        );
        expect(baseChunkState).toBeDefined();

        const tailSpec = serializeSha256Midstate(baseChunkState!.tailMidstate);
        let firstRecords: CompactEntry[] = [];
        let firstHash: RustPrunedTranscriptMeta['hash'];
        for (const threads of [1, 4]) {
          const records: CompactEntry[] = [];
          const deltaMeta = await forEachPrunedTranscriptLine(
            filePath,
            {
              startOffset: baseLen,
              endOffset: fullPayload.length,
              maxLineBytes: 32 * 1024 * 1024,
              threads,
              emitHash: true,
              chunkOnly: true,
              compactTurnProjection: true,
              chunkSize,
              initialTailMidstate: tailSpec,
            },
            (text) => {
              records.push(...parseCompactBatch(text));
            },
          );
          expect(deltaMeta?.hash?.linearOmitted).toBe(true);
          const merged = buildPrefixChunkStateFromRustHash(
            deltaMeta!.hash!,
            baseChunkState,
            fullPayload.length,
          );
          expect(merged?.chunkRoot).toBe(fullMeta?.hash?.chunkRoot);
          if (threads === 1) {
            firstRecords = records;
            firstHash = deltaMeta?.hash;
          } else {
            expect(records).toEqual(firstRecords);
            expect(deltaMeta?.hash).toEqual(firstHash);
          }
        }
        expect(firstRecords).toHaveLength(60);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'enforces compact-turn message.parts selection and retains fail-closed system fields',
    async () => {
      const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-compact-parts-'));
      try {
        const filePath = path.join(dir, 'parts.jsonl');
        const longInline = 'B'.repeat(120);
        const longText = 't'.repeat(300);
        const lines = [
          JSON.stringify({
            uuid: 'u-parts',
            parentUuid: null,
            sessionId: 's',
            timestamp: '2026-12-12T00:00:00.000Z',
            type: 'user',
            message: {
              role: 'user',
              parts: [
                { text: 'hello user' },
                {
                  inlineData: { mimeType: 'image/png', data: longInline },
                },
                { thought: true },
                { functionCall: { id: 'fc-u', name: 'read', args: { x: 1 } } },
                {
                  functionResponse: {
                    id: 'fc-u',
                    name: 'read',
                    response: { ok: true },
                  },
                },
              ],
            },
          }),
          JSON.stringify({
            uuid: 'a-parts',
            parentUuid: 'u-parts',
            sessionId: 's',
            timestamp: '2026-12-12T00:00:01.000Z',
            type: 'assistant',
            message: {
              role: 'model',
              parts: [
                { text: 'short reply' },
                { text: longText },
                { thought: true },
                { functionCall: { id: 'fc-a', name: 'edit', args: { y: 2 } } },
                {
                  inlineData: { mimeType: 'image/png', data: longInline },
                },
              ],
            },
          }),
          JSON.stringify({
            uuid: 'sys-side',
            parentUuid: 'a-parts',
            sessionId: 's',
            timestamp: '2026-12-12T00:00:02.000Z',
            type: 'system',
            subtype: 'session_source',
            systemPayload: { sourceType: 'side_task', extraField: 'drop-me' },
          }),
          JSON.stringify({
            uuid: 'sys-del',
            parentUuid: 'sys-side',
            sessionId: 's',
            timestamp: '2026-12-12T00:00:03.000Z',
            type: 'system',
            subtype: 'ui_telemetry',
            deletedTelemetryPromptIds: ['p-1'],
            deletedTelemetryAgentLaunchIds: ['a-1'],
          }),
        ];
        const payload = `${lines.join('\n')}\n`;
        fs.writeFileSync(filePath, payload, 'utf8');

        const emitted: CompactEntry[] = [];
        const meta = await forEachPrunedTranscriptLine(
          filePath,
          {
            startOffset: 0,
            endOffset: Buffer.byteLength(payload),
            maxLineBytes: 1024 * 1024,
            threads: 1,
            emitHash: true,
            chunkOnly: true,
            compactTurnProjection: true,
          },
          (text) => {
            emitted.push(...parseCompactBatch(text));
          },
        );
        expect(meta?.bytesRead).toBe(Buffer.byteLength(payload));
        expect(emitted).toHaveLength(4);

        const userMsg = emitted[0]!.value!['message'] as {
          parts: Array<Record<string, unknown>>;
        };
        expect(userMsg.parts).toEqual([
          { text: 'hello user' },
          { inlineData: { mimeType: 'image/png', data: '' } },
          {},
          {},
          {},
        ]);

        const assistantMsg = emitted[1]!.value!['message'] as {
          parts: Array<Record<string, unknown>>;
        };
        expect(assistantMsg.parts).toEqual([
          { text: 'short reply' },
          { text: 'x' },
          { thought: true },
          {},
          {},
        ]);

        expect(emitted[2]!.value!['systemPayload']).toEqual({
          sourceType: 'side_task',
        });
        expect(emitted[3]!.value!['deletedTelemetryPromptIds']).toEqual([
          'p-1',
        ]);
        expect(emitted[3]!.value!['deletedTelemetryAgentLaunchIds']).toEqual([
          'a-1',
        ]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('suppresses initialLinearMidstate when a chunkOnly compact pass extends a midstate base', async () => {
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
    const baseBuf = Buffer.from('{"uuid":"base"}\n', 'utf8');
    const baseChunk = PrefixChunkAccumulator.create(1024);
    baseChunk.update(baseBuf);
    const chunkState = baseChunk.finalizeState();
    const record = { uuid: 'ext', parentUuid: 'base', type: 'user' };
    const line = JSON.stringify(record);
    const deltaBuf = Buffer.from(`${line}\n`, 'utf8');
    const deltaBytes = deltaBuf.length;
    const scanStartOffset = baseBuf.length;
    const snapshotSize = scanStartOffset + deltaBytes;

    const deltaAcc = PrefixChunkAccumulator.create(1024);
    deltaAcc.update(baseBuf);
    deltaAcc.update(deltaBuf);
    const fullState = deltaAcc.finalizeState();

    const header = `${JSON.stringify({ version: 1, bytesRead: deltaBytes, endsWithNewline: true, projection: 'compact-turn-v1' })}\n`;
    const batch = `0\t0\t${JSON.stringify([[scanStartOffset, Buffer.byteLength(line, 'utf8'), record]])}\n`;
    const trailer = `#hash\t${JSON.stringify({ version: 1, linearOmitted: true, chunkSize: 1024, deltaFullChunkHashes: '', tailMidstate: serializeSha256Midstate(fullState.tailMidstate), chunkRoot: fullState.chunkRoot, snapshotStable: true })}\n`;

    const witness = useMockScannerBinary();
    setSessionScannerSpawnForTesting(
      fakeChild(header + batch + trailer, witness),
    );
    const received: unknown[] = [];
    const result = await tryRunRustTranscriptIndexPass({
      filePath: '/tmp/unused-s7.jsonl',
      scanStartOffset,
      snapshotSize,
      maxLineBytes: 1024 * 1024,
      verifiedBase: {
        kind: 'midstate',
        linearMidstate: chunkState.tailMidstate,
        chunkState,
      },
      chunkOnly: true,
      compactTurnProjection: true,
      verifySnapshotStable: async () => true,
      afterUnit: async () => {},
      onLine: () => {},
      onRecord: (value) => {
        received.push(value);
        return true;
      },
    });
    expect(result).toBeDefined();
    expect(received).toEqual([record]);
    expect(witness.calls).toHaveLength(1);
    expect(witness.calls[0]!.args).toContain('--chunk-only');
    expect(witness.calls[0]!.args).toContain('--compact-turn-projection');
    expect(witness.calls[0]!.args).toContain('--initial-tail-midstate');
    expect(witness.calls[0]!.args).not.toContain('--initial-linear-midstate');
  });
});
