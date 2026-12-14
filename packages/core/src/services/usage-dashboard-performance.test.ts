/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { resolveSessionScanner } from './session-scanner.js';
import {
  computeExcludedRequestIdsKey,
  resetUsageScannerForTesting,
} from './usage-scanner.js';
import {
  getUsageSummaryCachePath,
  readPersistedUsageSummaryCache,
  writePersistedUsageSummaryCache,
  type PersistedUsageSummaryCacheEntry,
} from './usage-summary-cache.js';
import {
  _flushPendingUsageSummaryCacheWritesForTest,
  _resetReplayCacheForTest,
  deduplicateIdentifiedRootHistory,
  hasValidIdentifiedConsumption,
  identifiedConsumptionKey,
  loadUsageHistoryWithLive,
  type UsageSummaryRecord,
} from './usageHistoryService.js';
import {
  _resetDashboardCompletedMonthCacheForTest,
  buildUsageDashboard,
  loadUsageDashboardSources,
} from './usage-dashboard-service.js';
import {
  getTokenUsageFilePath,
  type TokenUsageRecord,
} from './tokenUsageService.js';

const native = Boolean(resolveSessionScanner());

function makeRunRecord(
  overrides: Partial<UsageSummaryRecord> = {},
): UsageSummaryRecord {
  return {
    version: 1,
    sessionId: 'sess-1',
    timestamp: Date.parse('2026-12-10T10:00:00.000Z'),
    startTime: Date.parse('2026-12-10T09:00:00.000Z'),
    project: '/proj',
    durationMs: 3_600_000,
    totalLatencyMs: 500,
    models: {
      'qwen-max': {
        requests: 2,
        inputTokens: 100,
        outputTokens: 20,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 120,
        totalLatencyMs: 500,
      },
    },
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
    runScoped: true,
    requestExecutionIds: ['req-1', 'req-2'],
    successfulRequestExecutionIds: ['req-1', 'req-2'],
    ...overrides,
  };
}

