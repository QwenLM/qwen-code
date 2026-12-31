/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_USAGE_SUMMARY_CACHE_LIMITS,
  getUsageSummaryCachePath,
  loadPersistedUsageHistoryCached,
  readPersistedUsageSummaryCache,
  resetPersistedUsageHistoryCacheForTesting,
  setUsageSummaryCacheLimitsForTest,
  writePersistedUsageSummaryCache,
  type PersistedUsageSummaryCacheEntry,
} from './usage-summary-cache.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

function makeRecord(sessionId: string): UsageSummaryRecord {
  return {
    version: 1,
    sessionId,
    timestamp: 1_700_000_000_000,
    startTime: 1_700_000_000_000,
    project: '/repo',
    durationMs: 100,
    totalLatencyMs: 50,
    models: {
      'qwen-max': {
        requests: 1,
        inputTokens: 100,
        outputTokens: 20,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 120,
        totalLatencyMs: 50,
      },
    },
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
  };
}

describe('usage-summary-cache sidecarStamp and history limits', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'usage-summary-sidecar-'));
    file = path.join(root, 'projects', 'p', 'chats', 's1.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setUsageSummaryCacheLimitsForTest();
    resetPersistedUsageHistoryCacheForTesting();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('round-trips a summarized entry carrying sidecarStamp and skips zero-inode sidecar stamps', async () => {
    const validEntry: PersistedUsageSummaryCacheEntry = {
      size: 512,
      mtimeMs: 1_700_000_000_000,
      nativeMtimeSecs: 1_700_000_000,
      nativeMtimeNanos: 123_000_000,
      dev: '10',
      ino: '20',
      ctime: '1700000000123000000',
      sidecarStamp: {
        size: 128,
        dev: '10',
        ino: '21',
        mtimeSecs: 1_700_000_001,
        mtimeNanos: 456_000_000,
        mtimeMs: 1_700_000_001_456,
        ctimeNs: '1700000001456000000',
      },
      projectKey: 's1\0/repo',
      lastAccessedAt: 1_700_000_002_000,
      summarized: {
        sessionId: 's1',
        projectKey: 's1\0/repo',
        record: makeRecord('s1'),
      },
    };
    const zeroInoFile = path.join(root, 'projects', 'p', 'chats', 's2.jsonl');
    const zeroInoEntry: PersistedUsageSummaryCacheEntry = {
      ...validEntry,
      sidecarStamp: {
        ...validEntry.sidecarStamp!,
        ino: '0',
      },
    };

    expect(
      await writePersistedUsageSummaryCache(
        root,
        new Map([
          [file, validEntry],
          [zeroInoFile, zeroInoEntry],
        ]),
        { force: true },
      ),
    ).toBe(true);

    const loaded = await readPersistedUsageSummaryCache(root);
    expect(loaded.size).toBe(1);
    expect(loaded.get(file)?.sidecarStamp).toEqual(validEntry.sidecarStamp);
    expect(loaded.has(zeroInoFile)).toBe(false);
  });

  it('rejects malformed sidecarStamp entries fail-closed on read', async () => {
    const validEntry: PersistedUsageSummaryCacheEntry = {
      size: 512,
      mtimeMs: 1_700_000_000_000,
      nativeMtimeSecs: 1_700_000_000,
      nativeMtimeNanos: 0,
      dev: '10',
      ino: '20',
      sidecarStamp: {
        size: 128,
        dev: '10',
        ino: '21',
        mtimeSecs: 1_700_000_001,
        mtimeNanos: 0,
        mtimeMs: 1_700_000_001_000,
      },
      projectKey: 's1\0/repo',
      lastAccessedAt: 1_700_000_002_000,
      summarized: {
        sessionId: 's1',
        projectKey: 's1\0/repo',
        record: makeRecord('s1'),
      },
    };
    expect(
      await writePersistedUsageSummaryCache(
        root,
        new Map([[file, validEntry]]),
        {
          force: true,
        },
      ),
    ).toBe(true);

    // Tamper the cached line with an unknown key inside sidecarStamp and
    // re-sign the payload digest so schema validation (not checksum) rejects it.
    const cachePath = getUsageSummaryCachePath(root);
    const raw = fs.readFileSync(cachePath, 'utf8');
    const newlineIdx = raw.indexOf('\n');
    const payload = raw.slice(newlineIdx + 1);
    const [hdr, entryLine] = payload.split('\n');
    const tuple = JSON.parse(entryLine!) as [string, Record<string, unknown>];
    (tuple[1]['sidecarStamp'] as Record<string, unknown>)['extra'] = true;
    const tamperedPayload = `${hdr}\n${JSON.stringify(tuple)}`;
    const { createHash } = await import('node:crypto');
    const digest = createHash('sha256').update(tamperedPayload).digest('hex');
    fs.writeFileSync(cachePath, `${digest}\n${tamperedPayload}`, {
      mode: 0o600,
    });

    const loaded = await readPersistedUsageSummaryCache(root);
    expect(loaded.size).toBe(0);
  });

  it('defaults persisted history budgets above the legacy 64 MiB / 10k summary limits', () => {
    expect(DEFAULT_USAGE_SUMMARY_CACHE_LIMITS.historyMaxEntries).toBe(50_000);
    expect(DEFAULT_USAGE_SUMMARY_CACHE_LIMITS.historyMaxBytes).toBe(
      256 * 1024 * 1024,
    );
    expect(DEFAULT_USAGE_SUMMARY_CACHE_LIMITS.historyMaxBytes).toBeGreaterThan(
      64 * 1024 * 1024,
    );
  });

  it('retains persisted usage_record.jsonl incremental cache up to the dedicated history byte/entry budget', async () => {
    const ledger = path.join(root, 'usage_record.jsonl');
    const rows = Array.from({ length: 5 }, (_, i) =>
      JSON.stringify(makeRecord(`hist-${i}`)),
    ).join('\n');
    fs.writeFileSync(ledger, `${rows}\n`, 'utf8');

    // Keep historyMaxEntries at default (50_000) while lowering historyMaxBytes
    // just above file size, then just below file size, to verify the dedicated
    // history budget governs caching independently of the 64 MiB summary cap.
    const fileBytes = fs.statSync(ledger).size;
    setUsageSummaryCacheLimitsForTest({ historyMaxBytes: fileBytes + 1024 });
    const first = await loadPersistedUsageHistoryCached(ledger, () => true);
    const second = await loadPersistedUsageHistoryCached(ledger, () => true);
    expect(second).toBe(first);

    resetPersistedUsageHistoryCacheForTesting();
    // `totalContentBytes` sums trimmed line bytes (excluding trailing newlines),
    // so half the file size is guaranteed to fall below the resident cap.
    setUsageSummaryCacheLimitsForTest({
      historyMaxBytes: Math.floor(fileBytes / 2),
    });
    const uncachedFirst = await loadPersistedUsageHistoryCached(
      ledger,
      () => true,
    );
    const uncachedSecond = await loadPersistedUsageHistoryCached(
      ledger,
      () => true,
    );
    expect(uncachedSecond).not.toBe(uncachedFirst);
  });
});
