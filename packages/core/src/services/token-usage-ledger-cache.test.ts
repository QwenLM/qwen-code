/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { mkdtemp, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { setDebugLogSession } from '../utils/debugLogger.js';
import {
  clearTokenUsageCache,
  getTokenUsageExecutionIds,
  getTokenUsageExecutionRecords,
  getTokenUsageFilePath,
  getTokenUsageSessionIds,
  getTokenUsageUnidentifiedSessionIds,
  isCompleteLedgerExecutionEvidence,
  ledgerMonthDropped,
  loadTokenUsageDailyByModel,
  MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS,
  streamLedgerMonth,
  type TokenUsageCompletedMonthCache,
  type TokenUsageDailyByModel,
  type TokenUsageRecord,
} from './tokenUsageService.js';
import { _getTokenUsageDiskCachePathForTest } from './token-usage-ledger-cache.js';

function makeRecord(
  overrides: Partial<TokenUsageRecord> & {
    id: string;
    localDate: string;
    localMonth: string;
  },
): TokenUsageRecord {
  const inputTokens = overrides.inputTokens ?? 100;
  const outputTokens = overrides.outputTokens ?? 20;
  const thoughtsTokens = overrides.thoughtsTokens ?? 5;
  const cachedTokens = overrides.cachedTokens ?? 10;
  return {
    schemaVersion: 1,
    timestamp: `${overrides.localDate}T12:00:00.000Z`,
    sessionId: 'sess-1',
    model: 'qwen-max',
    authType: 'openai',
    source: 'main',
    inputTokens,
    outputTokens,
    cachedTokens,
    thoughtsTokens,
    totalTokens: inputTokens + outputTokens,
    apiDurationMs: 50,
    ...overrides,
  };
}

function snapshotTable(table: TokenUsageDailyByModel) {
  const days: Record<
    string,
    Record<
      string,
      {
        totals: unknown;
        sessions: string[];
        unidentified: string[] | null;
        executionIds: string[] | null;
      }
    >
  > = {};
  for (const [day, models] of [...table.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    days[day] = {};
    for (const [model, totals] of [...models.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const unid = getTokenUsageUnidentifiedSessionIds(table, day, model);
      const execIds = getTokenUsageExecutionIds(table, day, model);
      days[day][model] = {
        totals: { ...totals },
        sessions: [
          ...(getTokenUsageSessionIds(table, day, model) ?? []),
        ].sort(),
        unidentified: unid ? [...unid].sort() : null,
        executionIds: execIds ? [...execIds].sort() : null,
      };
    }
  }
  return {
    complete: isCompleteLedgerExecutionEvidence(table),
    days,
  };
}

describe('token-usage-ledger-cache (active incremental & completed disk summary)', () => {
  let root: string;
  let origRuntimeDir: string | undefined;
  let origQwenHome: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-token-ledger-cache-'));
    origRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    origQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_RUNTIME_DIR'] = root;
    process.env['QWEN_HOME'] = root;
    Storage.setRuntimeBaseDir(root);
    // Keep JS streaming deterministic so fs.createReadStream spies observe exact byte ranges.
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', String(Number.MAX_SAFE_INTEGER));
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    setDebugLogSession(null);
    if (origRuntimeDir === undefined) delete process.env['QWEN_RUNTIME_DIR'];
    else process.env['QWEN_RUNTIME_DIR'] = origRuntimeDir;
    if (origQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = origQwenHome;
    Storage.setRuntimeBaseDir(origRuntimeDir);
    await rm(root, { recursive: true, force: true });
  });

  it('incrementally resumes active current-month appends and matches full re-read field-by-field', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });

    const r1 = makeRecord({
      id: 'r1',
      executionId: 'e1',
      localDate: '2026-12-10',
      localMonth: month,
      sessionId: 's1',
      model: 'model-a',
      inputTokens: 100,
      outputTokens: 30,
      cachedTokens: 20,
      thoughtsTokens: 5,
      apiDurationMs: 40,
    });
    fs.writeFileSync(file, `${JSON.stringify(r1)}\n`, 'utf8');

    const cache: TokenUsageCompletedMonthCache = new Map();
    const streamSpy = vi.spyOn(fs, 'createReadStream');

    // Cold read: reads from byte 0.
    const t1 = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(cache.size).toBe(0);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(snapshotTable(t1)).toEqual(
      snapshotTable(await loadTokenUsageDailyByModel('2026-12-01')),
    );

    // Unchanged read: 0 stream reads.
    streamSpy.mockClear();
    const t1Again = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(streamSpy).not.toHaveBeenCalled();
    expect(snapshotTable(t1Again)).toEqual(snapshotTable(t1));

    // Append 2 more rows (one identified, one unidentified, different days/models).
    const r2 = makeRecord({
      id: 'r2',
      executionId: 'e2',
      localDate: '2026-12-10',
      localMonth: month,
      sessionId: 's2',
      model: 'model-a',
      inputTokens: 200,
      outputTokens: 50,
      cachedTokens: 40,
      thoughtsTokens: 10,
      apiDurationMs: 60,
    });
    const r3 = makeRecord({
      id: 'r3',
      localDate: '2026-12-18',
      localMonth: month,
      sessionId: 's3',
      model: 'model-b',
      authType: 'anthropic',
      inputTokens: 50,
      outputTokens: 15,
      thoughtsTokens: 10,
      totalTokens: 75,
      apiDurationMs: 25,
    });
    const sizeBeforeAppend = fs.statSync(file).size;
    fs.appendFileSync(
      file,
      `${JSON.stringify(r2)}\n${JSON.stringify(r3)}\n`,
      'utf8',
    );

    streamSpy.mockClear();
    const t2 = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    const streamOpts = streamSpy.mock.calls[0]?.[1] as {
      start?: number;
      end?: number;
    };
    // Resumes strictly from the previous committed EOF byte offset.
    expect(streamOpts.start).toBe(sizeBeforeAppend);
    expect(streamOpts.end).toBe(fs.statSync(file).size - 1);

    const freshT2 = await loadTokenUsageDailyByModel('2026-12-01');
    expect(snapshotTable(t2)).toEqual(snapshotTable(freshT2));

    // Append another batch and verify parity again.
    const r4 = makeRecord({
      id: 'r4',
      executionId: 'e4',
      localDate: '2026-12-18',
      localMonth: month,
      sessionId: 's4',
      model: 'model-a',
      inputTokens: 300,
      outputTokens: 100,
      cachedTokens: 0,
      thoughtsTokens: 0,
      apiDurationMs: 90,
    });
    fs.appendFileSync(file, `${JSON.stringify(r4)}\n`, 'utf8');
    const t3 = await loadTokenUsageDailyByModel('2026-12-01', cache);
    const freshT3 = await loadTokenUsageDailyByModel('2026-12-01');
    expect(snapshotTable(t3)).toEqual(snapshotTable(freshT3));
  });

  it('waits on an incomplete trailing half-line without losing or duplicating it once completed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });

    const r1 = makeRecord({
      id: 'r1',
      executionId: 'e1',
      localDate: '2026-12-18',
      localMonth: month,
      inputTokens: 100,
      outputTokens: 20,
    });
    const r2 = makeRecord({
      id: 'r2',
      executionId: 'e2',
      localDate: '2026-12-18',
      localMonth: month,
      inputTokens: 250,
      outputTokens: 50,
    });
    const r2Json = JSON.stringify(r2);
    const splitAt = Math.floor(r2Json.length / 2);

    fs.writeFileSync(
      file,
      `${JSON.stringify(r1)}\n${r2Json.slice(0, splitAt)}`,
      'utf8',
    );

    const cache: TokenUsageCompletedMonthCache = new Map();
    const partialTable = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(partialTable.get('2026-12-18')?.get('qwen-max')).toMatchObject({
      requests: 1,
      inputTokens: 100,
      outputTokens: 20,
    });
    expect(ledgerMonthDropped(partialTable, month)).toBe(true);

    // Complete the half-line with its newline and append a third row.
    const r3 = makeRecord({
      id: 'r3',
      executionId: 'e3',
      localDate: '2026-12-18',
      localMonth: month,
      inputTokens: 50,
      outputTokens: 10,
    });
    fs.appendFileSync(
      file,
      `${r2Json.slice(splitAt)}\n${JSON.stringify(r3)}\n`,
      'utf8',
    );

    const completedTable = await loadTokenUsageDailyByModel(
      '2026-12-01',
      cache,
    );
    expect(ledgerMonthDropped(completedTable, month)).toBe(false);
    expect(completedTable.get('2026-12-18')?.get('qwen-max')).toMatchObject({
      requests: 3,
      inputTokens: 400,
      outputTokens: 80,
    });
    expect(snapshotTable(completedTable)).toEqual(
      snapshotTable(await loadTokenUsageDailyByModel('2026-12-01')),
    );
  });

  it('falls back to full re-read on truncation, inode replacement, in-place rewrite, or backward mtime', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });

    const row = (id: string, inputTokens: number) =>
      makeRecord({
        id,
        executionId: id,
        localDate: '2026-12-18',
        localMonth: month,
        inputTokens,
        outputTokens: 10,
      });

    fs.writeFileSync(
      file,
      `${JSON.stringify(row('a', 100))}\n${JSON.stringify(row('b', 200))}\n`,
      'utf8',
    );
    const cache: TokenUsageCompletedMonthCache = new Map();
    const initial = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(initial.get('2026-12-18')?.get('qwen-max')?.inputTokens).toBe(300);

    // 1. Truncation to a smaller file -> full re-read.
    fs.writeFileSync(file, `${JSON.stringify(row('c', 50))}\n`, 'utf8');
    const afterTruncate = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(afterTruncate.get('2026-12-18')?.get('qwen-max')?.inputTokens).toBe(
      50,
    );
    expect(
      getTokenUsageExecutionIds(afterTruncate, '2026-12-18', 'qwen-max'),
    ).toEqual(new Set(['c']));

    // 2. Replace inode via temp + rename (larger file, new inode).
    const tmp = `${file}.replacement`;
    fs.writeFileSync(
      tmp,
      `${JSON.stringify(row('d', 400))}\n${JSON.stringify(row('e', 500))}\n`,
      'utf8',
    );
    fs.renameSync(tmp, file);
    const afterRename = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(afterRename.get('2026-12-18')?.get('qwen-max')?.inputTokens).toBe(
      900,
    );
    expect(
      getTokenUsageExecutionIds(afterRename, '2026-12-18', 'qwen-max'),
    ).toEqual(new Set(['d', 'e']));

    // 3. In-place rewrite that grows file on the same inode (anchor mismatch).
    fs.writeFileSync(
      file,
      `${JSON.stringify(row('x', 70))}\n${JSON.stringify(row('y', 80))}\n${JSON.stringify(row('z', 90))}\n`,
      'utf8',
    );
    const afterRewrite = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(afterRewrite.get('2026-12-18')?.get('qwen-max')?.inputTokens).toBe(
      240,
    );
    expect(
      getTokenUsageExecutionIds(afterRewrite, '2026-12-18', 'qwen-max'),
    ).toEqual(new Set(['x', 'y', 'z']));

    // 4. Backward mtime after append -> full re-read.
    const statBefore = fs.statSync(file);
    fs.writeFileSync(
      file,
      `${JSON.stringify(row('m1', 11))}\n${JSON.stringify(row('m2', 22))}\n${JSON.stringify(row('m3', 33))}\n${JSON.stringify(row('m4', 44))}\n`,
      'utf8',
    );
    const pastSec = Math.floor(statBefore.mtimeMs / 1000) - 60;
    await utimes(file, pastSec, pastSec);
    const afterBackwardMtime = await loadTokenUsageDailyByModel(
      '2026-12-01',
      cache,
    );
    expect(
      afterBackwardMtime.get('2026-12-18')?.get('qwen-max')?.inputTokens,
    ).toBe(110);
  });

  it('never leaks out-of-window session or execution evidence when querying a narrower sinceLocalDate on active month', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });

    const earlyIdentified = makeRecord({
      id: 'early-1',
      executionId: 'exec-early',
      sessionId: 'sess-early',
      localDate: '2026-12-02',
      localMonth: month,
      inputTokens: 100,
    });
    const earlyUnidentified = makeRecord({
      id: 'early-2',
      sessionId: 'sess-early-unid',
      localDate: '2026-12-05',
      localMonth: month,
      inputTokens: 50,
    });
    const inWindow = makeRecord({
      id: 'late-1',
      executionId: 'exec-late',
      sessionId: 'sess-late',
      localDate: '2026-12-15',
      localMonth: month,
      inputTokens: 200,
    });
    fs.writeFileSync(
      file,
      [earlyIdentified, earlyUnidentified, inWindow]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    );

    const cache: TokenUsageCompletedMonthCache = new Map();
    // Warm the active-month incremental cache with the full month.
    await loadTokenUsageDailyByModel('2026-12-01', cache);

    // Narrow window query must hit memory cache without leaking earlier days' evidence.
    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const narrowed = await loadTokenUsageDailyByModel('2026-12-15', cache);
    expect(streamSpy).not.toHaveBeenCalled();

    expect([...narrowed.keys()]).toEqual(['2026-12-15']);
    expect(
      getTokenUsageSessionIds(narrowed, '2026-12-02', 'qwen-max'),
    ).toBeUndefined();
    expect(
      getTokenUsageExecutionIds(narrowed, '2026-12-02', 'qwen-max'),
    ).toBeUndefined();
    expect(
      getTokenUsageUnidentifiedSessionIds(narrowed, '2026-12-05', 'qwen-max'),
    ).toBeUndefined();
    expect(getTokenUsageSessionIds(narrowed, '2026-12-15', 'qwen-max')).toEqual(
      new Set(['sess-late']),
    );
    expect(
      getTokenUsageExecutionIds(narrowed, '2026-12-15', 'qwen-max'),
    ).toEqual(new Set(['exec-late']));
    expect(snapshotTable(narrowed)).toEqual(
      snapshotTable(await loadTokenUsageDailyByModel('2026-12-15')),
    );
  });

  it('handles >10,000-row active month mid-month windowing accurately', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });

    const lines: string[] = [];
    for (let i = 0; i < MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS; i++) {
      lines.push(
        JSON.stringify(
          makeRecord({
            id: `old-${i}`,
            executionId: `exec-old-${i}`,
            sessionId: 'sess-old',
            localDate: '2026-12-01',
            localMonth: month,
            inputTokens: 1,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 1,
            apiDurationMs: 1,
          }),
        ),
      );
    }
    lines.push(
      JSON.stringify(
        makeRecord({
          id: 'mid-1',
          executionId: 'exec-mid',
          sessionId: 'sess-mid',
          localDate: '2026-12-15',
          localMonth: month,
          inputTokens: 10,
          outputTokens: 5,
        }),
      ),
    );
    lines.push(
      JSON.stringify(
        makeRecord({
          id: 'latest-1',
          executionId: 'exec-latest',
          sessionId: 'sess-latest',
          localDate: '2026-12-20',
          localMonth: month,
          inputTokens: 20,
          outputTokens: 5,
        }),
      ),
    );
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');

    const cache: TokenUsageCompletedMonthCache = new Map();
    const full = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(isCompleteLedgerExecutionEvidence(full)).toBe(false);

    // Latest day reuses latest-day evidence without re-reading the file.
    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const latestOnly = await loadTokenUsageDailyByModel('2026-12-20', cache);
    expect(streamSpy).not.toHaveBeenCalled();
    expect(isCompleteLedgerExecutionEvidence(latestOnly)).toBe(true);
    expect(
      getTokenUsageExecutionIds(latestOnly, '2026-12-20', 'qwen-max'),
    ).toEqual(new Set(['exec-latest']));

    // Mid-month window falls back and recovers complete evidence for 12-15..12-20.
    const midWindow = await loadTokenUsageDailyByModel('2026-12-15', cache);
    expect(isCompleteLedgerExecutionEvidence(midWindow)).toBe(true);
    expect(
      getTokenUsageExecutionIds(midWindow, '2026-12-15', 'qwen-max'),
    ).toEqual(new Set(['exec-mid']));
    expect(
      getTokenUsageExecutionRecords(midWindow, '2026-12-20', 'qwen-max'),
    ).toHaveLength(1);
    expect(snapshotTable(midWindow)).toEqual(
      snapshotTable(await loadTokenUsageDailyByModel('2026-12-15')),
    );
  });

  it('persists completed-month disk summary and reuses it on cold restart until invalidated', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));

    const completedMonth = '2026-11';
    const file = getTokenUsageFilePath(completedMonth);
    fs.mkdirSync(path.dirname(file), { recursive: true });

    const rows = [
      makeRecord({
        id: 'nov-1',
        executionId: 'e-nov-1',
        sessionId: 's-nov-1',
        localDate: '2026-11-05',
        localMonth: completedMonth,
        model: 'model-a',
        inputTokens: 120,
        outputTokens: 30,
      }),
      makeRecord({
        id: 'nov-2',
        sessionId: 's-nov-unid',
        localDate: '2026-11-28',
        localMonth: completedMonth,
        model: 'model-b',
        inputTokens: 80,
        outputTokens: 20,
      }),
    ];
    fs.writeFileSync(
      file,
      `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );

    const diskCachePath = _getTokenUsageDiskCachePathForTest(
      root,
      completedMonth,
    );
    expect(fs.existsSync(diskCachePath)).toBe(false);

    // First process populates both in-memory cache and on-disk month summary.
    const cache1: TokenUsageCompletedMonthCache = new Map();
    const first = await loadTokenUsageDailyByModel('2026-11-01', cache1);
    expect(fs.existsSync(diskCachePath)).toBe(true);

    // Simulate daemon restart: brand-new empty in-memory cache.
    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const cache2: TokenUsageCompletedMonthCache = new Map();
    const coldRestart = await loadTokenUsageDailyByModel('2026-11-01', cache2);
    expect(streamSpy).not.toHaveBeenCalled();
    expect(snapshotTable(coldRestart)).toEqual(snapshotTable(first));
    expect(ledgerMonthDropped(coldRestart, completedMonth)).toBe(false);

    // streamLedgerMonth still works seamlessly against the hydrated snapshot.
    const streamedIds: string[] = [];
    const partial = await streamLedgerMonth(
      coldRestart,
      completedMonth,
      (row) => {
        streamedIds.push(row.id);
      },
    );
    expect(partial).toBe(false);
    expect(streamedIds).toEqual(['nov-1', 'nov-2']);

    // Timezone mismatch invalidates disk summary and re-scans JSONL.
    const rawCached = JSON.parse(fs.readFileSync(diskCachePath, 'utf8'));
    rawCached.timeZone = 'Pacific/Kiritimati';
    fs.writeFileSync(diskCachePath, JSON.stringify(rawCached), 'utf8');
    streamSpy.mockClear();
    const cache3: TokenUsageCompletedMonthCache = new Map();
    const afterTzChange = await loadTokenUsageDailyByModel(
      '2026-11-01',
      cache3,
    );
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(snapshotTable(afterTzChange)).toEqual(snapshotTable(first));

    // Corrupt disk summary falls back cleanly and rewrites valid cache.
    fs.writeFileSync(diskCachePath, '{not-valid-json', 'utf8');
    streamSpy.mockClear();
    const cache4: TokenUsageCompletedMonthCache = new Map();
    const afterCorrupt = await loadTokenUsageDailyByModel('2026-11-01', cache4);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(snapshotTable(afterCorrupt)).toEqual(snapshotTable(first));

    // Mutating the source JSONL invalidates disk summary on cold restart.
    const extra = makeRecord({
      id: 'nov-3',
      executionId: 'e-nov-3',
      sessionId: 's-nov-3',
      localDate: '2026-11-28',
      localMonth: completedMonth,
      model: 'model-b',
      inputTokens: 50,
      outputTokens: 10,
    });
    fs.appendFileSync(file, `${JSON.stringify(extra)}\n`, 'utf8');
    streamSpy.mockClear();
    const cache5: TokenUsageCompletedMonthCache = new Map();
    const afterAppend = await loadTokenUsageDailyByModel('2026-11-01', cache5);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(afterAppend.get('2026-11-28')?.get('model-b')?.inputTokens).toBe(
      130,
    );

    clearTokenUsageCache(cache5);
    expect(cache5.size).toBe(0);
  });

  it('rejects symlinks, honors QWEN_DISABLE_USAGE_SUMMARY_CACHE, and rejects inconsistent disk summaries fail-closed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));

    const completedMonth = '2026-11';
    const file = getTokenUsageFilePath(completedMonth);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = makeRecord({
      id: 'nov-sec-1',
      executionId: 'e-sec-1',
      localDate: '2026-11-10',
      localMonth: completedMonth,
      inputTokens: 111,
      outputTokens: 22,
    });
    fs.writeFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');

    const diskCachePath = _getTokenUsageDiskCachePathForTest(
      root,
      completedMonth,
    );

    // 1. Opt-out env skips writing and reading disk cache.
    vi.stubEnv('QWEN_DISABLE_USAGE_SUMMARY_CACHE', '1');
    await loadTokenUsageDailyByModel('2026-11-01', new Map());
    expect(fs.existsSync(diskCachePath)).toBe(false);
    vi.stubEnv('QWEN_DISABLE_USAGE_SUMMARY_CACHE', '');

    // 2. Plant a symlink at the disk cache path; loader must neither read nor overwrite the target.
    fs.mkdirSync(path.dirname(diskCachePath), { recursive: true, mode: 0o700 });
    const targetFile = path.join(root, 'sentinel.txt');
    fs.writeFileSync(targetFile, 'untouched', 'utf8');
    fs.symlinkSync(targetFile, diskCachePath);

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const viaSymlink = await loadTokenUsageDailyByModel(
      '2026-11-01',
      new Map(),
    );
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(viaSymlink.get('2026-11-10')?.get('qwen-max')?.inputTokens).toBe(
      111,
    );
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('untouched');
    expect(fs.lstatSync(diskCachePath).isSymbolicLink()).toBe(true);

    // 3. Remove symlink, let valid cache be written, then craft inconsistent payloads.
    fs.unlinkSync(diskCachePath);
    await loadTokenUsageDailyByModel('2026-11-01', new Map());
    expect(fs.lstatSync(diskCachePath).isFile()).toBe(true);
    const validDisk = JSON.parse(fs.readFileSync(diskCachePath, 'utf8'));

    // 3a. Crafted executionRecords entry missing executionId must be rejected.
    const craftedNoExecId = structuredClone(validDisk);
    delete craftedNoExecId.executionRecords[0].executionId;
    fs.writeFileSync(diskCachePath, JSON.stringify(craftedNoExecId), 'utf8');
    streamSpy.mockClear();
    const afterMissingExecId = await loadTokenUsageDailyByModel(
      '2026-11-01',
      new Map(),
    );
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(
      getTokenUsageExecutionIds(afterMissingExecId, '2026-11-10', 'qwen-max'),
    ).toEqual(new Set(['e-sec-1']));

    // 3b. Crafted validCount > budget with incompleteEvidence:false must be rejected.
    const craftedOverBudget = structuredClone(validDisk);
    craftedOverBudget.incompleteEvidence = false;
    craftedOverBudget.validCount = MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS + 1;
    fs.writeFileSync(diskCachePath, JSON.stringify(craftedOverBudget), 'utf8');
    streamSpy.mockClear();
    await loadTokenUsageDailyByModel('2026-11-01', new Map());
    expect(streamSpy).toHaveBeenCalledTimes(1);
  });

  it('re-reads fully when middle bytes beyond head/tail anchors are rewritten at the same size with a trailing half-line', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));

    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });

    const r1 = makeRecord({
      id: 'head-row',
      executionId: 'e-head',
      localDate: '2026-12-18',
      localMonth: month,
      inputTokens: 100,
    });
    const rMidBefore = makeRecord({
      id: 'mid-row',
      executionId: 'e-mid',
      localDate: '2026-12-18',
      localMonth: month,
      inputTokens: 200,
    });
    const rMidAfter = makeRecord({
      id: 'mid-row',
      executionId: 'e-mid',
      localDate: '2026-12-18',
      localMonth: month,
      inputTokens: 900,
    });
    const rTail = makeRecord({
      id: 'tail-row-with-extra-padding-to-exceed-tail-anchor-bytes',
      executionId: 'e-tail',
      localDate: '2026-12-18',
      localMonth: month,
      inputTokens: 300,
    });
    const halfLine = '{"schemaVersion":1,"id":"incomplete';

    const buildContent = (mid: TokenUsageRecord) =>
      `${JSON.stringify(r1)}\n${JSON.stringify(mid)}\n${JSON.stringify(rTail)}\n${halfLine}`;

    const beforeContent = buildContent(rMidBefore);
    const afterContent = buildContent(rMidAfter);
    expect(Buffer.byteLength(afterContent)).toBe(
      Buffer.byteLength(beforeContent),
    );

    fs.writeFileSync(file, beforeContent, 'utf8');
    const cache: TokenUsageCompletedMonthCache = new Map();
    const t1 = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(t1.get('2026-12-18')?.get('qwen-max')?.inputTokens).toBe(600);

    // Rewrite middle record with identical byte length & advance mtime past the
    // file's actual on-disk mtime (not the fixed fake calendar clock).
    fs.writeFileSync(file, afterContent, 'utf8');
    const st = fs.statSync(file);
    const future = new Date(st.mtimeMs + 10_000);
    await utimes(file, future, future);

    const t2 = await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(t2.get('2026-12-18')?.get('qwen-max')?.inputTokens).toBe(1300);
  });

  it('rejects disk summaries whose source size mismatches, or that carry incompleteEvidence+executionRecords, duplicate days, or duplicate models', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));

    const completedMonth = '2026-11';
    const file = getTokenUsageFilePath(completedMonth);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rowA = makeRecord({
      id: 'guard-a',
      executionId: 'e-guard-a',
      sessionId: 's-guard-a',
      localDate: '2026-11-10',
      localMonth: completedMonth,
      model: 'model-a',
      inputTokens: 100,
      outputTokens: 20,
    });
    const rowB = makeRecord({
      id: 'guard-b',
      executionId: 'e-guard-b',
      sessionId: 's-guard-b',
      localDate: '2026-11-11',
      localMonth: completedMonth,
      model: 'model-b',
      inputTokens: 200,
      outputTokens: 40,
    });
    fs.writeFileSync(
      file,
      `${JSON.stringify(rowA)}\n${JSON.stringify(rowB)}\n`,
      'utf8',
    );

    const diskCachePath = _getTokenUsageDiskCachePathForTest(
      root,
      completedMonth,
    );
    // Populate a valid disk summary, then capture it as the tamper baseline.
    await loadTokenUsageDailyByModel('2026-11-01', new Map());
    expect(fs.existsSync(diskCachePath)).toBe(true);
    const validDisk = JSON.parse(fs.readFileSync(diskCachePath, 'utf8'));
    expect(Array.isArray(validDisk.executionRecords)).toBe(true);
    expect(validDisk.days).toHaveLength(2);

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    // A rejected summary forces a full ledger re-read (1 stream) and must still
    // return the true totals; an accepted tampered summary would read 0 streams.
    const expectRejected = async (crafted: unknown) => {
      fs.writeFileSync(diskCachePath, JSON.stringify(crafted), 'utf8');
      streamSpy.mockClear();
      const table = await loadTokenUsageDailyByModel('2026-11-01', new Map());
      expect(streamSpy).toHaveBeenCalledTimes(1);
      expect(table.get('2026-11-10')?.get('model-a')?.inputTokens).toBe(100);
      expect(table.get('2026-11-11')?.get('model-b')?.inputTokens).toBe(200);
    };

    // S3: recorded source size differs from the actual ledger size while mtime
    // is unchanged (only the summary JSON is edited, the ledger is untouched),
    // so the size guard — not the mtime guard — must reject it.
    const sizeTampered = structuredClone(validDisk);
    sizeTampered.size = validDisk.size + 4096;
    await expectRejected(sizeTampered);

    // incompleteEvidence must not carry executionRecords (mutual exclusion).
    const incompleteWithExec = structuredClone(validDisk);
    incompleteWithExec.incompleteEvidence = true;
    await expectRejected(incompleteWithExec);

    // Duplicate day entries must be rejected.
    const duplicateDay = structuredClone(validDisk);
    duplicateDay.days.push(structuredClone(duplicateDay.days[0]));
    await expectRejected(duplicateDay);

    // Duplicate models within a single day must be rejected.
    const duplicateModel = structuredClone(validDisk);
    duplicateModel.days[0].models.push(
      structuredClone(duplicateModel.days[0].models[0]),
    );
    await expectRejected(duplicateModel);

    // Date coherence: every latestDayRecords entry must carry latestDay.
    expect(validDisk.latestDay).toBe('2026-11-11');
    expect(validDisk.latestDayRecords).toHaveLength(1);
    const latestDayMismatch = structuredClone(validDisk);
    latestDayMismatch.latestDayRecords[0].localDate = '2026-11-10';
    await expectRejected(latestDayMismatch);

    // Date coherence: executionRecords must fall within the summary month.
    const execOutOfMonth = structuredClone(validDisk);
    execOutOfMonth.executionRecords[0].localDate = '2026-12-10';
    await expectRejected(execOutOfMonth);

    // Date coherence: an out-of-month day must be rejected even when
    // latestDay/latestDayRecords are forged to match it.
    const forgedForeignDay = structuredClone(validDisk);
    forgedForeignDay.days = [structuredClone(validDisk.days[0])];
    forgedForeignDay.days[0].day = '2027-01-10';
    forgedForeignDay.days[0].models[0].totals.inputTokens = 999;
    forgedForeignDay.latestDay = '2027-01-10';
    forgedForeignDay.latestDayRecords = [
      {
        ...structuredClone(validDisk.latestDayRecords[0]),
        localDate: '2027-01-10',
        localMonth: '2027-01',
      },
    ];
    await expectRejected(forgedForeignDay);

    // Date coherence: an extra out-of-month day with latestDay unchanged.
    const extraForeignDay = structuredClone(validDisk);
    const foreignDay = structuredClone(validDisk.days[0]);
    foreignDay.day = '2027-02-10';
    foreignDay.models[0].totals.inputTokens = 777;
    extraForeignDay.days.push(foreignDay);
    await expectRejected(extraForeignDay);

    // Date coherence: latestDay itself must stay within the summary month
    // even when every days[] entry is in-month and its evidence matches.
    const forgedLatestDay = structuredClone(validDisk);
    forgedLatestDay.latestDay = '2027-01-10';
    forgedLatestDay.latestDayRecords = [
      {
        ...structuredClone(validDisk.latestDayRecords[0]),
        localDate: '2027-01-10',
        localMonth: '2027-01',
      },
    ];
    await expectRejected(forgedLatestDay);

    // The untampered summary is still accepted with zero ledger streams.
    fs.writeFileSync(diskCachePath, JSON.stringify(validDisk), 'utf8');
    streamSpy.mockClear();
    const benign = await loadTokenUsageDailyByModel('2026-11-01', new Map());
    expect(streamSpy).not.toHaveBeenCalled();
    expect(benign.get('2026-11-10')?.get('model-a')?.inputTokens).toBe(100);
    expect(benign.get('2026-11-11')?.get('model-b')?.inputTokens).toBe(200);
  });

  it('logs a debug trace when the completed-month disk cache fails for a non-ENOENT reason', async () => {
    if (process.platform === 'win32') return;
    vi.useRealTimers();
    const completedMonth = '2026-11';
    const file = getTokenUsageFilePath(completedMonth);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = makeRecord({
      id: 'nov-dbg',
      executionId: 'e-dbg',
      localDate: '2026-11-10',
      localMonth: completedMonth,
      inputTokens: 100,
      outputTokens: 20,
    });
    fs.writeFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');

    // A group-writable cache dir makes resolveSafeDiskCacheDir throw a
    // persistent non-ENOENT error on every cold read.
    const monthsDir = path.join(root, 'cache', 'token-usage-months');
    fs.mkdirSync(monthsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(monthsDir, 0o777);

    const sessionId = 'ledger-cache-read-test';
    vi.stubEnv('QWEN_DEBUG_LOG_FILE', '1');
    setDebugLogSession({ getSessionId: () => sessionId });

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const table = await loadTokenUsageDailyByModel('2026-11-01', new Map());
    // The fallback full scan still returns the true totals.
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(table.get('2026-11-10')?.get('qwen-max')?.inputTokens).toBe(100);

    await vi.waitFor(async () => {
      const log = await readFile(Storage.getDebugLogPath(sessionId), 'utf8');
      expect(log).toContain(
        `Failed to read completed-month token-usage cache for ${completedMonth}`,
      );
    });
  });
});