describe('usage dashboard performance & compact cache', () => {
  let root: string;
  let chatsDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'usage-perf-'));
    vi.stubEnv('QWEN_HOME', root);
    vi.stubEnv('QWEN_RUNTIME_DIR', root);
    chatsDir = path.join(new Storage('/proj', root).getProjectDir(), 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    vi.stubEnv('QWEN_USAGE_REPLAY_MIN_FILES', '0');
    vi.stubEnv('QWEN_USAGE_REPLAY_MIN_BYTES', '0');
    vi.stubEnv('QWEN_USAGE_DISCOVERY_MIN_DIRS', '0');
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', '0');
  });

  afterEach(async () => {
    await _flushPendingUsageSummaryCacheWritesForTest();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetUsageScannerForTesting();
    _resetReplayCacheForTest();
    _resetDashboardCompletedMonthCacheForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('hashes excludedRequestIdsKey deterministically without delimiter ambiguity', () => {
    expect(computeExcludedRequestIdsKey(undefined)).toBeUndefined();
    const emptyKey = computeExcludedRequestIdsKey(new Set());
    expect(emptyKey).toMatch(/^sha256:[0-9a-f]{64}$/);

    const a = computeExcludedRequestIdsKey(new Set(['b', 'a']));
    const b = computeExcludedRequestIdsKey(new Set(['a', 'b']));
    expect(a).toBe(b);
    expect(a).not.toBe(emptyKey);

    // Length-prefixed encoding distinguishes delimiter collisions.
    const c1 = computeExcludedRequestIdsKey(new Set(['a\nb', 'c']));
    const c2 = computeExcludedRequestIdsKey(new Set(['a', 'b\nc']));
    expect(c1).not.toBe(c2);
  });

  it('validates identified consumption consistently with identifiedConsumptionKey and deduplicates identical copies', () => {
    const valid = makeRunRecord();
    expect(hasValidIdentifiedConsumption(valid)).toBe(true);
    expect(identifiedConsumptionKey(valid)).toBeDefined();

    const dupIds = makeRunRecord({ requestExecutionIds: ['req-1', 'req-1'] });
    expect(hasValidIdentifiedConsumption(dupIds)).toBe(false);
    expect(identifiedConsumptionKey(dupIds)).toBeUndefined();

    const mismatchCount = makeRunRecord({ requestExecutionIds: ['req-1'] });
    expect(hasValidIdentifiedConsumption(mismatchCount)).toBe(false);
    expect(identifiedConsumptionKey(mismatchCount)).toBeUndefined();

    const supplement = makeRunRecord({ transcriptSupplement: true });
    expect(hasValidIdentifiedConsumption(supplement)).toBe(false);
    expect(identifiedConsumptionKey(supplement)).toBeUndefined();

    // Singleton records and duplicate pairs reduce identically.
    const copy = makeRunRecord({
      requestExecutionIds: ['req-2', 'req-1'],
      transcriptRebuild: true,
      runScoped: undefined,
    });
    const singleton = makeRunRecord({
      sessionId: 'sess-solo',
      requestExecutionIds: ['solo-1', 'solo-2'],
    });
    const history = [valid, copy, singleton];
    deduplicateIdentifiedRootHistory([history]);
    expect(history).toHaveLength(2);
    expect(history.map((r) => r.sessionId).sort()).toEqual([
      'sess-1',
      'sess-solo',
    ]);
  });

  it.skipIf(!native)(
    'persists afterMs + excludedRequestIdsKey entries compactly as rawRustData and lazily hydrates supplements on cold read',
    async () => {
      const file = path.join(chatsDir, 'sess-after.jsonl');
      const runEndMs = Date.parse('2026-12-10T10:00:00.000Z');
      const afterMs1 = Date.parse('2026-12-10T10:05:00.000Z');
      const afterMs2 = Date.parse('2026-12-10T10:10:00.000Z');
      const makeEvent = (id: string, ts: string, tokens: number) =>
        JSON.stringify({
          sessionId: 'sess-after',
          cwd: '/proj',
          timestamp: ts,
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': ts,
              execution_id: id,
              model: 'qwen-max',
              duration_ms: 10,
              input_token_count: tokens,
              output_token_count: 1,
              total_token_count: tokens + 1,
              cached_content_token_count: 0,
              thoughts_token_count: 0,
            },
          },
        });
      fs.writeFileSync(
        file,
        [
          JSON.stringify({
            sessionId: 'sess-after',
            cwd: '/proj',
            timestamp: '2026-12-10T09:00:00.000Z',
            type: 'user',
          }),
          makeEvent('run-exec-1', '2026-12-10T09:30:00.000Z', 50),
          // Post-run event whose ID is already owned by the persisted run (must be excluded).
          makeEvent('run-exec-2', new Date(afterMs1).toISOString(), 70),
          // Independent post-run event (must survive as a supplement).
          makeEvent('post-exec-3', new Date(afterMs2).toISOString(), 90),
        ].join('\n') + '\n',
      );
      const persisted = [
        makeRunRecord({
          sessionId: 'sess-after',
          timestamp: runEndMs,
          startTime: Date.parse('2026-12-10T09:00:00.000Z'),
          requestExecutionIds: ['run-exec-0', 'run-exec-2'],
          successfulRequestExecutionIds: ['run-exec-0', 'run-exec-2'],
        }),
      ];

      const first = await loadUsageHistoryWithLive({
        qwenHomeDir: root,
        persistedRecords: persisted,
        includePersistedRecords: true,
        hasPersistedHistory: true,
        readAt: Date.parse('2026-12-10T11:00:00.000Z'),
        sinceMs: 0,
        omitUnneededExecutionIds: true,
      });
      const firstSupps = first.filter((r) => r.transcriptSupplement === true);
      expect(firstSupps).toHaveLength(1);
      expect(firstSupps[0]!.models['qwen-max']!.totalTokens).toBe(91);

      // Verify on-disk snapshot is compact (rawRustData + sha256 key, no expanded summarized).
      const rawDisk = fs.readFileSync(getUsageSummaryCachePath(root), 'utf8');
      const entryLine = rawDisk
        .split('\n')
        .slice(2)
        .find((l) => l.includes('sess-after.jsonl'));
      expect(entryLine).toBeDefined();
      const [, diskObj] = JSON.parse(entryLine!) as [
        string,
        Record<string, unknown>,
      ];
      expect(diskObj['rawRustData']).toBeDefined();
      expect(diskObj['summarized']).toBeUndefined();
      expect(String(diskObj['excludedRequestIdsKey'])).toMatch(
        /^sha256:[0-9a-f]{64}$/,
      );

      // Cold start reads the compact entry lazily and produces identical supplements.
      const diskMap = await readPersistedUsageSummaryCache(root);
      const diskEntry = diskMap.get(file);
      expect(diskEntry?.rawRustData).toBeDefined();
      expect(diskEntry?.summarized).toBeUndefined();

      _resetReplayCacheForTest();
      const second = await loadUsageHistoryWithLive({
        qwenHomeDir: root,
        persistedRecords: persisted,
        includePersistedRecords: true,
        hasPersistedHistory: true,
        readAt: Date.parse('2026-12-10T11:00:00.000Z'),
        sinceMs: 0,
        omitUnneededExecutionIds: true,
      });
      const secondSupps = second.filter((r) => r.transcriptSupplement === true);
      expect(secondSupps).toHaveLength(1);
      expect(secondSupps[0]!.models['qwen-max']!.totalTokens).toBe(91);
    },
  );

  it('migrates legacy raw-JSON excludedRequestIdsKey in v2 disk cache without invalidating cached entries', async () => {
    const file = path.join(chatsDir, 'sess-legacy.jsonl');
    fs.writeFileSync(
      file,
      JSON.stringify({
        sessionId: 'sess-legacy',
        cwd: '/proj',
        timestamp: '2026-12-10T09:00:00.000Z',
        type: 'user',
      }) + '\n',
    );
    const st = fs.statSync(file, { bigint: true });
    const legacyKey = JSON.stringify(['exec-a', 'exec-b']);
    const legacyEntry: PersistedUsageSummaryCacheEntry = {
      size: Number(st.size),
      mtimeMs: Number(st.mtimeNs) / 1_000_000,
      nativeMtimeSecs: Number(st.mtimeNs / 1_000_000_000n),
      nativeMtimeNanos: Number(st.mtimeNs % 1_000_000_000n),
      dev: String(st.dev),
      ino: String(st.ino),
      projectKey: 'sess-legacy\0/proj',
      afterMs: Date.parse('2026-12-10T10:00:00.000Z'),
      excludedRequestIdsKey: legacyKey,
      lastAccessedAt: Date.now(),
      summarized: {
        sessionId: 'sess-legacy',
        projectKey: 'sess-legacy\0/proj',
        afterMs: Date.parse('2026-12-10T10:00:00.000Z'),
        excludedRequestIdsKey: legacyKey,
        record: null,
      },
    };
    expect(
      await writePersistedUsageSummaryCache(
        root,
        new Map([[file, legacyEntry]]),
        { force: true },
      ),
    ).toBe(true);

    const loaded = await readPersistedUsageSummaryCache(root);
    const migrated = loaded.get(file);
    const expectedDigest = computeExcludedRequestIdsKey(
      new Set(['exec-b', 'exec-a']),
    );
    expect(migrated?.excludedRequestIdsKey).toBe(expectedDigest);
    expect(migrated?.summarized?.excludedRequestIdsKey).toBe(expectedDigest);
  });

  it.skipIf(!native)(
    'flushes persistCacheInBackground writes asynchronously without blocking loadUsageHistoryWithLive',
    async () => {
      const file = path.join(chatsDir, 'sess-bg.jsonl');
      fs.writeFileSync(
        file,
        [
          JSON.stringify({
            sessionId: 'sess-bg',
            cwd: '/proj',
            timestamp: '2026-12-10T09:00:00.000Z',
            type: 'user',
          }),
          JSON.stringify({
            sessionId: 'sess-bg',
            cwd: '/proj',
            timestamp: '2026-12-10T09:05:00.000Z',
            type: 'system',
            subtype: 'ui_telemetry',
            systemPayload: {
              uiEvent: {
                'event.name': 'qwen-code.api_response',
                'event.timestamp': '2026-12-10T09:05:00.000Z',
                execution_id: 'bg-1',
                model: 'qwen-max',
                duration_ms: 10,
                input_token_count: 100,
                output_token_count: 10,
                total_token_count: 110,
                cached_content_token_count: 0,
                thoughts_token_count: 0,
              },
            },
          }),
        ].join('\n') + '\n',
      );
      const origRename = fs.promises.rename.bind(fs.promises);
      let releaseRename: () => void = () => {};
      const renameGate = new Promise<void>((resolve) => {
        releaseRename = resolve;
      });
      let renameEntered = false;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === getUsageSummaryCachePath(root)) {
          renameEntered = true;
          await renameGate;
        }
        return origRename(src, dst);
      });

      const recs = await loadUsageHistoryWithLive({
        qwenHomeDir: root,
        sinceMs: 0,
        omitUnneededExecutionIds: true,
        persistCacheInBackground: true,
      });
      expect(recs).toHaveLength(1);
      expect(recs[0]!.models['qwen-max']!.totalTokens).toBe(110);
      // Caller returned before the gated background rename completed.
      expect(fs.existsSync(getUsageSummaryCachePath(root))).toBe(false);

      releaseRename();
      await _flushPendingUsageSummaryCacheWritesForTest();
      expect(renameEntered).toBe(true);
      expect(fs.existsSync(getUsageSummaryCachePath(root))).toBe(true);
    },
  );

  it('skips per-record transcript stats on single-root loadUsageDashboardSources and reuses completed-month ledger cache', async () => {
    // Force JS ledger reads so fs.createReadStream directly observes both the
    // cold read (count === 1) and the cached hit (count === 0).
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', String(Number.MAX_SAFE_INTEGER));
    const now = new Date();
    const prevMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 15);
    const prevMonth = `${prevMonthDate.getFullYear()}-${String(prevMonthDate.getMonth() + 1).padStart(2, '0')}`;
    const prevDay = `${prevMonth}-15`;
    const ledgerPath = getTokenUsageFilePath(prevMonth);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const ledgerRow: TokenUsageRecord = {
      schemaVersion: 1,
      id: 'row-1',
      timestamp: prevMonthDate.toISOString(),
      localDate: prevDay,
      localMonth: prevMonth,
      sessionId: 'sess-ledger',
      model: 'qwen-max',
      authType: 'qwen-oauth',
      source: 'main',
      inputTokens: 500,
      outputTokens: 50,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 550,
      apiDurationMs: 100,
    };
    fs.writeFileSync(ledgerPath, JSON.stringify(ledgerRow) + '\n');

    // Seed usage_record.jsonl with a persisted record whose transcript does not exist.
    fs.writeFileSync(
      path.join(root, 'usage_record.jsonl'),
      JSON.stringify(
        makeRunRecord({
          sessionId: 'persisted-only',
          timestamp: now.getTime(),
          startTime: now.getTime() - 1000,
        }),
      ) + '\n',
    );

    const statSpy = vi.spyOn(fs.promises, 'stat');
    const createReadStreamSpy = vi.spyOn(fs, 'createReadStream');
    const first = await loadUsageDashboardSources([root]);
    const transcriptStats = statSpy.mock.calls.filter(([p]) =>
      String(p).includes('persisted-only.jsonl'),
    );
    expect(transcriptStats).toHaveLength(0);
    const firstLedgerReads = createReadStreamSpy.mock.calls.filter(
      ([p]) => String(p) === ledgerPath,
    );
    expect(firstLedgerReads).toHaveLength(1);

    const dash1 = buildUsageDashboard(
      first.records,
      { range: 'month', heatmapDays: 90 },
      first.ledgerDaily,
      first.runtimeScopes,
    );
    expect(dash1.heatmap[prevDay]?.tokens).toBe(550);

    // Second load reuses completed-month ledger cache without re-reading the completed month file.
    createReadStreamSpy.mockClear();
    const second = await loadUsageDashboardSources([root]);
    const secondLedgerReads = createReadStreamSpy.mock.calls.filter(
      ([p]) => String(p) === ledgerPath,
    );
    expect(secondLedgerReads).toHaveLength(0);
    const dash2 = buildUsageDashboard(
      second.records,
      { range: 'month', heatmapDays: 90 },
      second.ledgerDaily,
      second.runtimeScopes,
    );
    expect(dash2.heatmap[prevDay]?.tokens).toBe(550);
  });
});
