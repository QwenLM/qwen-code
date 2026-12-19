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
import {
  getTokenUsageFilePath,
  loadTokenUsageDailyByModel,
  type TokenUsageCompletedMonthCache,
  type TokenUsageRecord,
} from './tokenUsageService.js';
import * as ledgerCache from './token-usage-ledger-cache.js';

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

describe('token-usage-ledger-cache active-state invalidation', () => {
  let root: string;
  let origRuntimeDir: string | undefined;
  let origQwenHome: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-token-ledger-inval-'));
    origRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    origQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_RUNTIME_DIR'] = root;
    process.env['QWEN_HOME'] = root;
    Storage.setRuntimeBaseDir(root);
    // Keep JS streaming deterministic so createReadStream spies see exact ranges.
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', String(Number.MAX_SAFE_INTEGER));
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

  it('forces a full re-scan with correct day buckets when the local timezone changes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));
    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rowA = makeRecord({
      id: 'a',
      executionId: 'e-a',
      localDate: '2026-12-10',
      localMonth: month,
      inputTokens: 100,
    });
    const rowB = makeRecord({
      id: 'b',
      executionId: 'e-b',
      localDate: '2026-12-15',
      localMonth: month,
      inputTokens: 200,
    });
    fs.writeFileSync(
      file,
      `${JSON.stringify(rowA)}\n${JSON.stringify(rowB)}\n`,
      'utf8',
    );

    const cache: TokenUsageCompletedMonthCache = new Map();
    await loadTokenUsageDailyByModel('2026-12-01', cache);

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    vi.spyOn(ledgerCache, 'getCurrentLocalTimeZone').mockReturnValue(
      'Pacific/Kiritimati',
    );
    const changed = await loadTokenUsageDailyByModel('2026-12-01', cache);
    // The tz guard must invalidate the active entry and re-read from byte 0.
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect((streamSpy.mock.calls[0]?.[1] as { start?: number }).start).toBe(0);

    const fresh = await loadTokenUsageDailyByModel('2026-12-01');
    expect([...changed.keys()].sort()).toEqual([...fresh.keys()].sort());
    for (const [day, models] of fresh) {
      for (const [model, totals] of models) {
        expect(changed.get(day)?.get(model)).toEqual(totals);
      }
    }
  });

  it('drops the active-month entry and switches to the completed-month path at month rollover', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));
    const month = '2026-12';
    const file = getTokenUsageFilePath(month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      `${JSON.stringify(
        makeRecord({
          id: 'dec',
          executionId: 'e-dec',
          localDate: '2026-12-10',
          localMonth: month,
        }),
      )}\n`,
      'utf8',
    );

    const cache: TokenUsageCompletedMonthCache = new Map();
    await loadTokenUsageDailyByModel('2026-12-01', cache);
    expect(ledgerCache.getActiveMonthCache(cache).has(file)).toBe(true);

    // Advance past month end: 2026-12 is now a completed month.
    vi.setSystemTime(new Date(2027, 0, 2, 10, 0, 0));
    await loadTokenUsageDailyByModel('2026-12-01', cache);

    expect(ledgerCache.getActiveMonthCache(cache).has(file)).toBe(false);
    expect(cache.has(file)).toBe(true);
    expect(
      fs.existsSync(
        ledgerCache._getTokenUsageDiskCachePathForTest(root, month),
      ),
    ).toBe(true);
  });

  it('rejects malformed same-month calendar dates in days, executionRecords, latestDay, and orphan latestDayRecords', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));
    const completedMonth = '2026-11';
    const file = getTokenUsageFilePath(completedMonth);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rowA = makeRecord({
      id: 'cal-a',
      executionId: 'e-cal-a',
      sessionId: 's-cal-a',
      localDate: '2026-11-10',
      localMonth: completedMonth,
      model: 'model-a',
      inputTokens: 100,
      outputTokens: 20,
    });
    const rowB = makeRecord({
      id: 'cal-b',
      executionId: 'e-cal-b',
      sessionId: 's-cal-b',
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

    const diskCachePath = ledgerCache._getTokenUsageDiskCachePathForTest(
      root,
      completedMonth,
    );
    await loadTokenUsageDailyByModel('2026-11-01', new Map());
    const validDisk = JSON.parse(fs.readFileSync(diskCachePath, 'utf8'));

    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const expectRejected = async (crafted: unknown, forgedDayKey?: string) => {
      fs.writeFileSync(diskCachePath, JSON.stringify(crafted), 'utf8');
      streamSpy.mockClear();
      const table = await loadTokenUsageDailyByModel('2026-11-01', new Map());
      expect(streamSpy).toHaveBeenCalledTimes(1);
      expect(table.get('2026-11-10')?.get('model-a')?.inputTokens).toBe(100);
      expect(table.get('2026-11-11')?.get('model-b')?.inputTokens).toBe(200);
      if (forgedDayKey !== undefined) {
        expect(table.has(forgedDayKey)).toBe(false);
      }
    };

    // Malformed same-month days[].day strings must all be rejected.
    for (const badDay of [
      '2026-11-99',
      '2026-11-',
      '2026-11-00',
      '2026-11-31',
    ]) {
      const crafted = structuredClone(validDisk);
      crafted.days[0].day = badDay;
      crafted.days[0].models[0].totals.inputTokens = 996;
      await expectRejected(crafted, badDay);
    }

    // Malformed same-month latestDay with matching latestDayRecords.
    const badLatest = structuredClone(validDisk);
    badLatest.latestDay = '2026-11-99';
    badLatest.latestDayRecords = [
      {
        ...structuredClone(validDisk.latestDayRecords[0]),
        localDate: '2026-11-99',
      },
    ];
    await expectRejected(badLatest);

    // Bare month string for latestDay with latestDayRecords omitted.
    const bareMonthLatest = structuredClone(validDisk);
    bareMonthLatest.latestDay = '2026-11';
    delete bareMonthLatest.latestDayRecords;
    await expectRejected(bareMonthLatest);

    // Malformed same-month localDate inside executionRecords.
    const badExecDate = structuredClone(validDisk);
    badExecDate.executionRecords[0].localDate = '2026-11-99';
    await expectRejected(badExecDate);

    // Orphan latestDayRecords without latestDay.
    const orphanLatestRecords = structuredClone(validDisk);
    delete orphanLatestRecords.latestDay;
    orphanLatestRecords.latestDayRecords = [];
    await expectRejected(orphanLatestRecords);

    // Untampered baseline still hits the disk summary with zero ledger streams.
    fs.writeFileSync(diskCachePath, JSON.stringify(validDisk), 'utf8');
    streamSpy.mockClear();
    const benign = await loadTokenUsageDailyByModel('2026-11-01', new Map());
    expect(streamSpy).not.toHaveBeenCalled();
    expect(benign.get('2026-11-10')?.get('model-a')?.inputTokens).toBe(100);
    expect(benign.get('2026-11-11')?.get('model-b')?.inputTokens).toBe(200);
  });

  it('enforces leap-year calendar bounds (accepts 2024-02-29, rejects 2026-02-29)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));

    // Leap year: 2024-02-29 is valid and must hit the disk cache with 0 streams.
    const leapMonth = '2024-02';
    const leapFile = getTokenUsageFilePath(leapMonth);
    fs.mkdirSync(path.dirname(leapFile), { recursive: true });
    fs.writeFileSync(
      leapFile,
      `${JSON.stringify(
        makeRecord({
          id: 'leap-1',
          executionId: 'e-leap-1',
          localDate: '2024-02-29',
          localMonth: leapMonth,
          inputTokens: 123,
        }),
      )}\n`,
      'utf8',
    );
    await loadTokenUsageDailyByModel('2024-02-01', new Map());
    const streamSpy = vi.spyOn(fs, 'createReadStream');
    const leapHit = await loadTokenUsageDailyByModel('2024-02-01', new Map());
    expect(streamSpy).not.toHaveBeenCalled();
    expect(leapHit.get('2024-02-29')?.get('qwen-max')?.inputTokens).toBe(123);

    // Non-leap year: forged 2026-02-29 must be rejected and fall back to full scan.
    const nonLeapMonth = '2026-02';
    const nonLeapFile = getTokenUsageFilePath(nonLeapMonth);
    fs.writeFileSync(
      nonLeapFile,
      `${JSON.stringify(
        makeRecord({
          id: 'nonleap-1',
          executionId: 'e-nonleap-1',
          localDate: '2026-02-28',
          localMonth: nonLeapMonth,
          inputTokens: 456,
        }),
      )}\n`,
      'utf8',
    );
    streamSpy.mockClear();
    await loadTokenUsageDailyByModel('2026-02-01', new Map());
    const nonLeapCache = ledgerCache._getTokenUsageDiskCachePathForTest(
      root,
      nonLeapMonth,
    );
    const nonLeapDisk = JSON.parse(fs.readFileSync(nonLeapCache, 'utf8'));
    nonLeapDisk.days[0].day = '2026-02-29';
    nonLeapDisk.days[0].models[0].totals.inputTokens = 999;
    fs.writeFileSync(nonLeapCache, JSON.stringify(nonLeapDisk), 'utf8');

    streamSpy.mockClear();
    const res = await loadTokenUsageDailyByModel('2026-02-01', new Map());
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(res.has('2026-02-29')).toBe(false);
    expect(res.get('2026-02-28')?.get('qwen-max')?.inputTokens).toBe(456);
  });
});
