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
});
