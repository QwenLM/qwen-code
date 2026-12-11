/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  RustTranscriptLineTooLargeError} from './session-scanner.js';
import {
  forEachPrunedTranscriptLine,
  resolveSessionScanner,
  setSessionScannerSpawnForTesting,
  type RustPrunedTranscriptMeta,
  type SessionScannerSpawn,
} from './session-scanner.js';

interface CompactEntry {
  offset: number;
  length: number;
  value: Record<string, unknown> | null;
}

afterEach(() => {
  setSessionScannerSpawnForTesting(undefined);
});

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

function fakeChild(output: string): SessionScannerSpawn {
  return (() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
      unref: () => void;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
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
  it('preserves records, boundaries and chunk hashes across one and four threads', async () => {
    if (!resolveSessionScanner()) return;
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
          toolCallResult: { big: 'x'.repeat(i === 12 ? 80 * 1024 : 24 * 1024) },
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
  });

  it.each([
    { compact: false, projection: 'compact-turn-v1' },
    { compact: true, projection: undefined },
  ])(
    'rejects a projection header mismatch',
    async ({ compact, projection }) => {
      const output = `${JSON.stringify({ version: 1, bytesRead: 0, endsWithNewline: false, ...(projection ? { projection } : {}) })}\n`;
      setSessionScannerSpawnForTesting(fakeChild(output));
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
    },
  );

  it('rejects contradictory linear omission metadata', async () => {
    const header = `${JSON.stringify({ version: 1, bytesRead: 0, endsWithNewline: false })}\n`;
    const trailer = `#hash\t${JSON.stringify({ version: 1, linearOmitted: true, sha256: 'a'.repeat(64), linearMidstate: `${'0'.repeat(64)}:0:`, chunkSize: 1024, deltaFullChunkHashes: '', tailMidstate: `${'0'.repeat(64)}:0:`, snapshotStable: true })}\n`;
    setSessionScannerSpawnForTesting(fakeChild(header + trailer));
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
  });
});
