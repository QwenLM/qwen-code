/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import * as usageScanner from './usage-scanner.js';
import {
  getTokenUsageFilePath,
  loadTokenUsageDailyByModel,
  type TokenUsageCompletedMonthCache,
  type TokenUsageRecord,
} from './tokenUsageService.js';
import {
  _getActiveMonthDiskCheckpointPathForTest,
  _getTokenUsageDiskCachePathForTest,
} from './token-usage-ledger-cache.js';

function makeRecord(
  overrides: Partial<TokenUsageRecord> & {
    id: string;
    localDate: string;
    localMonth: string;
  },
): TokenUsageRecord {
  const inputTokens = overrides.inputTokens ?? 100;
  const outputTokens = overrides.outputTokens ?? 20;
  return {
    schemaVersion: 1,
    timestamp: `${overrides.localDate}T12:00:00.000Z`,
    sessionId: 'sess-1',
    model: 'qwen-max',
    authType: 'openai',
    source: 'main',
    inputTokens,
    outputTokens,
    cachedTokens: 0,
    thoughtsTokens: 0,
    totalTokens: inputTokens + outputTokens,
    apiDurationMs: 50,
    ...overrides,
  };
}

describe('token-usage active-month disk checkpoint & Rust append retry', () => {
  let root: string;
  let origRuntimeDir: string | undefined;
  let origQwenHome: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-active-ckpt-'));
    origRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    origQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_RUNTIME_DIR'] = root;
    process.env['QWEN_HOME'] = root;
    Storage.setRuntimeBaseDir(root);
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', String(Number.MAX_SAFE_INTEGER));
    vi.stubEnv('QWEN_TOKEN_LEDGER_ACTIVE_CHECKPOINT_MIN_BYTES', '1');
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (origRuntimeDir === undefined) delete process.env['QWEN_RUNTIME_DIR'];
    else process.env['QWEN_RUNTIME_DIR'] = origRuntimeDir;
    if (origQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = origQwenHome;
    Storage.setRuntimeBaseDir(origRuntimeDir);
    await rm(root, { recursive: true, force: true });
  });

  it('persists an active-month disk checkpoint and resumes incrementally after a cold restart', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const r1 = makeRecord({
      id: 'r1',
      executionId: 'e1',
      localDate: '2026-12-20',
      localMonth: month,
      inputTokens: 100,
    });
    fs.writeFileSync(file, `${JSON.stringify(r1)}\n`, 'utf8');
    const sizeAfterR1 = fs.statSync(file).size;

    await loadTokenUsageDailyByModel('2026-12-01', new Map());
    const ckptPath = _getActiveMonthDiskCheckpointPathForTest(root, month);
    expect(fs.existsSync(ckptPath)).toBe(true);

    // Cold restart with unchanged ledger: 0 streams read from ledger file.
    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const unchanged = await loadTokenUsageDailyByModel('2026-12-01', new Map());
    expect(streamSpy).not.toHaveBeenCalled();
    expect(unchanged.get('2026-12-20')?.get('qwen-max')?.inputTokens).toBe(100);

    // Append a new row, then cold restart with a fresh cache: only the delta
    // starting at `sizeAfterR1` should be streamed.
    const r2 = makeRecord({
      id: 'r2',
      executionId: 'e2',
      localDate: '2026-12-21',
      localMonth: month,
      inputTokens: 250,
    });
    fs.appendFileSync(file, `${JSON.stringify(r2)}\n`, 'utf8');

    streamSpy.mockClear();
    const resumed = await loadTokenUsageDailyByModel('2026-12-01', new Map());
    expect(streamSpy).toHaveBeenCalledTimes(1);
    const streamOpts = streamSpy.mock.calls[0]?.[1] as {
      start?: number;
      end?: number;
    };
    expect(streamOpts.start).toBe(sizeAfterR1);
    expect(streamOpts.end).toBe(fs.statSync(file).size - 1);
    expect(resumed.get('2026-12-20')?.get('qwen-max')?.inputTokens).toBe(100);
    expect(resumed.get('2026-12-21')?.get('qwen-max')?.inputTokens).toBe(250);
  });

  it('rejects active checkpoint fail-closed on in-place rewrite or truncation and removes it on month rollover', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const r1 = makeRecord({
      id: 'r1',
      executionId: 'e1',
      localDate: '2026-12-20',
      localMonth: month,
      inputTokens: 100,
    });
    fs.writeFileSync(file, `${JSON.stringify(r1)}\n`, 'utf8');
    await loadTokenUsageDailyByModel('2026-12-01', new Map());
    const ckptPath = _getActiveMonthDiskCheckpointPathForTest(root, month);
    expect(fs.existsSync(ckptPath)).toBe(true);

    // Rewrite same-size with altered tokens & bumped mtime: checkpoint must miss
    // and full-scan from byte 0.
    const r1Rewritten = makeRecord({
      id: 'r1',
      executionId: 'e1',
      localDate: '2026-12-20',
      localMonth: month,
      inputTokens: 900,
    });
    const prevMtime = fs.statSync(file).mtimeMs;
    fs.writeFileSync(file, `${JSON.stringify(r1Rewritten)}\n`, 'utf8');
    const bumped = new Date(prevMtime + 5_000);
    fs.utimesSync(file, bumped, bumped);

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const reread = await loadTokenUsageDailyByModel('2026-12-01', new Map());
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect((streamSpy.mock.calls[0]?.[1] as { start?: number }).start).toBe(0);
    expect(reread.get('2026-12-20')?.get('qwen-max')?.inputTokens).toBe(900);

    // Advance past month end: completed summary is created and active checkpoint is removed.
    vi.setSystemTime(new Date(2027, 0, 2, 10, 0, 0));
    const januaryCache: TokenUsageCompletedMonthCache = new Map();
    await loadTokenUsageDailyByModel('2026-12-01', januaryCache);
    expect(fs.existsSync(ckptPath)).toBe(false);
    expect(fs.existsSync(_getTokenUsageDiskCachePathForTest(root, month))).toBe(
      true,
    );

    // A residual active checkpoint left alongside an already-warm completed
    // month (evicted in-memory active entry + matching signature) must still be
    // cleaned up on the next warm load.
    fs.writeFileSync(ckptPath, '{"orphan":true}\n', 'utf8');
    await loadTokenUsageDailyByModel('2026-12-01', januaryCache);
    expect(fs.existsSync(ckptPath)).toBe(false);
  });

  it('sweeps active-month checkpoints from earlier months independent of the ledger query window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));
    const cacheDir = path.join(root, 'cache', 'token-usage-months');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const staleNovember = _getActiveMonthDiskCheckpointPathForTest(
      root,
      '2026-11',
    );
    const staleOctober = _getActiveMonthDiskCheckpointPathForTest(
      root,
      '2026-10',
    );
    const currentDecember = _getActiveMonthDiskCheckpointPathForTest(
      root,
      '2026-12',
    );
    const completedNovember = path.join(
      cacheDir,
      'token-usage-2026-11.v1.json',
    );
    const malformedZeroMonth = path.join(
      cacheDir,
      'token-usage-2026-00.active.v1.json',
    );
    const malformedMonth99 = path.join(
      cacheDir,
      'token-usage-2025-99.active.v1.json',
    );
    for (const filePath of [
      staleNovember,
      staleOctober,
      currentDecember,
      completedNovember,
      malformedZeroMonth,
      malformedMonth99,
    ]) {
      fs.writeFileSync(filePath, '{}\n', 'utf8');
    }

    // With disk caching disabled, stale checkpoints stay untouched and the
    // cache directory is not listed.
    vi.stubEnv('QWEN_DISABLE_USAGE_SUMMARY_CACHE', '1');
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const disabledTable = await loadTokenUsageDailyByModel(
      '2026-12-01',
      new Map(),
    );
    expect(disabledTable.size).toBe(0);
    expect(
      readdirSpy.mock.calls.filter(([dir]) => String(dir) === cacheDir),
    ).toHaveLength(0);
    expect(fs.existsSync(staleNovember)).toBe(true);
    expect(fs.existsSync(staleOctober)).toBe(true);

    // Re-enabling disk caching sweeps expired active checkpoints even when no
    // usage ledger directory exists at all (deleted/never written).
    vi.stubEnv('QWEN_DISABLE_USAGE_SUMMARY_CACHE', '');
    readdirSpy.mockClear();
    const table = await loadTokenUsageDailyByModel('2026-12-01', new Map());
    expect(table.size).toBe(0);
    expect(
      readdirSpy.mock.calls.filter(([dir]) => String(dir) === cacheDir),
    ).toHaveLength(1);
    expect(fs.existsSync(staleNovember)).toBe(false);
    expect(fs.existsSync(staleOctober)).toBe(false);
    expect(fs.existsSync(currentDecember)).toBe(true);
    expect(fs.existsSync(completedNovember)).toBe(true);
    expect(fs.existsSync(malformedZeroMonth)).toBe(true);
    expect(fs.existsSync(malformedMonth99)).toBe(true);
  });

  it('resumes a growing in-memory active ledger after full-prefix CRC validation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const records = Array.from({ length: 5000 }, (_, i) =>
      makeRecord({
        id: `r-${String(i).padStart(4, '0')}`,
        executionId: `e-${i}`,
        localDate: '2026-12-21',
        localMonth: month,
      }),
    );
    fs.writeFileSync(
      file,
      `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
      'utf8',
    );
    const initialSize = fs.statSync(file).size;
    const cache: TokenUsageCompletedMonthCache = new Map();
    const initial = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(initial.get('2026-12-21')?.get('qwen-max')?.inputTokens).toBe(
      5000 * 100,
    );

    const ledgerCache = await import('./token-usage-ledger-cache.js');
    const prefixVerifySpy = vi.spyOn(
      ledgerCache,
      'verifyActiveMonthPrefixCrcState',
    );
    fs.appendFileSync(
      file,
      `${JSON.stringify(
        makeRecord({
          id: 'r-appended',
          executionId: 'e-appended',
          localDate: '2026-12-21',
          localMonth: month,
          inputTokens: 300,
        }),
      )}\n`,
      'utf8',
    );
    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const resumed = await loadTokenUsageDailyByModel('2026-12-01', cache);

    expect(prefixVerifySpy).toHaveBeenCalledTimes(1);
    expect(prefixVerifySpy.mock.calls[0]?.[0]).toBe(file);
    expect(prefixVerifySpy.mock.calls[0]?.[2]).toBe(initialSize);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    const streamOpts = streamSpy.mock.calls[0]?.[1] as { start?: number };
    expect(streamOpts.start).toBe(initialSize);
    expect(resumed.get('2026-12-21')?.get('qwen-max')?.inputTokens).toBe(
      5000 * 100 + 300,
    );
  });

  it('rejects a warm in-memory middle rewrite before an append', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const records = Array.from({ length: 12 }, (_, i) =>
      makeRecord({
        id: `m-${i}`,
        executionId: `em-${i}`,
        localDate: '2026-12-21',
        localMonth: month,
      }),
    );
    const lines = records.map((record) => JSON.stringify(record));
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    const cache: TokenUsageCompletedMonthCache = new Map();
    const initial = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(initial.get('2026-12-21')?.get('qwen-max')?.inputTokens).toBe(1200);

    const rewrittenLine = JSON.stringify(
      makeRecord({
        id: 'm-5',
        executionId: 'em-5',
        localDate: '2026-12-21',
        localMonth: month,
        inputTokens: 900,
        totalTokens: 920,
      }),
    );
    expect(rewrittenLine).toHaveLength(lines[5]!.length);
    lines[5] = rewrittenLine;
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    fs.appendFileSync(
      file,
      `${JSON.stringify(
        makeRecord({
          id: 'm-appended',
          executionId: 'em-appended',
          localDate: '2026-12-21',
          localMonth: month,
        }),
      )}\n`,
      'utf8',
    );

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const refreshed = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    const streamOpts = streamSpy.mock.calls[0]?.[1] as { start?: number };
    expect(streamOpts.start).toBe(0);
    expect(refreshed.get('2026-12-21')?.get('qwen-max')).toMatchObject({
      inputTokens: 2100,
      totalTokens: 2360,
    });
  });

  it('verifies anchors when metadata is unchanged on a warm ledger with a trailing partial line', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const records = Array.from({ length: 12 }, (_, i) =>
      makeRecord({
        id: `a-${i}`,
        executionId: `ea-${i}`,
        localDate: '2026-12-21',
        localMonth: month,
      }),
    );
    const lines = records.map((record) => JSON.stringify(record));
    const trailingPartial = '{"schemaVersion":1,"id":"partial';
    fs.writeFileSync(file, `${lines.join('\n')}\n${trailingPartial}`, 'utf8');
    const initialStats = await fs.promises.stat(file);
    const cache: TokenUsageCompletedMonthCache = new Map();
    const initial = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(initial.get('2026-12-21')?.get('qwen-max')?.inputTokens).toBe(1200);

    const rewrittenLine = JSON.stringify(
      makeRecord({
        id: 'a-0',
        executionId: 'ea-0',
        sessionId: 'sess-2',
        localDate: '2026-12-21',
        localMonth: month,
        inputTokens: 900,
        totalTokens: 920,
      }),
    );
    expect(rewrittenLine).toHaveLength(lines[0]!.length);
    lines[0] = rewrittenLine;
    fs.writeFileSync(file, `${lines.join('\n')}\n${trailingPartial}`, 'utf8');
    const realStat = fs.promises.stat;
    const statSpy = vi.spyOn(fs.promises, 'stat').mockImplementation((async (
      target: fs.PathLike,
      options?: fs.StatOptions,
    ) => {
      if (String(target) === file) return initialStats;
      return realStat(target, options);
    }) as typeof fs.promises.stat);

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const refreshed = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    const streamOpts = streamSpy.mock.calls[0]?.[1] as { start?: number };
    expect(streamOpts.start).toBe(0);
    expect(refreshed.get('2026-12-21')?.get('qwen-max')?.inputTokens).toBe(
      2000,
    );
    statSpy.mockRestore();
  });

  it('rejects active checkpoint when a middle line is rewritten in place before an append', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const records = Array.from({ length: 5000 }, (_, i) =>
      makeRecord({
        id: `r-${String(i).padStart(4, '0')}`,
        executionId: `e-${i}`,
        localDate: '2026-12-21',
        localMonth: month,
      }),
    );
    const lines = records.map((record) => JSON.stringify(record));
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    const originalSize = fs.statSync(file).size;
    expect(originalSize).toBeGreaterThan(1024 * 1024);

    await loadTokenUsageDailyByModel('2026-12-01', new Map());
    const ckptPath = _getActiveMonthDiskCheckpointPathForTest(root, month);
    expect(fs.existsSync(ckptPath)).toBe(true);
    const ckpt = JSON.parse(fs.readFileSync(ckptPath, 'utf8')) as {
      prefixChunkCrcs: string[];
      prefixTailCrc: string;
    };
    expect(ckpt.prefixChunkCrcs.length).toBeGreaterThanOrEqual(1);

    // Rewrite a middle line inside the first CRC chunk with identical byte length
    // (100 -> 900 keeps digits identical), then append a new record.
    const targetIndex = 1000;
    const rewritten = makeRecord({
      id: records[targetIndex]!.id,
      executionId: records[targetIndex]!.executionId,
      localDate: '2026-12-21',
      localMonth: month,
      inputTokens: 900,
    });
    const rewrittenLine = JSON.stringify(rewritten);
    expect(Buffer.byteLength(rewrittenLine)).toBe(
      Buffer.byteLength(lines[targetIndex]!),
    );
    lines[targetIndex] = rewrittenLine;
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    expect(fs.statSync(file).size).toBe(originalSize);
    fs.appendFileSync(
      file,
      `${JSON.stringify(
        makeRecord({
          id: 'r-appended',
          executionId: 'e-appended',
          localDate: '2026-12-21',
          localMonth: month,
          inputTokens: 300,
        }),
      )}\n`,
      'utf8',
    );

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const reread = await loadTokenUsageDailyByModel('2026-12-01', new Map());
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect((streamSpy.mock.calls[0]?.[1] as { start?: number }).start).toBe(0);
    const totals = reread.get('2026-12-21')?.get('qwen-max');
    expect(totals?.inputTokens).toBe(5000 * 100 + 800 + 300);
    expect(totals?.totalTokens).toBe(5000 * 120 + 800 + 320);
  });

  it('rejects a small active checkpoint when a middle line is rewritten in place before an append', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const records = Array.from({ length: 9 }, (_, i) =>
      makeRecord({
        id: `r-${i}`,
        executionId: `e-${i}`,
        localDate: '2026-12-21',
        localMonth: month,
        inputTokens: 100,
        outputTokens: 20,
      }),
    );
    const lines = records.map((record) => JSON.stringify(record));
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    await loadTokenUsageDailyByModel('2026-12-01', new Map());
    const ckptPath = _getActiveMonthDiskCheckpointPathForTest(root, month);
    const ckpt = JSON.parse(fs.readFileSync(ckptPath, 'utf8')) as {
      prefixChunkCrcs: string[];
      prefixTailCrc: string;
    };
    expect(ckpt.prefixChunkCrcs).toEqual([]);
    expect(ckpt.prefixTailCrc).toMatch(/^[0-9a-f]{8}$/);

    const targetIndex = 4;
    const rewritten = makeRecord({
      id: records[targetIndex]!.id,
      executionId: records[targetIndex]!.executionId,
      localDate: '2026-12-21',
      localMonth: month,
      inputTokens: 900,
      outputTokens: 20,
    });
    const rewrittenLine = JSON.stringify(rewritten);
    expect(Buffer.byteLength(rewrittenLine)).toBe(
      Buffer.byteLength(lines[targetIndex]!),
    );
    lines[targetIndex] = rewrittenLine;
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    fs.appendFileSync(
      file,
      `${JSON.stringify(
        makeRecord({
          id: 'r-appended',
          executionId: 'e-appended',
          localDate: '2026-12-21',
          localMonth: month,
          inputTokens: 300,
          outputTokens: 0,
        }),
      )}\n`,
      'utf8',
    );

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const reread = await loadTokenUsageDailyByModel('2026-12-01', new Map());
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect((streamSpy.mock.calls[0]?.[1] as { start?: number }).start).toBe(0);
    const totals = reread.get('2026-12-21')?.get('qwen-max');
    expect(totals?.inputTokens).toBe(8 * 100 + 900 + 300);
    expect(totals?.totalTokens).toBe(8 * 120 + 920 + 300);
  });

  it('rejects a same-size middle rewrite when the checkpoint ends in a trailing partial line', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const r1 = makeRecord({
      id: 'r-0',
      executionId: 'e-0',
      localDate: '2026-12-21',
      localMonth: month,
    });
    const r2 = makeRecord({
      id: 'r-1',
      executionId: 'e-1',
      localDate: '2026-12-22',
      localMonth: month,
    });
    const completeLines = `${JSON.stringify(r1)}\n${JSON.stringify(r2)}`;
    const trailingPartial = '{"schemaVersion":1,"id":"partial"';
    fs.writeFileSync(file, `${completeLines}\n${trailingPartial}`, 'utf8');
    const originalSize = fs.statSync(file).size;

    await loadTokenUsageDailyByModel('2026-12-01', new Map());
    const ckptPath = _getActiveMonthDiskCheckpointPathForTest(root, month);
    const ckpt = JSON.parse(fs.readFileSync(ckptPath, 'utf8')) as {
      size: number;
      parsedBytes: number;
    };
    expect(ckpt.size).toBe(originalSize);
    expect(ckpt.parsedBytes).toBeLessThan(ckpt.size);

    const r1Rewritten = makeRecord({
      id: 'r-0',
      executionId: 'e-0',
      localDate: '2026-12-21',
      localMonth: month,
      inputTokens: 900,
    });
    const rewrittenR1 = JSON.stringify(r1Rewritten);
    expect(Buffer.byteLength(rewrittenR1)).toBe(
      Buffer.byteLength(JSON.stringify(r1)),
    );
    const prevMtime = fs.statSync(file).mtimeMs;
    fs.writeFileSync(
      file,
      `${rewrittenR1}\n${JSON.stringify(r2)}\n${trailingPartial}`,
      'utf8',
    );
    const bumped = new Date(prevMtime + 5_000);
    fs.utimesSync(file, bumped, bumped);

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const reread = await loadTokenUsageDailyByModel('2026-12-01', new Map());
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect((streamSpy.mock.calls[0]?.[1] as { start?: number }).start).toBe(0);
    expect(reread.get('2026-12-21')?.get('qwen-max')?.inputTokens).toBe(900);
  });

  it('retries Rust aggregation on a concurrent append for large active ledgers without falling back to full JS streaming', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', '0');
    vi.stubEnv('QWEN_TOKEN_LEDGER_APPEND_RETRY_MIN_BYTES', '0');
    vi.spyOn(usageScanner, 'isRustUsageScanDisabled').mockReturnValue(false);

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const r1 = makeRecord({
      id: 'r1',
      executionId: 'e1',
      localDate: '2026-12-21',
      localMonth: month,
      inputTokens: 100,
      outputTokens: 20,
    });
    const r2 = makeRecord({
      id: 'r2',
      executionId: 'e2',
      localDate: '2026-12-21',
      localMonth: month,
      inputTokens: 300,
      outputTokens: 50,
    });
    fs.writeFileSync(file, `${JSON.stringify(r1)}\n`, 'utf8');

    let attempts = 0;
    const rustSpy = vi
      .spyOn(usageScanner, 'aggregateTokenUsageMonthWithRust')
      .mockImplementation(async () => {
        attempts++;
        if (attempts === 1) {
          // Simulate a live session appending r2 during the first Rust scan.
          fs.appendFileSync(file, `${JSON.stringify(r2)}\n`, 'utf8');
          return {
            dropped: 0,
            validCount: 1,
            incompleteEvidence: false,
            days: [
              {
                day: '2026-12-21',
                models: [
                  {
                    model: 'qwen-max',
                    requests: 1,
                    inputTokens: 100,
                    outputTokens: 20,
                    cachedTokens: 0,
                    thoughtsTokens: 0,
                    totalTokens: 120,
                    apiDurationMs: 50,
                    sessionIds: ['sess-1'],
                    unidentifiedSessionIds: [],
                  },
                ],
              },
            ],
            executionRecords: [r1],
            latestDay: '2026-12-21',
            latestDayRecords: [r1],
          };
        }
        // Second attempt observes both r1 and r2 with a quiet EOF.
        return {
          dropped: 0,
          validCount: 2,
          incompleteEvidence: false,
          days: [
            {
              day: '2026-12-21',
              models: [
                {
                  model: 'qwen-max',
                  requests: 2,
                  inputTokens: 400,
                  outputTokens: 70,
                  cachedTokens: 0,
                  thoughtsTokens: 0,
                  totalTokens: 470,
                  apiDurationMs: 100,
                  sessionIds: ['sess-1'],
                  unidentifiedSessionIds: [],
                },
              ],
            },
          ],
          executionRecords: [r1, r2],
          latestDay: '2026-12-21',
          latestDayRecords: [r1, r2],
        };
      });

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const cache: TokenUsageCompletedMonthCache = new Map();
    const table = await loadTokenUsageDailyByModel('2026-12-01', cache);

    expect(rustSpy).toHaveBeenCalledTimes(2);
    expect(streamSpy).not.toHaveBeenCalled();
    expect(table.get('2026-12-21')?.get('qwen-max')).toEqual({
      requests: 2,
      inputTokens: 400,
      outputTokens: 70,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 470,
      apiDurationMs: 100,
    });
  });

  it('isolates a request snapshot while a concurrent load updates shared state during checkpoint write', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const completeCount = 10_001;
    const lines: string[] = [];
    for (let i = 0; i < completeCount; i++) {
      lines.push(
        JSON.stringify(
          makeRecord({
            id: `r-${i}`,
            executionId: `e-${i}`,
            localDate: '2026-12-21',
            localMonth: month,
            inputTokens: 100,
            outputTokens: 20,
          }),
        ),
      );
    }
    const trailing = makeRecord({
      id: 'r-trailing',
      executionId: 'e-trailing',
      localDate: '2026-12-21',
      localMonth: month,
      inputTokens: 100,
      outputTokens: 20,
    });
    fs.writeFileSync(
      file,
      `${lines.join('\n')}\n${JSON.stringify(trailing)}`,
      'utf8',
    );

    const sharedCache: TokenUsageCompletedMonthCache = new Map();
    const origRename = fs.promises.rename.bind(fs.promises);
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let notifyPaused!: () => void;
    const paused = new Promise<void>((resolve) => {
      notifyPaused = resolve;
    });
    let didPause = false;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (!didPause && String(to).endsWith('.active.v1.json')) {
        didPause = true;
        notifyPaused();
        await gateA;
      }
      return origRename(from, to);
    });

    const loadA = loadTokenUsageDailyByModel('2026-12-01', sharedCache);
    await paused;

    // Turn the trailing partial line into a complete line while A is yielding
    // inside checkpoint persistence; B updates the shared active state.
    fs.appendFileSync(file, '\n', 'utf8');
    const tableB = await loadTokenUsageDailyByModel('2026-12-01', sharedCache);
    releaseA();
    const tableA = await loadA;

    const expectedInputTokens = (completeCount + 1) * 100;
    expect(tableB.get('2026-12-21')?.get('qwen-max')?.inputTokens).toBe(
      expectedInputTokens,
    );
    expect(tableA.get('2026-12-21')?.get('qwen-max')?.inputTokens).toBe(
      expectedInputTokens,
    );
  });

  it('retries Rust aggregation when a concurrent append lands during prefix CRC validation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', '0');
    vi.stubEnv('QWEN_TOKEN_LEDGER_APPEND_RETRY_MIN_BYTES', '0');
    vi.spyOn(usageScanner, 'isRustUsageScanDisabled').mockReturnValue(false);

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const r1 = makeRecord({
      id: 'r1',
      executionId: 'e1',
      localDate: '2026-12-21',
      localMonth: month,
      inputTokens: 100,
      outputTokens: 20,
    });
    const r2 = makeRecord({
      id: 'r2',
      executionId: 'e2',
      localDate: '2026-12-21',
      localMonth: month,
      inputTokens: 300,
      outputTokens: 50,
    });
    fs.writeFileSync(file, `${JSON.stringify(r1)}\n`, 'utf8');

    const resultFor = (records: TokenUsageRecord[]) => ({
      dropped: 0,
      validCount: records.length,
      incompleteEvidence: false,
      days: [
        {
          day: '2026-12-21',
          models: [
            {
              model: 'qwen-max',
              requests: records.length,
              inputTokens: records.reduce((sum, r) => sum + r.inputTokens, 0),
              outputTokens: records.reduce((sum, r) => sum + r.outputTokens, 0),
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: records.reduce((sum, r) => sum + r.totalTokens, 0),
              apiDurationMs: records.length * 50,
              sessionIds: ['sess-1'],
              unidentifiedSessionIds: [],
            },
          ],
        },
      ],
      executionRecords: records,
      latestDay: '2026-12-21',
      latestDayRecords: records,
    });

    let rustAttempts = 0;
    vi.spyOn(
      usageScanner,
      'aggregateTokenUsageMonthWithRust',
    ).mockImplementation(async () => {
      rustAttempts++;
      return resultFor(rustAttempts === 1 ? [r1] : [r1, r2]);
    });

    const ledgerCache = await import('./token-usage-ledger-cache.js');
    const actualCompute = ledgerCache.computeStableActiveMonthPrefixCrcFromFile;
    let validateAttempts = 0;
    vi.spyOn(
      ledgerCache,
      'computeStableActiveMonthPrefixCrcFromFile',
    ).mockImplementation(async (filePath, stats) => {
      validateAttempts++;
      if (validateAttempts === 1) {
        fs.appendFileSync(file, `${JSON.stringify(r2)}\n`, 'utf8');
        return undefined;
      }
      return actualCompute(filePath, stats);
    });

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const table = await loadTokenUsageDailyByModel('2026-12-01', new Map());

    expect(rustAttempts).toBe(2);
    expect(validateAttempts).toBe(2);
    expect(streamSpy).not.toHaveBeenCalled();
    expect(table.get('2026-12-21')?.get('qwen-max')).toEqual({
      requests: 2,
      inputTokens: 400,
      outputTokens: 70,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 470,
      apiDurationMs: 100,
    });
  });
});
