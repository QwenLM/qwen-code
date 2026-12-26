/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { MODEL_FAILURE_REASON_RATE_LIMITED } from '../telemetry/constants.js';
import * as scanner from './usage-scanner.js';
import type { ApiErrorLedgerRecord } from './usage-error-ledger.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';
import {
  getTokenUsageFilePath,
  loadTokenUsageDailyByModel,
  MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS,
  type TokenUsageRecord,
} from './tokenUsageService.js';
import {
  _resetDashboardCompletedMonthCacheForTest,
  buildUsageDashboard,
  loadUsageDashboardSources,
  loadUsageHourly,
  type UsageDashboardSources,
} from './usage-dashboard-service.js';

let home: string;
const day = '2026-03-08';
function row(overrides: Partial<TokenUsageRecord> = {}): TokenUsageRecord {
  return {
    schemaVersion: 1,
    id: 'row',
    executionId: 'execution',
    timestamp: new Date(`${day}T09:05:00`).toISOString(),
    localDate: day,
    localMonth: '2026-03',
    sessionId: 'secret-session',
    model: 'first',
    authType: 'openai',
    source: 'main',
    inputTokens: 100,
    outputTokens: 10,
    cachedTokens: 35,
    thoughtsTokens: 5,
    totalTokens: 110,
    apiDurationMs: 1,
    ...overrides,
  };
}
function write(root: string, rows: TokenUsageRecord[]) {
  const file = Storage.runWithResolvedRuntimeBaseDir(root, () =>
    getTokenUsageFilePath(rows[0]!.localMonth),
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}
function hourly(sources: UsageDashboardSources, date?: string) {
  return loadUsageHourly(
    sources,
    buildUsageDashboard(
      sources.records,
      { date },
      sources.ledgerDaily,
      sources.runtimeScopes,
    ),
  );
}

describe('hourly ledger coverage', () => {
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-hourly-'));
    vi.stubEnv('QWEN_HOME', home);
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(home, 'ambient'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${day}T12:00:00`));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    _resetDashboardCompletedMonthCacheForTest();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('uses a provider total only when components are absent, just like the daily ledger', async () => {
    write(home, [
      row({ totalTokens: 999 }),
      row({
        model: 'total-only',
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 42,
      }),
    ]);
    const sources = await loadUsageDashboardSources([home]);
    const result = await hourly(sources);
    expect(result.partial).toBe(false);
    expect(result.hours[9]).toMatchObject({
      totalTokens: 152,
      models: [
        { model: 'first', totalTokens: 110 },
        { model: 'total-only', totalTokens: 42 },
      ],
    });
  });

  it('uses snapshot evidence, subtracts only exact copies across roots, and normalizes reasoning once', async () => {
    const a = path.join(home, 'a');
    const b = path.join(home, 'b');
    write(a, [row()]);
    write(b, [
      row({ id: 'copy' }),
      row({ model: 'second', authType: 'gemini', totalTokens: 115 }),
      row({ sessionId: 'other' }),
    ]);
    const sources = await loadUsageDashboardSources([a, b]);
    const stream = vi.spyOn(fs, 'createReadStream');
    const result = await hourly(sources);
    expect(stream).not.toHaveBeenCalled();
    expect(result.partial).toBe(false);
    expect(result.hours[9]).toEqual({
      hour: 9,
      status: 'past',
      requests: 3,
      sessions: 2,
      totalTokens: 335,
      inputTokens: 300,
      outputTokens: 35,
      cachedTokens: 105,
      models: [
        { model: 'first', totalTokens: 220 },
        { model: 'second', totalTokens: 115 },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('secret-session');
    expect(result.hours[12].status).toBe('current');
    expect(result.hours[13].status).toBe('future');
  });

  it('streams only the selected month and trusted roots for missing IDs, without redoubling cached rows', async () => {
    const a = path.join(home, 'a');
    const b = path.join(home, 'b');
    write(home, [row({ model: 'ambient' })]);
    write(a, [row({ localDate: '2026-02-28', localMonth: '2026-02' })]);
    const legacy = row({ executionId: undefined });
    const files = [
      write(a, [
        row(),
        legacy,
        row({
          executionId: undefined,
          localDate: '2026-03-01',
          timestamp: new Date('2026-03-01T11:15:00').toISOString(),
        }),
      ]),
      write(b, [row(), legacy]),
    ];
    const sources = await loadUsageDashboardSources([a, b]);
    const stream = vi.spyOn(fs, 'createReadStream');
    const [result, other] = await Promise.all([
      hourly(sources),
      hourly(sources, '2026-03-01'),
    ]);
    expect(other.partial).toBe(false);
    expect(other.hours[11].requests).toBe(1);
    expect((await hourly(sources)).hours).toEqual(result.hours);
    expect(stream.mock.calls.map(([file]) => file)).toEqual(
      files.map((file) => fs.realpathSync(file)),
    );
    expect(result.partial).toBe(false);
    expect(result.hours[9]).toMatchObject({
      requests: 3,
      sessions: 1,
      totalTokens: 330,
    });
    const beforeAppend = await loadUsageDashboardSources([a, b]);
    const beforeDelete = await loadUsageDashboardSources([a, b]);
    fs.appendFileSync(files[0]!, JSON.stringify(legacy) + '\n');
    const changed = await hourly(beforeAppend);
    expect(changed.partial).toBe(true);
    expect(changed.hours[9].requests).toBe(3);
    expect(
      (await hourly(await loadUsageDashboardSources([a, b]))).hours[9].requests,
    ).toBe(4);
    expect(await hourly(sources)).toEqual(result);
    fs.unlinkSync(files[1]!);
    const missing = await hourly(beforeDelete);
    expect(missing.partial).toBe(true);
    expect(missing.hours[9].requests).toBe(2);
  });

  it('evicts the least recently used fallback month per snapshot', async () => {
    const dates = ['2026-01-01', '2026-02-01', day];
    for (const date of dates) {
      write(home, [
        row({
          executionId: undefined,
          localDate: date,
          localMonth: date.slice(0, 7),
          timestamp: new Date(`${date}T09:05:00`).toISOString(),
        }),
      ]);
    }
    const sources = await loadUsageDashboardSources([home]);
    const stream = vi.spyOn(fs, 'createReadStream');
    for (const index of [0, 1, 0, 2, 0, 1]) {
      expect((await hourly(sources, dates[index])).hours[9].requests).toBe(1);
    }
    expect(stream).toHaveBeenCalledTimes(4);
  });

  it('recovers an over-budget day without inventing deductions not made by daily accounting', async () => {
    const rows = Array.from(
      { length: MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS + 1 },
      () => row(),
    );
    write(home, [
      ...rows,
      row({
        localDate: '2026-03-02',
        timestamp: new Date('2026-03-02T10:00:00').toISOString(),
      }),
    ]);
    const sources = await loadUsageDashboardSources([home]);
    const stream = vi.spyOn(fs, 'createReadStream');
    const result = await hourly(sources);
    expect((await hourly(sources, '2026-03-02')).hours[10].requests).toBe(1);
    expect(stream).toHaveBeenCalledOnce();
    expect(result.partial).toBe(false);
    expect(result.hours[9]).toMatchObject({
      requests: rows.length,
      sessions: 1,
      totalTokens: 110 * rows.length,
    });
  });

  it('does not read ambient files for empty or injected snapshots or attribute invalid timestamps', async () => {
    write(home, [
      row(),
      row({ timestamp: 'invalid' }),
      row({ timestamp: day }),
      row({ timestamp: new Date('2026-03-07T09:00:00').toISOString() }),
    ]);
    const ledgerDaily = await Storage.runWithResolvedRuntimeBaseDir(home, () =>
      loadTokenUsageDailyByModel(day),
    );
    const stream = vi.spyOn(fs, 'createReadStream');
    const result = await hourly({ records: [], ledgerDaily });
    expect(result.partial).toBe(true);
    expect(result.hours[9].requests).toBe(1);
    expect(result.hours.reduce((sum, hour) => sum + hour.requests, 0)).toBe(1);
    const injected = await hourly({
      records: [],
      ledgerDaily: new Map(ledgerDaily),
    });
    expect(injected.partial).toBe(true);
    expect(injected.hours[9].requests).toBe(0);
    const empty = await hourly({ records: [], ledgerDaily: new Map() });
    expect(empty.hours[9].requests).toBe(0);
    expect(stream).not.toHaveBeenCalled();
  });

  it.each(['{}', 'not-json', 'null'])(
    'marks only the corrupted month partial on cold and warm reads: %s',
    async (invalid) => {
      vi.spyOn(scanner, 'isRustUsageScanDisabled').mockReturnValue(true);
      vi.setSystemTime(new Date('2026-04-03T12:00:00'));
      const file = write(home, [row()]);
      fs.appendFileSync(file, invalid + '\n');
      for (let i = 0; i < 2; i++) {
        const sources = await loadUsageDashboardSources([home]);
        expect((await hourly(sources, day)).partial).toBe(true);
        expect((await hourly(sources, '2026-03-07')).partial).toBe(true);
        expect((await hourly(sources)).partial).toBe(false);
      }
    },
  );

  it('uses the same file prefix for daily and hourly when an append races scanning', async () => {
    const legacy = row({ executionId: undefined });
    const file = write(home, [legacy]);
    vi.spyOn(scanner, 'isRustUsageScanDisabled').mockReturnValue(false);
    vi.spyOn(scanner, 'getRustTokenLedgerMinBytes').mockReturnValue(0);
    vi.spyOn(scanner, 'aggregateTokenUsageMonthWithRust').mockImplementation(
      async (path) => {
        expect(path).toBe(fs.realpathSync(file));
        fs.appendFileSync(file, JSON.stringify(legacy) + '\n');
        return {
          dropped: 0,
          validCount: 0,
          incompleteEvidence: false,
          days: [],
          executionRecords: [],
          latestDay: null,
          latestDayRecords: null,
        };
      },
    );
    const sources = await loadUsageDashboardSources([home]);
    expect(sources.ledgerDaily.get(day)?.get('first')?.requests).toBe(2);
    const result = await hourly(sources);
    expect(result.partial).toBe(false);
    expect(result.hours[9].requests).toBe(2);
  });

  it('honors dropped rows reported by the Rust loader even without valid rows', async () => {
    vi.spyOn(scanner, 'isRustUsageScanDisabled').mockReturnValue(false);
    vi.spyOn(scanner, 'getRustTokenLedgerMinBytes').mockReturnValue(0);
    const scan = vi
      .spyOn(scanner, 'aggregateTokenUsageMonthWithRust')
      .mockResolvedValue({
        dropped: 1,
        validCount: 0,
        incompleteEvidence: false,
        days: [],
        executionRecords: [],
        latestDay: null,
        latestDayRecords: null,
      });
    const file = write(home, [row()]);
    fs.writeFileSync(file, '{}\n');
    const sources = await loadUsageDashboardSources([home]);
    expect(scan).toHaveBeenCalledOnce();
    expect((await hourly(sources)).partial).toBe(true);
    expect((await hourly(sources, '2026-02-28')).partial).toBe(false);
  });

  it('marks failed roots partial without borrowing the global ledger', async () => {
    write(home, [row()]);
    const broken = path.join(home, 'broken');
    fs.mkdirSync(broken);
    fs.writeFileSync(path.join(broken, 'usage'), 'not a directory');
    const sources = await loadUsageDashboardSources([broken]);
    const stream = vi.spyOn(fs, 'createReadStream');
    const result = await hourly(sources);
    expect(result.partial).toBe(true);
    expect(result.hours[9].requests).toBe(0);
    expect(stream).not.toHaveBeenCalled();
  });

  it('adds error-ledger failure timestamps to hourly requests and keeps totals aligned', async () => {
    write(home, [
      row({
        id: 'success-8',
        executionId: 'exec-ok',
        sessionId: 'sess-hour',
        timestamp: new Date(`${day}T08:00:00`).toISOString(),
      }),
    ]);
    const loaded = await loadUsageDashboardSources([home]);
    const errorRecords: ApiErrorLedgerRecord[] = [
      {
        schemaVersion: 1,
        id: 'error-9',
        timestamp: new Date(`${day}T09:00:00`).toISOString(),
        localDate: day,
        localMonth: '2026-03',
        sessionId: 'sess-hour',
        model: 'first',
        authType: 'openai',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
        statusCode: 429,
        durationMs: 12,
      },
    ];
    const sources = { ...loaded, errorRecords };
    const dashboard = buildUsageDashboard(
      sources.records,
      { errorRecords },
      sources.ledgerDaily,
      sources.runtimeScopes,
    );
    expect(dashboard.errors?.totalFailed).toBe(1);
    expect(dashboard.summary.requests).toBe(2);
    const result = await loadUsageHourly(sources, dashboard);
    expect(result.partial).toBe(false);
    expect(result.hours[8].requests).toBe(1);
    expect(result.hours[8].sessions).toBe(1);
    expect(result.hours[9].requests).toBe(1);
    expect(result.hours[9].sessions).toBe(1);
    expect(result.hours.reduce((sum, h) => sum + h.requests, 0)).toBe(2);
  });

  it('counts one session when a success and a failure share an hour', async () => {
    write(home, [
      row({
        id: 'success-8',
        executionId: 'exec-ok',
        sessionId: 'sess-hour',
        timestamp: new Date(`${day}T08:00:00`).toISOString(),
      }),
    ]);
    const loaded = await loadUsageDashboardSources([home]);
    const errorRecords: ApiErrorLedgerRecord[] = [
      {
        schemaVersion: 1,
        id: 'error-8-30',
        timestamp: new Date(`${day}T08:30:00`).toISOString(),
        localDate: day,
        localMonth: '2026-03',
        sessionId: 'sess-hour',
        model: 'first',
        authType: 'openai',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
        statusCode: 429,
        durationMs: 12,
      },
    ];
    const sources = { ...loaded, errorRecords };
    const dashboard = buildUsageDashboard(
      sources.records,
      { errorRecords },
      sources.ledgerDaily,
      sources.runtimeScopes,
    );
    expect(dashboard.summary.sessions).toBe(1);
    const result = await loadUsageHourly(sources, dashboard);
    expect(result.partial).toBe(false);
    expect(result.hours[8]).toMatchObject({ requests: 2, sessions: 1 });
  });

  it('aligns an error-only session between overview and hourly after the run summary is persisted', async () => {
    const legacyRecord = {
      version: 1,
      sessionId: 'sess-error-only',
      timestamp: new Date(`${day}T10:00:00`).getTime(),
      startTime: new Date(`${day}T09:00:00`).getTime(),
      durationMs: 3_600_000,
      project: '/tmp/error-only',
      runScoped: true,
      models: {
        first: {
          requests: 1,
          errors: 1,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 0,
        },
      },
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      files: { linesAdded: 0, linesRemoved: 0 },
    } as UsageSummaryRecord;
    const errorRecords: ApiErrorLedgerRecord[] = [
      {
        schemaVersion: 1,
        id: 'error-only-9-30',
        timestamp: new Date(`${day}T09:30:00`).toISOString(),
        localDate: day,
        localMonth: '2026-03',
        sessionId: 'sess-error-only',
        model: 'first',
        authType: 'openai',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
        statusCode: 429,
        durationMs: 12,
      },
    ];
    const sources = {
      records: [legacyRecord],
      ledgerDaily: new Map(),
      errorRecords,
    } as UsageDashboardSources;
    const dashboard = buildUsageDashboard(
      sources.records,
      { errorRecords },
      sources.ledgerDaily,
      sources.runtimeScopes,
    );
    expect(dashboard.errors?.totalFailed).toBe(1);
    expect(dashboard.summary.requests).toBe(1);
    expect(dashboard.summary.sessions).toBe(1);
    const result = await loadUsageHourly(sources, dashboard);
    expect(result.partial).toBe(false);
    expect(result.hours[9]).toMatchObject({ requests: 1, sessions: 1 });
  });

  it('keeps partial true when only a run-summary failure accounts for a missing request', async () => {
    write(home, [
      row({
        id: 'success-8',
        executionId: 'exec-ok',
        sessionId: 'sess-legacy',
        timestamp: new Date(`${day}T08:00:00`).toISOString(),
      }),
    ]);
    const loaded = await loadUsageDashboardSources([home]);
    const legacyRecord = {
      version: 1,
      sessionId: 'sess-legacy',
      timestamp: new Date(`${day}T10:00:00`).getTime(),
      startTime: new Date(`${day}T09:00:00`).getTime(),
      durationMs: 3_600_000,
      project: '/tmp/legacy',
      requestExecutionIds: ['exec-ok'],
      models: {
        first: {
          requests: 2,
          errors: 1,
          inputTokens: 100,
          outputTokens: 10,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 110,
        },
      },
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      files: { linesAdded: 0, linesRemoved: 0 },
    } as UsageSummaryRecord;
    const sources = {
      ...loaded,
      records: [legacyRecord],
      runtimeScopes: undefined,
    };
    const dashboard = buildUsageDashboard(
      sources.records,
      { errorRecords: sources.errorRecords },
      sources.ledgerDaily,
      sources.runtimeScopes,
    );
    expect(dashboard.errors?.totalFailed).toBe(1);
    expect(dashboard.summary.requests).toBe(2);
    const result = await loadUsageHourly(sources, dashboard);
    expect(result.partial).toBe(true);
    expect(result.hours.reduce((sum, h) => sum + h.requests, 0)).toBe(1);
  });

  it('marks the spring gap and merges both occurrences of the autumn hour', async () => {
    vi.stubEnv('TZ', 'America/New_York');
    vi.setSystemTime(new Date('2026-11-02T12:00:00'));
    const fall = '2026-11-01';
    write(
      home,
      ['-04:00', '-05:00'].map((offset) =>
        row({
          timestamp: `${fall}T01:15:00${offset}`,
          localDate: fall,
          localMonth: '2026-11',
        }),
      ),
    );
    const sources = await loadUsageDashboardSources([home]);
    const spring = await hourly(sources, day);
    expect(spring.hours[2].status).toBe('skipped');
    const result = await hourly(sources, fall);
    expect(result.partial).toBe(false);
    expect(result.hours[1]).toMatchObject({
      status: 'past',
      requests: 2,
      sessions: 1,
      totalTokens: 220,
    });
  });
});
