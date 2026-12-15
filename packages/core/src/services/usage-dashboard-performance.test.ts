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
  _cloneUsageSummaryRecordForTest,
  _flushPendingUsageSummaryCacheWritesForTest,
  _getReplayCacheStatsForTest,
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
  loadTokenUsageDailyByModel,
  pruneCompletedMonthCache,
  type TokenUsageCompletedMonthCache,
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
    root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'usage-perf-')));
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

  async function seedLegacySummaryEntry(
    filePath: string,
    sessionId: string,
    project = '/proj',
  ): Promise<{ afterMs: number; legacyKey: string; expectedDigest: string }> {
    const afterMs = Date.parse('2026-12-10T10:00:00.000Z');
    const st = fs.statSync(filePath, { bigint: true });
    const legacyKey = JSON.stringify(['exec-a', 'exec-b']);
    const projectKey = `${sessionId}\0${project}`;
    const expectedDigest = computeExcludedRequestIdsKey(
      new Set(['exec-a', 'exec-b']),
    )!;
    expect(
      await writePersistedUsageSummaryCache(
        root,
        new Map([
          [
            filePath,
            {
              size: Number(st.size),
              mtimeMs: Number(st.mtimeNs) / 1_000_000,
              ctime: String(st.ctimeNs),
              nativeMtimeSecs: Number(st.mtimeNs / 1_000_000_000n),
              nativeMtimeNanos: Number(st.mtimeNs % 1_000_000_000n),
              dev: String(st.dev),
              ino: String(st.ino),
              projectKey,
              afterMs,
              excludedRequestIdsKey: legacyKey,
              lastAccessedAt: Date.now(),
              summarized: {
                sessionId,
                projectKey,
                afterMs,
                excludedRequestIdsKey: legacyKey,
                record: null,
              },
            },
          ],
        ]),
        { force: true },
      ),
    ).toBe(true);
    return { afterMs, legacyKey, expectedDigest };
  }

  function readDiskExcludedKey(filePath: string): string | undefined {
    const raw = fs.readFileSync(getUsageSummaryCachePath(root), 'utf8');
    const line = raw
      .split('\n')
      .slice(2)
      .find((l) => l.includes(path.basename(filePath)));
    if (!line) return undefined;
    const [, obj] = JSON.parse(line) as [string, Record<string, unknown>];
    return obj['excludedRequestIdsKey'] as string | undefined;
  }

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

    // Same execution IDs with different consumption are not exact copies.
    const conflictA = makeRunRecord({
      sessionId: 'sess-conflict',
      requestExecutionIds: ['same-1', 'same-2'],
      successfulRequestExecutionIds: ['same-1', 'same-2'],
    });
    const conflictB = makeRunRecord({
      sessionId: 'sess-conflict',
      requestExecutionIds: ['same-2', 'same-1'],
      successfulRequestExecutionIds: ['same-2', 'same-1'],
      models: {
        'qwen-max': {
          requests: 2,
          inputTokens: 200,
          outputTokens: 40,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 240,
          totalLatencyMs: 500,
        },
      },
    });
    const conflictHistory = [conflictA, conflictB];
    deduplicateIdentifiedRootHistory([conflictHistory]);
    expect(conflictHistory).toHaveLength(2);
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

      // Cold start reads the compact entry lazily and produces identical supplements
      // without reopening/rescanning the transcript file (verified by both zero JS
      // opens and a cache-only marker token count on the compact rawRustData entry).
      const diskMap = await readPersistedUsageSummaryCache(root);
      const diskEntry = diskMap.get(file);
      expect(diskEntry?.rawRustData).toBeDefined();
      expect(diskEntry?.summarized).toBeUndefined();

      // Mutate the cached postRunApiEvents token count to a cache-only marker (777)
      // while preserving the file stamp: a rescan (Rust or JS) would return 91,
      // whereas lazy hydration from disk rawRustData returns 777.
      const markerEntry: PersistedUsageSummaryCacheEntry = {
        ...diskEntry!,
        rawRustData: {
          ...diskEntry!.rawRustData!,
          postRunApiEvents: diskEntry!.rawRustData!.postRunApiEvents?.map(
            (ev) =>
              ev.executionId === 'post-exec-3'
                ? { ...ev, inputTokens: 776, outputTokens: 1, totalTokens: 777 }
                : ev,
          ),
        },
      };
      expect(
        await writePersistedUsageSummaryCache(
          root,
          new Map([[file, markerEntry]]),
          { force: true },
        ),
      ).toBe(true);

      _resetReplayCacheForTest();
      const openSpy = vi.spyOn(fs.promises, 'open');
      const streamSpy = vi.spyOn(fs, 'createReadStream');
      const second = await loadUsageHistoryWithLive({
        qwenHomeDir: root,
        persistedRecords: persisted,
        includePersistedRecords: true,
        hasPersistedHistory: true,
        readAt: Date.parse('2026-12-10T11:00:00.000Z'),
        sinceMs: 0,
        omitUnneededExecutionIds: true,
      });
      expect(
        openSpy.mock.calls.filter(([p]) => String(p) === file),
      ).toHaveLength(0);
      expect(
        streamSpy.mock.calls.filter(([p]) => String(p) === file),
      ).toHaveLength(0);
      const secondSupps = second.filter((r) => r.transcriptSupplement === true);
      expect(secondSupps).toHaveLength(1);
      expect(secondSupps[0]!.models['qwen-max']!.totalTokens).toBe(777);
    },
  );

  it('migrates legacy raw-JSON excludedRequestIdsKey in v2 disk cache and rewrites the digested key on a cache-hit load', async () => {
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
    const afterMs = Date.parse('2026-12-10T10:00:00.000Z');
    const legacyEntry: PersistedUsageSummaryCacheEntry = {
      size: Number(st.size),
      mtimeMs: Number(st.mtimeNs) / 1_000_000,
      ctime: String(st.ctimeNs),
      nativeMtimeSecs: Number(st.mtimeNs / 1_000_000_000n),
      nativeMtimeNanos: Number(st.mtimeNs % 1_000_000_000n),
      dev: String(st.dev),
      ino: String(st.ino),
      projectKey: 'sess-legacy\0/proj',
      afterMs,
      excludedRequestIdsKey: legacyKey,
      lastAccessedAt: Date.now(),
      summarized: {
        sessionId: 'sess-legacy',
        projectKey: 'sess-legacy\0/proj',
        afterMs,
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

    // One true cache-hit load (zero transcript opens, zero transcript edits)
    // must rewrite the on-disk v2 snapshot so legacy raw JSON arrays do not
    // linger on idle roots.
    _resetReplayCacheForTest();
    const openSpy = vi.spyOn(fs.promises, 'open');
    const persisted = [
      makeRunRecord({
        sessionId: 'sess-legacy',
        timestamp: afterMs,
        startTime: Date.parse('2026-12-10T09:00:00.000Z'),
        requestExecutionIds: ['exec-a', 'exec-b'],
        successfulRequestExecutionIds: ['exec-a', 'exec-b'],
      }),
    ];
    await loadUsageHistoryWithLive({
      qwenHomeDir: root,
      persistedRecords: persisted,
      includePersistedRecords: false,
      hasPersistedHistory: true,
      readAt: Date.parse('2026-12-10T11:00:00.000Z'),
      sinceMs: 0,
      omitUnneededExecutionIds: true,
    });
    expect(openSpy.mock.calls.filter(([p]) => String(p) === file)).toHaveLength(
      0,
    );
    const rewrittenRaw = fs.readFileSync(
      getUsageSummaryCachePath(root),
      'utf8',
    );
    const entryLine = rewrittenRaw
      .split('\n')
      .slice(2)
      .find((l) => l.includes('sess-legacy.jsonl'));
    expect(entryLine).toBeDefined();
    const [, diskObj] = JSON.parse(entryLine!) as [
      string,
      Record<string, unknown>,
    ];
    expect(diskObj['excludedRequestIdsKey']).toBe(expectedDigest);
    expect(String(diskObj['excludedRequestIdsKey'])).not.toContain('[');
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

      try {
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
      } finally {
        releaseRename();
      }
      await _flushPendingUsageSummaryCacheWritesForTest();
      expect(renameEntered).toBe(true);
      expect(fs.existsSync(getUsageSummaryCachePath(root))).toBe(true);
      expect(_getReplayCacheStatsForTest().hasPersistedSnapshot(root)).toBe(
        true,
      );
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

  it.skipIf(!native)(
    'serializes concurrent background cache writes for the same root and persists the latest coalesced snapshot',
    async () => {
      const makeTranscript = (id: string, tokens: number) =>
        [
          JSON.stringify({
            sessionId: id,
            cwd: '/proj',
            timestamp: '2026-12-10T09:00:00.000Z',
            type: 'user',
          }),
          JSON.stringify({
            sessionId: id,
            cwd: '/proj',
            timestamp: '2026-12-10T09:05:00.000Z',
            type: 'system',
            subtype: 'ui_telemetry',
            systemPayload: {
              uiEvent: {
                'event.name': 'qwen-code.api_response',
                'event.timestamp': '2026-12-10T09:05:00.000Z',
                execution_id: `${id}-1`,
                model: 'qwen-max',
                duration_ms: 10,
                input_token_count: tokens,
                output_token_count: 0,
                total_token_count: tokens,
                cached_content_token_count: 0,
                thoughts_token_count: 0,
              },
            },
          }),
        ].join('\n') + '\n';

      const fileA = path.join(chatsDir, 'sess-co-a.jsonl');
      const fileB = path.join(chatsDir, 'sess-co-b.jsonl');
      fs.writeFileSync(fileA, makeTranscript('sess-co-a', 100));

      const cachePath = getUsageSummaryCachePath(root);
      const cacheDir = path.dirname(cachePath);
      const origOpen = fs.promises.open.bind(fs.promises);
      let tempOpenCount = 0;
      vi.spyOn(fs.promises, 'open').mockImplementation(((
        file: fs.PathLike,
        flags?: string | number,
        mode?: fs.Mode,
      ) => {
        if (
          path.dirname(String(file)) === cacheDir &&
          path.basename(String(file)).startsWith('usage-summary.v2.tmp.')
        ) {
          tempOpenCount++;
        }
        return origOpen(file, flags as number, mode);
      }) as typeof fs.promises.open);
      const origRename = fs.promises.rename.bind(fs.promises);
      let activeRenames = 0;
      let maxConcurrentRenames = 0;
      let renameCount = 0;
      let releaseFirstRename: () => void = () => {};
      const firstRenameGate = new Promise<void>((resolve) => {
        releaseFirstRename = resolve;
      });
      let firstRenameEntered: () => void = () => {};
      const waitFirstRenameEntered = new Promise<void>((resolve) => {
        firstRenameEntered = resolve;
      });
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        if (String(dst) === cachePath) {
          renameCount++;
          activeRenames++;
          maxConcurrentRenames = Math.max(maxConcurrentRenames, activeRenames);
          if (renameCount === 1) {
            firstRenameEntered();
            await firstRenameGate;
          }
          try {
            return await origRename(src, dst);
          } finally {
            activeRenames--;
          }
        }
        return origRename(src, dst);
      });

      try {
        // Load 1 schedules background write #1 (contains only fileA).
        await loadUsageHistoryWithLive({
          qwenHomeDir: root,
          sinceMs: 0,
          omitUnneededExecutionIds: true,
          persistCacheInBackground: true,
        });
        await waitFirstRenameEntered;

        // While write #1 is gated, add fileB and trigger load 2 (queues write #2).
        fs.writeFileSync(fileB, makeTranscript('sess-co-b', 250));
        await loadUsageHistoryWithLive({
          qwenHomeDir: root,
          sinceMs: 0,
          omitUnneededExecutionIds: true,
          persistCacheInBackground: true,
        });
        // Deterministic rendezvous: an unserialized second drain starts
        // synchronously during load 2 and opens its tmp file before load 2
        // resolves. With the per-root queue guard, no second tmp open exists
        // yet while write #1 is gated.
        expect(tempOpenCount).toBe(1);
        expect(renameCount).toBe(1);
        expect(maxConcurrentRenames).toBe(1);
      } finally {
        releaseFirstRename();
      }
      await _flushPendingUsageSummaryCacheWritesForTest();
      expect(maxConcurrentRenames).toBe(1);
      expect(renameCount).toBe(2);
      expect(tempOpenCount).toBe(2);

      // Final on-disk cache must include BOTH fileA and fileB.
      const disk = await readPersistedUsageSummaryCache(root);
      expect(disk.has(fileA)).toBe(true);
      expect(disk.has(fileB)).toBe(true);
    },
  );

  it.skipIf(!native)(
    'does not resurrect an evicted root into lastPersistedSnapshotByRoot when its background write finishes late',
    async () => {
      const rootsDir = fs.realpathSync(
        fs.mkdtempSync(path.join(tmpdir(), 'usage-evict-')),
      );
      let releaseRoot0: () => void = () => {};
      try {
        const makeRoot = (idx: number): string => {
          const r = path.join(rootsDir, `r-${idx}`);
          const dir = path.join(
            new Storage('/proj', r).getProjectDir(),
            'chats',
          );
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(
            path.join(dir, `s-${idx}.jsonl`),
            [
              JSON.stringify({
                sessionId: `s-${idx}`,
                cwd: '/proj',
                timestamp: '2026-12-10T09:00:00.000Z',
                type: 'user',
              }),
              JSON.stringify({
                sessionId: `s-${idx}`,
                cwd: '/proj',
                timestamp: '2026-12-10T09:05:00.000Z',
                type: 'system',
                subtype: 'ui_telemetry',
                systemPayload: {
                  uiEvent: {
                    'event.name': 'qwen-code.api_response',
                    'event.timestamp': '2026-12-10T09:05:00.000Z',
                    execution_id: `ev-${idx}`,
                    model: 'qwen-max',
                    duration_ms: 5,
                    input_token_count: 10,
                    output_token_count: 0,
                    total_token_count: 10,
                    cached_content_token_count: 0,
                    thoughts_token_count: 0,
                  },
                },
              }),
            ].join('\n') + '\n',
          );
          return r;
        };

        const root0 = makeRoot(0);
        const root0CachePath = getUsageSummaryCachePath(root0);
        const origRename = fs.promises.rename.bind(fs.promises);
        const root0Gate = new Promise<void>((resolve) => {
          releaseRoot0 = resolve;
        });
        vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
          if (String(dst) === root0CachePath) {
            await root0Gate;
          }
          return origRename(src, dst);
        });

        await loadUsageHistoryWithLive({
          qwenHomeDir: root0,
          sinceMs: 0,
          omitUnneededExecutionIds: true,
          persistCacheInBackground: true,
        });

        // Drive 64 additional roots (total 65 > MAX_REPLAY_CACHE_ROOTS = 64) to evict root0.
        for (let i = 1; i <= 64; i++) {
          const ri = makeRoot(i);
          await loadUsageHistoryWithLive({
            qwenHomeDir: ri,
            sinceMs: 0,
            omitUnneededExecutionIds: true,
            persistCacheInBackground: false,
          });
        }
        expect(_getReplayCacheStatsForTest().replayRoots).toBe(64);
        expect(_getReplayCacheStatsForTest().hasPersistedSnapshot(root0)).toBe(
          false,
        );

        // Completing root0's delayed background write must NOT resurrect root0 in memory.
        releaseRoot0();
        await _flushPendingUsageSummaryCacheWritesForTest();
        const stats = _getReplayCacheStatsForTest();
        expect(stats.hasPersistedSnapshot(root0)).toBe(false);
        expect(stats.persistedSnapshotRoots).toBeLessThanOrEqual(64);
      } finally {
        releaseRoot0();
        fs.rmSync(rootsDir, { recursive: true, force: true });
      }
    },
  );

  it('retains completed-month ledger cache across 12 roots x 11 interior completed months (> old 128 cap) without thrashing', async () => {
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', String(Number.MAX_SAFE_INTEGER));
    const multiDir = fs.realpathSync(
      fs.mkdtempSync(path.join(tmpdir(), 'usage-multi-months-')),
    );
    try {
      const now = new Date();
      // Pick 11 strictly interior completed months (1..11 months ago, all strictly
      // after sinceLocalDate = 366 days ago so reusableLatestDayEvidence is not hit).
      // 12 roots x 11 months = 132 files, exceeding the old 128-file FIFO cap.
      const months: Array<{ month: string; day: string; iso: string }> = [];
      for (let m = 1; m <= 11; m++) {
        const d = new Date(now.getFullYear(), now.getMonth() - m, 15);
        const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        months.push({ month, day: `${month}-15`, iso: d.toISOString() });
      }
      const roots: string[] = [];
      const seededLedgerPaths = new Set<string>();
      for (let r = 0; r < 12; r++) {
        const rr = path.join(multiDir, `root-${r}`);
        fs.mkdirSync(rr, { recursive: true });
        roots.push(rr);
        await Storage.runWithResolvedRuntimeBaseDir(rr, async () => {
          for (const m of months) {
            const p = getTokenUsageFilePath(m.month);
            fs.mkdirSync(path.dirname(p), { recursive: true });
            const row: TokenUsageRecord = {
              schemaVersion: 1,
              id: `r${r}-${m.month}`,
              timestamp: m.iso,
              localDate: m.day,
              localMonth: m.month,
              sessionId: `s-${r}-${m.month}`,
              model: 'qwen-max',
              authType: 'qwen-oauth',
              source: 'main',
              inputTokens: 10,
              outputTokens: 5,
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: 15,
              apiDurationMs: 5,
            };
            fs.writeFileSync(p, JSON.stringify(row) + '\n');
            seededLedgerPaths.add(p);
          }
        });
      }

      const ledgerTokenTotal = (
        ledger: Awaited<
          ReturnType<typeof loadUsageDashboardSources>
        >['ledgerDaily'],
      ) =>
        [...ledger.values()].reduce(
          (total, models) =>
            total +
            [...models.values()].reduce(
              (dayTotal, model) => dayTotal + model.totalTokens,
              0,
            ),
          0,
        );
      const streamSpy = vi.spyOn(fs, 'createReadStream');
      const firstSources = await loadUsageDashboardSources(roots);
      const load1Reads = streamSpy.mock.calls.filter(([p]) =>
        seededLedgerPaths.has(String(p)),
      ).length;
      expect(load1Reads).toBe(12 * 11);
      expect(ledgerTokenTotal(firstSources.ledgerDaily)).toBe(12 * 11 * 15);

      streamSpy.mockClear();
      const secondSources = await loadUsageDashboardSources(roots);
      const load2Reads = streamSpy.mock.calls.filter(([p]) =>
        seededLedgerPaths.has(String(p)),
      ).length;
      expect(load2Reads).toBe(0);
      expect(ledgerTokenTotal(secondSources.ledgerDaily)).toBe(12 * 11 * 15);
    } finally {
      fs.rmSync(multiDir, { recursive: true, force: true });
    }
  });

  it('deeply isolates returned replay rows and supplements from caller mutations across warm reads', async () => {
    // 1. Standalone transcript exercises main rebuilt record (models, tools, files, requestExecutionIds).
    const soloFile = path.join(chatsDir, 'sess-iso-solo.jsonl');
    fs.writeFileSync(
      soloFile,
      [
        JSON.stringify({
          sessionId: 'sess-iso-solo',
          cwd: '/proj',
          timestamp: '2026-12-10T09:00:00.000Z',
          type: 'user',
        }),
        JSON.stringify({
          sessionId: 'sess-iso-solo',
          cwd: '/proj',
          timestamp: '2026-12-10T09:30:00.000Z',
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': '2026-12-10T09:30:00.000Z',
              execution_id: 'iso-solo-1',
              model: 'qwen-max',
              duration_ms: 10,
              input_token_count: 80,
              output_token_count: 20,
              total_token_count: 100,
              cached_content_token_count: 0,
              thoughts_token_count: 0,
            },
          },
        }),
        JSON.stringify({
          sessionId: 'sess-iso-solo',
          cwd: '/proj',
          timestamp: '2026-12-10T09:31:00.000Z',
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.tool_call',
              'event.timestamp': '2026-12-10T09:31:00.000Z',
              function_name: 'read_file',
              success: true,
              duration_ms: 5,
            },
          },
        }),
      ].join('\n') + '\n',
    );
    // 2. Post-run transcript exercises supplement record isolation.
    const suppFile = path.join(chatsDir, 'sess-iso-supp.jsonl');
    const runEndMs = Date.parse('2026-12-10T10:00:00.000Z');
    fs.writeFileSync(
      suppFile,
      [
        JSON.stringify({
          sessionId: 'sess-iso-supp',
          cwd: '/proj',
          timestamp: '2026-12-10T09:00:00.000Z',
          type: 'user',
        }),
        JSON.stringify({
          sessionId: 'sess-iso-supp',
          cwd: '/proj',
          timestamp: '2026-12-10T09:30:00.000Z',
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': '2026-12-10T09:30:00.000Z',
              execution_id: 'iso-other-1',
              model: 'qwen-max',
              duration_ms: 10,
              input_token_count: 50,
              output_token_count: 0,
              total_token_count: 50,
              cached_content_token_count: 0,
              thoughts_token_count: 0,
            },
          },
        }),
        JSON.stringify({
          sessionId: 'sess-iso-supp',
          cwd: '/proj',
          timestamp: '2026-12-10T10:05:00.000Z',
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': '2026-12-10T10:05:00.000Z',
              execution_id: 'iso-post-2',
              model: 'qwen-max',
              duration_ms: 10,
              input_token_count: 45,
              output_token_count: 5,
              total_token_count: 50,
              cached_content_token_count: 0,
              thoughts_token_count: 0,
            },
          },
        }),
      ].join('\n') + '\n',
    );
    const persisted = [
      makeRunRecord({
        sessionId: 'sess-iso-supp',
        timestamp: runEndMs,
        startTime: Date.parse('2026-12-10T09:00:00.000Z'),
        requestExecutionIds: ['iso-other-0', 'iso-other-1'],
        successfulRequestExecutionIds: ['iso-other-0', 'iso-other-1'],
      }),
    ];

    const load = () =>
      loadUsageHistoryWithLive({
        qwenHomeDir: root,
        persistedRecords: persisted,
        includePersistedRecords: true,
        hasPersistedHistory: true,
        readAt: Date.parse('2026-12-10T11:00:00.000Z'),
        sinceMs: 0,
        omitUnneededExecutionIds: false,
      });

    const first = await load();
    const rebuilt = first.find((r) => r.sessionId === 'sess-iso-solo')!;
    const supp = first.find(
      (r) => r.sessionId === 'sess-iso-supp' && r.transcriptSupplement === true,
    )!;
    expect(rebuilt.models['qwen-max']!.totalTokens).toBe(100);
    expect(rebuilt.tools.byName['read_file']!.count).toBe(1);
    expect(supp.models['qwen-max']!.totalTokens).toBe(50);

    // Mutate every nested container on both the main record and supplement.
    rebuilt.models['qwen-max']!.totalTokens = 999_999;
    rebuilt.tools.byName['read_file']!.count = 777;
    rebuilt.files.linesAdded = 555;
    rebuilt.requestExecutionIds?.push('poison-id');
    supp.models['qwen-max']!.totalTokens = 888_888;

    const second = await load();
    const rebuilt2 = second.find((r) => r.sessionId === 'sess-iso-solo')!;
    const supp2 = second.find(
      (r) => r.sessionId === 'sess-iso-supp' && r.transcriptSupplement === true,
    )!;
    expect(rebuilt2.models['qwen-max']!.totalTokens).toBe(100);
    expect(rebuilt2.tools.byName['read_file']!.count).toBe(1);
    expect(rebuilt2.files.linesAdded).toBe(0);
    expect(rebuilt2.requestExecutionIds).not.toContain('poison-id');
    expect(supp2.models['qwen-max']!.totalTokens).toBe(50);
  });

  it('retries a failed forced legacy-cache rewrite (sync path) on a later load', async () => {
    const sessionId = 'sess-retry-sync';
    const file = path.join(chatsDir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        sessionId,
        cwd: '/proj',
        timestamp: '2026-12-10T09:00:00.000Z',
        type: 'user',
      }) + '\n',
    );
    const { afterMs, legacyKey, expectedDigest } = await seedLegacySummaryEntry(
      file,
      sessionId,
    );
    _resetReplayCacheForTest();

    const target = getUsageSummaryCachePath(root);
    const origRename = fs.promises.rename.bind(fs.promises);
    let failures = 1;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
      if (String(dst) === target && failures > 0) {
        failures--;
        throw new Error('injected transient rename failure');
      }
      return origRename(src, dst);
    });

    const persisted = [
      makeRunRecord({
        sessionId,
        timestamp: afterMs,
        startTime: Date.parse('2026-12-10T09:00:00.000Z'),
        requestExecutionIds: ['exec-a', 'exec-b'],
        successfulRequestExecutionIds: ['exec-a', 'exec-b'],
      }),
    ];
    const load = () =>
      loadUsageHistoryWithLive({
        qwenHomeDir: root,
        persistedRecords: persisted,
        includePersistedRecords: false,
        hasPersistedHistory: true,
        readAt: Date.parse('2026-12-10T11:00:00.000Z'),
        sinceMs: 0,
        omitUnneededExecutionIds: true,
      });

    await load();
    expect(readDiskExcludedKey(file)).toBe(legacyKey);
    await load();
    expect(readDiskExcludedKey(file)).toBe(expectedDigest);
  });

  it('retries a failed forced legacy-cache rewrite (background path) on a later load', async () => {
    const sessionId = 'sess-retry-bg';
    const file = path.join(chatsDir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        sessionId,
        cwd: '/proj',
        timestamp: '2026-12-10T09:00:00.000Z',
        type: 'user',
      }) + '\n',
    );
    const { afterMs, legacyKey, expectedDigest } = await seedLegacySummaryEntry(
      file,
      sessionId,
    );
    _resetReplayCacheForTest();

    const target = getUsageSummaryCachePath(root);
    const origRename = fs.promises.rename.bind(fs.promises);
    let failures = 1;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
      if (String(dst) === target && failures > 0) {
        failures--;
        throw new Error('injected transient rename failure');
      }
      return origRename(src, dst);
    });

    const persisted = [
      makeRunRecord({
        sessionId,
        timestamp: afterMs,
        startTime: Date.parse('2026-12-10T09:00:00.000Z'),
        requestExecutionIds: ['exec-a', 'exec-b'],
        successfulRequestExecutionIds: ['exec-a', 'exec-b'],
      }),
    ];
    const load = () =>
      loadUsageHistoryWithLive({
        qwenHomeDir: root,
        persistedRecords: persisted,
        includePersistedRecords: false,
        hasPersistedHistory: true,
        readAt: Date.parse('2026-12-10T11:00:00.000Z'),
        sinceMs: 0,
        omitUnneededExecutionIds: true,
        persistCacheInBackground: true,
      });

    await load();
    await _flushPendingUsageSummaryCacheWritesForTest();
    expect(readDiskExcludedKey(file)).toBe(legacyKey);
    await load();
    await _flushPendingUsageSummaryCacheWritesForTest();
    expect(readDiskExcludedKey(file)).toBe(expectedDigest);
  });

  it('refreshes completed-month LRU order on cache hits so a hot month survives pruning', async () => {
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', String(Number.MAX_SAFE_INTEGER));
    const now = new Date();
    const older = new Date(now.getFullYear(), now.getMonth() - 2, 15);
    const newer = new Date(now.getFullYear(), now.getMonth() - 1, 15);
    const formatMonth = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const olderMonth = formatMonth(older);
    const newerMonth = formatMonth(newer);

    await Storage.runWithResolvedRuntimeBaseDir(root, async () => {
      for (const [month, date, id] of [
        [olderMonth, older, 'older-month'],
        [newerMonth, newer, 'newer-month'],
      ] as const) {
        const ledgerPath = getTokenUsageFilePath(month);
        fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
        const row: TokenUsageRecord = {
          schemaVersion: 1,
          id,
          timestamp: date.toISOString(),
          localDate: `${month}-15`,
          localMonth: month,
          sessionId: id,
          model: 'qwen-max',
          authType: 'qwen-oauth',
          source: 'main',
          inputTokens: 10,
          outputTokens: 5,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 15,
          apiDurationMs: 5,
        };
        fs.writeFileSync(ledgerPath, JSON.stringify(row) + '\n');
      }

      const cache = new Map();
      await loadTokenUsageDailyByModel(`${newerMonth}-01`, cache);
      expect([...cache.keys()]).toEqual([getTokenUsageFilePath(newerMonth)]);
      await loadTokenUsageDailyByModel(`${olderMonth}-01`, cache);
      expect([...cache.keys()]).toEqual([
        getTokenUsageFilePath(olderMonth),
        getTokenUsageFilePath(newerMonth),
      ]);

      pruneCompletedMonthCache(cache, 1);
      expect(cache.has(getTokenUsageFilePath(newerMonth))).toBe(true);
      expect(cache.has(getTokenUsageFilePath(olderMonth))).toBe(false);
    });
  });

  it('preserves a tool named __proto__ as an own property when cloning summary records', () => {
    const toolByName = JSON.parse(
      '{"__proto__":{"count":2,"success":2,"fail":0,"totalDurationMs":7},"read_file":{"count":1,"success":1,"fail":0,"totalDurationMs":3}}',
    ) as UsageSummaryRecord['tools']['byName'];
    const skillByName = JSON.parse(
      '{"__proto__":{"count":3,"success":3,"fail":0,"totalDurationMs":9}}',
    ) as UsageSummaryRecord['tools']['byName'];
    const original = makeRunRecord({
      tools: {
        totalCalls: 3,
        totalSuccess: 3,
        totalFail: 0,
        byName: toolByName,
      },
      skills: {
        totalCalls: 3,
        totalSuccess: 3,
        totalFail: 0,
        byName: skillByName,
      },
      successfulRequestExecutionIds: ['req-1', 'req-2'],
    });
    const cloned = _cloneUsageSummaryRecordForTest(original);
    expect(
      Object.prototype.hasOwnProperty.call(cloned.tools.byName, '__proto__'),
    ).toBe(true);
    expect(Object.getPrototypeOf(cloned.tools.byName)).toBeNull();
    expect(cloned.tools.byName['__proto__']?.count).toBe(2);
    expect(
      Object.prototype.hasOwnProperty.call(cloned.skills!.byName, '__proto__'),
    ).toBe(true);
    expect(Object.getPrototypeOf(cloned.skills!.byName)).toBeNull();
    expect(cloned.skills!.byName['__proto__']?.count).toBe(3);
    cloned.tools.byName['read_file']!.count = 999;
    cloned.skills!.byName['__proto__']!.count = 888;
    cloned.successfulRequestExecutionIds!.push('poison');
    expect(original.tools.byName['read_file']!.count).toBe(1);
    expect(original.skills!.byName['__proto__']!.count).toBe(3);
    expect(original.successfulRequestExecutionIds).toEqual(['req-1', 'req-2']);
  });

  it('prunes completed-month cache entries past the configured limit', () => {
    const cache: TokenUsageCompletedMonthCache = new Map();
    cache.set('month-a', new Map());
    cache.set('month-b', new Map());
    pruneCompletedMonthCache(cache, 1);
    expect([...cache.keys()]).toEqual(['month-b']);
    pruneCompletedMonthCache(cache, 0);
    expect(cache.size).toBe(0);
  });

  it('treats a rebuilt completed month as most-recently-used', async () => {
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', String(Number.MAX_SAFE_INTEGER));
    const now = new Date();
    const older = new Date(now.getFullYear(), now.getMonth() - 2, 15);
    const newer = new Date(now.getFullYear(), now.getMonth() - 1, 15);
    const formatMonth = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const olderMonth = formatMonth(older);
    const newerMonth = formatMonth(newer);

    await Storage.runWithResolvedRuntimeBaseDir(root, async () => {
      const appendRow = (month: string, date: Date, id: string) => {
        const ledgerPath = getTokenUsageFilePath(month);
        fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
        const row: TokenUsageRecord = {
          schemaVersion: 1,
          id,
          timestamp: date.toISOString(),
          localDate: `${month}-15`,
          localMonth: month,
          sessionId: id,
          model: 'qwen-max',
          authType: 'qwen-oauth',
          source: 'main',
          inputTokens: 10,
          outputTokens: 5,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 15,
          apiDurationMs: 5,
        };
        fs.appendFileSync(ledgerPath, JSON.stringify(row) + '\n');
      };

      appendRow(olderMonth, older, 'older-a');
      appendRow(newerMonth, newer, 'newer-a');
      const cache: TokenUsageCompletedMonthCache = new Map();
      await loadTokenUsageDailyByModel(`${olderMonth}-01`, cache);
      const olderPath = getTokenUsageFilePath(olderMonth);
      const newerPath = getTokenUsageFilePath(newerMonth);
      const olderTable = cache.get(olderPath)!;
      const newerTable = cache.get(newerPath)!;
      // Arrange LRU order so the newer (last-processed) month is currently oldest.
      cache.clear();
      cache.set(newerPath, newerTable);
      cache.set(olderPath, olderTable);

      appendRow(newerMonth, newer, 'newer-b');
      await loadTokenUsageDailyByModel(`${olderMonth}-01`, cache);
      pruneCompletedMonthCache(cache, 1);
      expect(cache.has(newerPath)).toBe(true);
      expect(cache.has(olderPath)).toBe(false);
    });
  });
});
