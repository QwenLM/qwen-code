/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
  MODEL_FAILURE_REASON_RATE_LIMITED,
  MODEL_FAILURE_REASON_TIMEOUT,
  MODEL_FAILURE_REASON_UNKNOWN,
} from '../telemetry/constants.js';
import { ApiErrorEvent } from '../telemetry/types.js';
import {
  recordQuotaWindowSignals,
  type UsageQuotaWindow,
} from './quota-window-tracker.js';
import {
  recordApiErrorFromEvent,
  type ApiErrorLedgerRecord,
} from './usage-error-ledger.js';
import {
  buildUsageDashboard,
  loadUsageDashboard,
  loadUsageDashboardSources,
  loadUsageHourly,
} from './usage-dashboard-service.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

function makeRecord(
  overrides: Partial<UsageSummaryRecord>,
): UsageSummaryRecord {
  const ts = overrides.timestamp ?? new Date(2026, 6, 15, 12, 0, 0).getTime();
  return {
    version: 1,
    sessionId: 'sess-1',
    timestamp: ts,
    startTime: ts - 1000,
    durationMs: 1000,
    project: '/tmp/proj',
    models: {},
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      byName: {},
    },
    files: { linesAdded: 0, linesRemoved: 0 },
    ...overrides,
  };
}

function makeErrorRecord(
  overrides: Partial<ApiErrorLedgerRecord>,
): ApiErrorLedgerRecord {
  return {
    schemaVersion: 1,
    id: 'err-1',
    timestamp: new Date(2026, 6, 15, 12, 0, 0).toISOString(),
    localDate: '2026-07-15',
    localMonth: '2026-07',
    sessionId: 'sess-1',
    model: 'qwen3-coder',
    authType: 'qwen-oauth',
    failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
    statusCode: 429,
    durationMs: 120,
    ...overrides,
  };
}

describe('usage-dashboard errors and quota windows', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-dash-err-'));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('aggregates error counts, reasons, daily trend, and per-model breakdown from the error ledger', () => {
    const now = new Date(2026, 6, 15, 18, 0, 0);
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId: 's1',
        timestamp: new Date(2026, 6, 14, 11, 0, 0).getTime(),
        startTime: new Date(2026, 6, 14, 10, 0, 0).getTime(),
        models: {
          'qwen3-coder': {
            requests: 10,
            errors: 2,
            inputTokens: 1000,
            outputTokens: 500,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 1500,
          },
        },
      }),
      makeRecord({
        sessionId: 's2',
        timestamp: new Date(2026, 6, 15, 11, 0, 0).getTime(),
        startTime: new Date(2026, 6, 15, 10, 0, 0).getTime(),
        models: {
          'qwen3-coder': {
            requests: 10,
            errors: 1,
            inputTokens: 1000,
            outputTokens: 500,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 1500,
          },
          'claude-sonnet': {
            requests: 4,
            errors: 1,
            inputTokens: 400,
            outputTokens: 200,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 600,
          },
        },
      }),
    ];

    const errorRecords: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'e1',
        sessionId: 's1',
        timestamp: new Date(2026, 6, 14, 10, 30, 0).toISOString(),
        localDate: '2026-07-14',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
      makeErrorRecord({
        id: 'e2',
        sessionId: 's1',
        timestamp: new Date(2026, 6, 14, 10, 45, 0).toISOString(),
        localDate: '2026-07-14',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
      makeErrorRecord({
        id: 'e3',
        sessionId: 's2',
        timestamp: new Date(2026, 6, 15, 10, 30, 0).toISOString(),
        localDate: '2026-07-15',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_TIMEOUT,
      }),
      makeErrorRecord({
        id: 'e4',
        sessionId: 's2',
        timestamp: new Date(2026, 6, 15, 10, 45, 0).toISOString(),
        localDate: '2026-07-15',
        model: 'claude-sonnet',
        failureReason: MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
      }),
    ];

    const dashboard = buildUsageDashboard(
      records,
      { range: 'week', errorRecords },
      undefined,
      undefined,
      now,
    );

    expect(dashboard.errors).toBeDefined();
    expect(dashboard.errors!.totalFailed).toBe(4);
    expect(dashboard.errors!.totalRequests).toBe(24);
    expect(dashboard.errors!.errorRate).toBeCloseTo(4 / 24, 6);
    expect(dashboard.errors!.byReason).toEqual([
      {
        reason: MODEL_FAILURE_REASON_RATE_LIMITED,
        count: 2,
        share: 0.5,
      },
      {
        reason: MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
        count: 1,
        share: 0.25,
      },
      {
        reason: MODEL_FAILURE_REASON_TIMEOUT,
        count: 1,
        share: 0.25,
      },
    ]);
    expect(dashboard.errors!.byModel).toEqual([
      {
        model: 'qwen3-coder',
        failed: 3,
        requests: 20,
        errorRate: 3 / 20,
        topReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      },
      {
        model: 'claude-sonnet',
        failed: 1,
        requests: 4,
        errorRate: 0.25,
        topReason: MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
      },
    ]);

    const day14 = dashboard.errors!.daily.find((d) => d.date === '2026-07-14');
    const day15 = dashboard.errors!.daily.find((d) => d.date === '2026-07-15');
    expect(day14).toMatchObject({ failed: 2, requests: 10, errorRate: 0.2 });
    expect(day15).toMatchObject({ failed: 2, requests: 14 });
  });

  it('reconciles legacy session-record errors without double-counting ledger errors', () => {
    const now = new Date(2026, 6, 15, 18, 0, 0);
    const records: UsageSummaryRecord[] = [
      makeRecord({
        models: {
          'legacy-model': {
            requests: 5,
            errors: 3,
            inputTokens: 100,
            outputTokens: 50,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 150,
          },
        },
      }),
    ];
    // Only 1 of the 3 errors exists in the new ledger; the other 2 are legacy.
    const errorRecords: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'e1',
        localDate: '2026-07-15',
        model: 'legacy-model',
        failureReason: MODEL_FAILURE_REASON_TIMEOUT,
      }),
    ];

    const dashboard = buildUsageDashboard(
      records,
      { range: 'today', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(dashboard.errors!.totalFailed).toBe(3);
    expect(dashboard.errors!.totalRequests).toBe(5);
    expect(dashboard.errors!.byReason).toEqual([
      {
        reason: MODEL_FAILURE_REASON_UNKNOWN,
        count: 2,
        share: 2 / 3,
      },
      {
        reason: MODEL_FAILURE_REASON_TIMEOUT,
        count: 1,
        share: 1 / 3,
      },
    ]);
  });

  it('reconciles session-record errors across local midnight without double-counting ledger rows', () => {
    const now = new Date(2026, 6, 15, 18, 0, 0);
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId: 'sess-cross-midnight',
        timestamp: new Date(2026, 6, 15, 0, 5, 0).getTime(),
        startTime: new Date(2026, 6, 14, 23, 50, 0).getTime(),
        models: {
          'qwen3-coder': {
            requests: 1,
            errors: 1,
            inputTokens: 100,
            outputTokens: 50,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 150,
          },
        },
      }),
    ];
    const errorRecords: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'cross-1',
        sessionId: 'sess-cross-midnight',
        timestamp: new Date(2026, 6, 14, 23, 52, 0).toISOString(),
        localDate: '2026-07-14',
        localMonth: '2026-07',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
    ];

    const week = buildUsageDashboard(
      records,
      { range: 'week', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(week.errors!.totalFailed).toBe(1);
    expect(week.summary.requests).toBe(week.errors!.totalRequests);
    expect(week.summary.requests).toBe(1);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-07-14')?.failed,
    ).toBe(1);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-07-15')?.failed,
    ).toBe(0);
    expect(
      week.errors!.byReason.some(
        (entry) => entry.reason === MODEL_FAILURE_REASON_UNKNOWN,
      ),
    ).toBe(false);
    expect(week.errors!.byReason).toEqual([
      { reason: MODEL_FAILURE_REASON_RATE_LIMITED, count: 1, share: 1 },
    ]);

    const today = buildUsageDashboard(
      records,
      { range: 'today', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(today.errors!.totalFailed).toBe(0);
    expect(today.summary.requests).toBe(today.errors!.totalRequests);
    expect(today.summary.requests).toBe(0);
    expect(today.errors!.byReason).toEqual([]);
  });

  it('matches ledger rows to individual runs within one session so later runs do not erase earlier failures', () => {
    const now = new Date(2026, 11, 24, 12, 0, 0);
    const modelMetrics = {
      requests: 1,
      errors: 1,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 150,
    };
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId: 'sess-multi-run',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 9, 55, 0).getTime(),
        timestamp: new Date(2026, 11, 22, 10, 5, 0).getTime(),
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
      makeRecord({
        sessionId: 'sess-multi-run',
        runScoped: true,
        startTime: new Date(2026, 11, 23, 9, 55, 0).getTime(),
        timestamp: new Date(2026, 11, 23, 10, 5, 0).getTime(),
        requestExecutionIds: ['exec-dec-23'],
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
    ];
    const errorRecords: ApiErrorLedgerRecord[] = [
      // Only the Dec 23 run has a ledger row, and its timestamp falls outside
      // that run's window so it must match through requestExecutionIds.
      makeErrorRecord({
        id: 'run-dec-23',
        executionId: 'exec-dec-23',
        sessionId: 'sess-multi-run',
        timestamp: new Date(2026, 11, 23, 12, 30, 0).toISOString(),
        localDate: '2026-12-23',
        localMonth: '2026-12',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
    ];

    const week = buildUsageDashboard(
      records,
      { range: 'week', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(week.errors!.totalFailed).toBe(2);
    expect(week.summary.requests).toBe(week.errors!.totalRequests);
    expect(week.summary.requests).toBe(2);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-12-22')?.failed,
    ).toBe(1);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-12-23')?.failed,
    ).toBe(1);

    const day22 = buildUsageDashboard(
      records,
      { range: 'today', date: '2026-12-22', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(day22.errors!.totalFailed).toBe(1);
    expect(day22.errors!.totalRequests).toBe(1);
    expect(day22.summary.requests).toBe(1);

    const day23 = buildUsageDashboard(
      records,
      { range: 'today', date: '2026-12-23', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(day23.errors!.totalFailed).toBe(1);
    expect(day23.errors!.totalRequests).toBe(1);
    expect(day23.summary.requests).toBe(1);
  });

  it('picks the containing run among multiple same-session candidates', () => {
    const now = new Date(2026, 11, 24, 12, 0, 0);
    const modelMetrics = {
      requests: 1,
      errors: 1,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 150,
    };
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId: 'sess-pick',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 9, 55, 0).getTime(),
        timestamp: new Date(2026, 11, 22, 10, 5, 0).getTime(),
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
      makeRecord({
        sessionId: 'sess-pick',
        runScoped: true,
        startTime: new Date(2026, 11, 23, 9, 55, 0).getTime(),
        timestamp: new Date(2026, 11, 23, 10, 5, 0).getTime(),
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
    ];
    const errorRecords: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'pick-dec-23',
        sessionId: 'sess-pick',
        timestamp: new Date(2026, 11, 23, 10, 0, 0).toISOString(),
        localDate: '2026-12-23',
        localMonth: '2026-12',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
    ];

    const week = buildUsageDashboard(
      records,
      { range: 'week', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(week.errors!.totalFailed).toBe(2);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-12-22')?.failed,
    ).toBe(1);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-12-23')?.failed,
    ).toBe(1);
    expect(
      week.errors!.byReason.find((reason) => reason.reason === 'unknown')
        ?.count,
    ).toBe(1);
  });

  it('prefers the shorter containing run when multiple run windows overlap', () => {
    const now = new Date(2026, 11, 24, 12, 0, 0);
    const modelMetrics = {
      requests: 1,
      errors: 1,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 150,
    };
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId: 'sess-overlap',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 10, 0, 0).getTime(),
        timestamp: new Date(2026, 11, 23, 10, 0, 0).getTime(),
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
      makeRecord({
        sessionId: 'sess-overlap',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 9, 0, 0).getTime(),
        timestamp: new Date(2026, 11, 22, 11, 0, 0).getTime(),
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
    ];
    const errorRecords: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'overlap-dec-22',
        sessionId: 'sess-overlap',
        timestamp: new Date(2026, 11, 22, 10, 30, 0).toISOString(),
        localDate: '2026-12-22',
        localMonth: '2026-12',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
    ];

    const week = buildUsageDashboard(
      records,
      { range: 'week', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(week.errors!.totalFailed).toBe(2);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-12-22')?.failed,
    ).toBe(1);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-12-23')?.failed,
    ).toBe(1);
    expect(
      week.errors!.byReason.find((reason) => reason.reason === 'unknown')
        ?.count,
    ).toBe(1);
  });

  it('keeps single-day failure attribution consistent with the week view when another run owns the ledger row', () => {
    const now = new Date(2026, 11, 24, 12, 0, 0);
    const modelMetrics = {
      requests: 1,
      errors: 1,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 150,
    };
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId: 'sess-cross-range',
        project: '/tmp/proj-a',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 10, 0, 0).getTime(),
        timestamp: new Date(2026, 11, 23, 10, 0, 0).getTime(),
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
      makeRecord({
        sessionId: 'sess-cross-range',
        project: '/tmp/proj-b',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 9, 0, 0).getTime(),
        timestamp: new Date(2026, 11, 22, 11, 0, 0).getTime(),
        requestExecutionIds: ['exec-b'],
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
    ];
    const errorRecords: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'err-b',
        executionId: 'exec-b',
        sessionId: 'sess-cross-range',
        timestamp: new Date(2026, 11, 22, 10, 30, 0).toISOString(),
        localDate: '2026-12-22',
        localMonth: '2026-12',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
    ];

    const week = buildUsageDashboard(
      records,
      { range: 'week', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(week.errors!.totalFailed).toBe(2);
    expect(week.summary.requests).toBe(week.errors!.totalRequests);
    expect(week.summary.requests).toBe(2);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-12-22')?.failed,
    ).toBe(1);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-12-23')?.failed,
    ).toBe(1);

    const day23 = buildUsageDashboard(
      records,
      { range: 'today', date: '2026-12-23', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(day23.errors!.totalFailed).toBe(1);
    expect(day23.errors!.totalRequests).toBe(1);
    expect(day23.summary.requests).toBe(1);
    expect(day23.errors!.daily).toEqual([
      { date: '2026-12-23', failed: 1, requests: 1, errorRate: 1 },
    ]);
    expect(
      day23.errors!.byReason.find((reason) => reason.reason === 'unknown')
        ?.count,
    ).toBe(1);
  });

  it('does not double-absorb overlapping ledger rows when run summaries lack execution IDs', () => {
    const now = new Date(2026, 11, 24, 12, 0, 0);
    const modelMetrics = {
      requests: 1,
      errors: 1,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 150,
    };
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId: 'sess-overlap-noids',
        project: '/tmp/project-a',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 10, 0, 0).getTime(),
        timestamp: new Date(2026, 11, 23, 10, 0, 0).getTime(),
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
      makeRecord({
        sessionId: 'sess-overlap-noids',
        project: '/tmp/project-b',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 9, 0, 0).getTime(),
        timestamp: new Date(2026, 11, 22, 11, 0, 0).getTime(),
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
    ];
    const errorRecords: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'overlap-1',
        executionId: 'exec-overlap-1',
        sessionId: 'sess-overlap-noids',
        timestamp: new Date(2026, 11, 22, 10, 30, 0).toISOString(),
        localDate: '2026-12-22',
        localMonth: '2026-12',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
      makeErrorRecord({
        id: 'overlap-2',
        executionId: 'exec-overlap-2',
        sessionId: 'sess-overlap-noids',
        timestamp: new Date(2026, 11, 22, 10, 40, 0).toISOString(),
        localDate: '2026-12-22',
        localMonth: '2026-12',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
    ];

    const week = buildUsageDashboard(
      records,
      { range: 'week', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(week.errors!.totalFailed).toBe(2);
    expect(week.errors!.byReason).toEqual([
      { reason: MODEL_FAILURE_REASON_RATE_LIMITED, count: 2, share: 1 },
    ]);
    expect(week.daily.find((day) => day.date === '2026-12-22')?.sessions).toBe(
      1,
    );
    expect(week.summary.requests).toBe(week.errors!.totalRequests);
    expect(week.summary.requests).toBe(2);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-12-22')?.failed,
    ).toBe(2);
    expect(
      week.errors!.daily.find((day) => day.date === '2026-12-23')?.failed,
    ).toBe(0);

    const day23 = buildUsageDashboard(
      records,
      { range: 'today', date: '2026-12-23', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(day23.errors!.totalFailed).toBe(0);
    expect(day23.summary.requests).toBe(0);
  });

  it('makes partial-overlap time matching independent of ledger row order', () => {
    const now = new Date(2026, 11, 23, 12, 0, 0);
    const modelMetrics = {
      requests: 1,
      errors: 1,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 150,
    };
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId: 'sess-partial-overlap',
        project: '/tmp/project-a',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 8, 0, 0).getTime(),
        timestamp: new Date(2026, 11, 22, 10, 45, 0).getTime(),
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
      makeRecord({
        sessionId: 'sess-partial-overlap',
        project: '/tmp/project-b',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 10, 0, 0).getTime(),
        timestamp: new Date(2026, 11, 22, 11, 0, 0).getTime(),
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
    ];
    const entries: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'partial-1030',
        executionId: 'exec-partial-1030',
        sessionId: 'sess-partial-overlap',
        timestamp: new Date(2026, 11, 22, 10, 30, 0).toISOString(),
        localDate: '2026-12-22',
        localMonth: '2026-12',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
      makeErrorRecord({
        id: 'partial-1050',
        executionId: 'exec-partial-1050',
        sessionId: 'sess-partial-overlap',
        timestamp: new Date(2026, 11, 22, 10, 50, 0).toISOString(),
        localDate: '2026-12-22',
        localMonth: '2026-12',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
    ];

    let baselineErrors: unknown;
    for (const ordered of [entries, [...entries].reverse()]) {
      const week = buildUsageDashboard(
        records,
        { range: 'week', errorRecords: ordered },
        undefined,
        undefined,
        now,
      );
      const day = buildUsageDashboard(
        records,
        {
          range: 'today',
          date: '2026-12-22',
          errorRecords: ordered,
        },
        undefined,
        undefined,
        now,
      );
      for (const dashboard of [week, day]) {
        expect(dashboard.errors!.totalFailed).toBe(2);
        expect(dashboard.errors!.byReason).toEqual([
          { reason: MODEL_FAILURE_REASON_RATE_LIMITED, count: 2, share: 1 },
        ]);
        expect(dashboard.summary.requests).toBe(
          dashboard.errors!.totalRequests,
        );
        expect(dashboard.summary.requests).toBe(2);
      }
      expect(
        week.errors!.daily.find((d) => d.date === '2026-12-22')?.failed,
      ).toBe(2);
      if (baselineErrors === undefined) baselineErrors = week.errors;
      else expect(week.errors).toEqual(baselineErrors);
    }
  });

  it('matches a single run with many unresolved failures without cubic blowup', () => {
    const now = new Date(2026, 11, 23, 12, 0, 0);
    const failedCount = 1500;
    const sessionId = 'sess-large-single-run';
    const start = new Date(2026, 11, 22, 8, 0, 0).getTime();
    const end = new Date(2026, 11, 22, 9, 0, 0).getTime();
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId,
        runScoped: true,
        startTime: start,
        timestamp: end,
        models: {
          'qwen3-coder': {
            requests: failedCount,
            errors: failedCount,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 0,
          },
        },
      }),
    ];
    const entries: ApiErrorLedgerRecord[] = [];
    for (let i = 0; i < failedCount; i++) {
      entries.push(
        makeErrorRecord({
          id: `bulk-${i}`,
          executionId: `exec-bulk-${i}`,
          sessionId,
          timestamp: new Date(start + 1000 + i).toISOString(),
          localDate: '2026-12-22',
          localMonth: '2026-12',
          model: 'qwen3-coder',
          failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
        }),
      );
    }

    const began = performance.now();
    const dashboard = buildUsageDashboard(
      records,
      { range: 'week', errorRecords: entries },
      undefined,
      undefined,
      now,
    );
    const elapsedMs = performance.now() - began;

    expect(dashboard.errors!.totalFailed).toBe(failedCount);
    expect(dashboard.errors!.byReason).toEqual([
      {
        reason: MODEL_FAILURE_REASON_RATE_LIMITED,
        count: failedCount,
        share: 1,
      },
    ]);
    expect(dashboard.errors!.byModel[0]).toMatchObject({
      model: 'qwen3-coder',
      failed: failedCount,
      requests: failedCount,
      errorRate: 1,
      topReason: MODEL_FAILURE_REASON_RATE_LIMITED,
    });
    expect(elapsedMs).toBeLessThan(500);
  });

  it('does not rescan assignments for ledger rows beyond a run failure capacity', () => {
    const now = new Date(2026, 11, 23, 12, 0, 0);
    const capacity = 5000;
    const ledgerCount = 10002;
    const sessionId = 'sess-overflow-single-run';
    const start = new Date(2026, 11, 22, 8, 0, 0).getTime();
    const end = new Date(2026, 11, 22, 9, 0, 0).getTime();
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId,
        runScoped: true,
        startTime: start,
        timestamp: end,
        models: {
          'qwen3-coder': {
            requests: capacity,
            errors: capacity,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 0,
          },
        },
      }),
    ];
    const entries: ApiErrorLedgerRecord[] = [];
    for (let i = 0; i < ledgerCount; i++) {
      entries.push(
        makeErrorRecord({
          id: `overflow-${i}`,
          executionId: `exec-overflow-${i}`,
          sessionId,
          timestamp: new Date(start + 1000 + i * 10).toISOString(),
          localDate: '2026-12-22',
          localMonth: '2026-12',
          model: 'qwen3-coder',
          failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
        }),
      );
    }

    const began = performance.now();
    const dashboard = buildUsageDashboard(
      records,
      { range: 'week', errorRecords: entries },
      undefined,
      undefined,
      now,
    );
    const elapsedMs = performance.now() - began;

    expect(dashboard.errors!.totalFailed).toBe(ledgerCount);
    expect(dashboard.errors!.byReason).toEqual([
      {
        reason: MODEL_FAILURE_REASON_RATE_LIMITED,
        count: ledgerCount,
        share: 1,
      },
    ]);
    expect(
      dashboard.errors!.daily.find((d) => d.date === '2026-12-22')?.failed,
    ).toBe(ledgerCount);
    expect(dashboard.summary.requests).toBe(ledgerCount);
    expect(elapsedMs).toBeLessThan(500);
  });

  it('prefers exact execution-ID matches before time-window fallback', () => {
    const now = new Date(2026, 11, 24, 12, 0, 0);
    const modelMetrics = {
      requests: 1,
      errors: 1,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 150,
    };
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId: 'sess-exact-first',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 10, 0, 0).getTime(),
        timestamp: new Date(2026, 11, 23, 10, 0, 0).getTime(),
        requestExecutionIds: ['exec-a'],
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
      makeRecord({
        sessionId: 'sess-exact-first',
        runScoped: true,
        startTime: new Date(2026, 11, 22, 9, 0, 0).getTime(),
        timestamp: new Date(2026, 11, 22, 11, 0, 0).getTime(),
        requestExecutionIds: ['exec-b'],
        models: { 'qwen3-coder': { ...modelMetrics } },
      }),
    ];
    const errorRecords: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'no-id-first',
        sessionId: 'sess-exact-first',
        timestamp: new Date(2026, 11, 22, 10, 35, 0).toISOString(),
        localDate: '2026-12-22',
        localMonth: '2026-12',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
      makeErrorRecord({
        id: 'exact-from-b',
        executionId: 'exec-b',
        sessionId: 'sess-exact-first',
        timestamp: new Date(2026, 11, 22, 10, 40, 0).toISOString(),
        localDate: '2026-12-22',
        localMonth: '2026-12',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
    ];

    const week = buildUsageDashboard(
      records,
      { range: 'week', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(week.errors!.totalFailed).toBe(2);
    expect(week.errors!.byReason).toEqual([
      { reason: MODEL_FAILURE_REASON_RATE_LIMITED, count: 2, share: 1 },
    ]);
    expect(week.summary.requests).toBe(2);
  });

  it('counts error-ledger sessions in summary and daily sessions before a run summary is persisted', () => {
    const now = new Date(2026, 6, 15, 18, 0, 0);
    const errorRecords: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'err-session-only',
        sessionId: 'sess-error-only',
        timestamp: new Date(2026, 6, 15, 10, 0, 0).toISOString(),
        localDate: '2026-07-15',
        localMonth: '2026-07',
      }),
    ];
    const dashboard = buildUsageDashboard(
      [],
      { range: 'today', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(dashboard.summary.sessions).toBe(1);
    expect(
      dashboard.daily.find((day) => day.date === '2026-07-15')?.sessions,
    ).toBe(1);
  });

  it('does not match a ledger row to a run when both execution IDs differ', () => {
    const now = new Date(2026, 6, 15, 18, 0, 0);
    const records: UsageSummaryRecord[] = [
      makeRecord({
        sessionId: 'sess-mismatch',
        runScoped: true,
        startTime: new Date(2026, 6, 15, 10, 0, 0).getTime(),
        timestamp: new Date(2026, 6, 15, 11, 0, 0).getTime(),
        requestExecutionIds: ['exec-a'],
        models: {
          'qwen3-coder': {
            requests: 1,
            errors: 1,
            inputTokens: 100,
            outputTokens: 50,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 150,
          },
        },
      }),
    ];
    const errorRecords: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'other-exec',
        executionId: 'exec-b',
        sessionId: 'sess-mismatch',
        timestamp: new Date(2026, 6, 15, 10, 30, 0).toISOString(),
        localDate: '2026-07-15',
        localMonth: '2026-07',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
    ];

    const dashboard = buildUsageDashboard(
      records,
      { range: 'today', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(dashboard.errors!.totalFailed).toBe(2);
    expect(dashboard.summary.requests).toBe(dashboard.errors!.totalRequests);
    expect(dashboard.summary.requests).toBe(2);
    expect(
      dashboard.errors!.byReason.find((r) => r.reason === 'rate_limited')
        ?.share,
    ).toBe(0.5);
    expect(
      dashboard.errors!.byReason.find((r) => r.reason === 'unknown')?.share,
    ).toBe(0.5);
  });

  it('keeps errorRate <= 1 when live ledger errors precede session record flush', async () => {
    const now = new Date(2026, 6, 15, 18, 0, 0);
    const errorRecords: ApiErrorLedgerRecord[] = [
      makeErrorRecord({
        id: 'live-1',
        localDate: '2026-07-15',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
      makeErrorRecord({
        id: 'live-2',
        localDate: '2026-07-15',
        model: 'qwen3-coder',
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
    ];

    const dashboard = buildUsageDashboard(
      [],
      { range: 'today', errorRecords },
      undefined,
      undefined,
      now,
    );
    expect(dashboard.errors!.totalFailed).toBe(2);
    expect(dashboard.errors!.totalRequests).toBe(2);
    expect(dashboard.errors!.errorRate).toBe(1);
    expect(dashboard.summary.requests).toBe(2);
    expect(dashboard.summary.requests).toBe(dashboard.errors!.totalRequests);
    expect(dashboard.errors!.byModel[0]).toMatchObject({
      model: 'qwen3-coder',
      failed: 2,
      requests: 2,
      errorRate: 1,
    });
    const hourly = await loadUsageHourly(
      { records: [], ledgerDaily: new Map(), errorRecords },
      dashboard,
    );
    expect(hourly.partial).toBe(false);
  });

  it('filters expired quota windows and omits quotaWindows when none are active', () => {
    const now = new Date('2026-07-15T12:00:00.000Z');
    const windows: UsageQuotaWindow[] = [
      {
        id: 'expired',
        provider: 'openai',
        window: 'cooldown',
        status: 'throttled',
        resetAt: '2026-07-15T11:59:00.000Z',
        observedAt: '2026-07-15T11:55:00.000Z',
        source: 'retry_after',
      },
      {
        id: 'active',
        provider: 'anthropic',
        model: 'claude-sonnet',
        window: '5h',
        utilization: 0.85,
        status: 'warning',
        resetAt: '2026-07-15T15:00:00.000Z',
        observedAt: '2026-07-15T11:58:00.000Z',
        source: 'ratelimit_headers',
      },
    ];

    const withActive = buildUsageDashboard(
      [],
      { range: 'today', quotaWindows: windows },
      undefined,
      undefined,
      now,
    );
    expect(withActive.quotaWindows).toHaveLength(1);
    expect(withActive.quotaWindows![0]?.id).toBe('active');

    const withOnlyExpired = buildUsageDashboard(
      [],
      { range: 'today', quotaWindows: [windows[0]!] },
      undefined,
      undefined,
      now,
    );
    expect(withOnlyExpired.quotaWindows).toBeUndefined();
  });

  it('loads error records and quota windows through the no-roots loadUsageDashboard path', async () => {
    const now = new Date();
    const futureReset = new Date(now.getTime() + 3600_000).toISOString();
    const prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = tempRoot;
    const fakeConfig = {
      getSessionId: () => 'sess-no-roots',
      getUsageStatisticsEnabled: () => true,
    } as unknown as Config;
    try {
      await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
        await recordApiErrorFromEvent(
          fakeConfig,
          new ApiErrorEvent({
            executionId: 'no-roots-exec',
            model: 'qwen3-coder',
            durationMs: 150,
            promptId: 'p1',
            authType: 'qwen-oauth',
            errorMessage: 'rate limited',
            statusCode: 429,
            failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
          }),
          'sess-no-roots',
          now,
        );
        await recordQuotaWindowSignals(
          [
            {
              id: 'qwen-oauth||weekly',
              provider: 'qwen-oauth',
              tier: 'pro',
              window: 'weekly',
              utilization: 1,
              status: 'exhausted',
              resetAt: futureReset,
              observedAt: now.toISOString(),
              source: 'subscription_quota',
            },
          ],
          now,
        );
        const dashboard = await loadUsageDashboard({ range: 'today' });
        expect(dashboard.errors?.totalFailed).toBeGreaterThan(0);
        expect(dashboard.errors?.byReason[0]?.reason).toBe(
          MODEL_FAILURE_REASON_RATE_LIMITED,
        );
        expect(
          dashboard.quotaWindows?.some(
            (window) => window.id === 'qwen-oauth||weekly',
          ),
        ).toBe(true);
      });
    } finally {
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
    }
  });

  it('loads persisted error ledger and active quota windows via loadUsageDashboardSources and isolates the canonical global root', async () => {
    const now = new Date();
    const futureReset = new Date(now.getTime() + 3600_000).toISOString();
    const globalRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-dash-global-'),
    );
    const prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = globalRoot;
    const fakeConfig = {
      getSessionId: () => 'sess-e2e',
      getUsageStatisticsEnabled: () => true,
    } as unknown as Config;

    try {
      await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
        await recordApiErrorFromEvent(
          fakeConfig,
          new ApiErrorEvent({
            executionId: 'e2e-exec-1',
            model: 'qwen3-coder',
            durationMs: 250,
            promptId: 'p1',
            authType: 'qwen-oauth',
            errorMessage: 'quota exhausted',
            statusCode: 402,
            failureReason: MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
          }),
          'sess-e2e',
          now,
        );
        await recordQuotaWindowSignals(
          [
            {
              id: 'qwen-oauth||weekly',
              provider: 'qwen-oauth',
              tier: 'pro',
              window: 'weekly',
              utilization: 1,
              status: 'exhausted',
              resetAt: futureReset,
              observedAt: now.toISOString(),
              source: 'subscription_quota',
            },
          ],
          now,
        );
      });

      await Storage.runWithResolvedRuntimeBaseDir(globalRoot, async () => {
        await recordApiErrorFromEvent(
          fakeConfig,
          new ApiErrorEvent({
            executionId: 'untrusted-exec',
            model: 'secret-model',
            durationMs: 100,
            promptId: 'p2',
            authType: 'openai',
            errorMessage: 'should not leak',
            statusCode: 500,
            failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
          }),
          'sess-untrusted',
          now,
        );
        await recordQuotaWindowSignals(
          [
            {
              id: 'openai|secret-model|cooldown',
              provider: 'openai',
              model: 'secret-model',
              window: 'cooldown',
              status: 'throttled',
              resetAt: futureReset,
              observedAt: now.toISOString(),
              source: 'retry_after',
            },
          ],
          now,
        );
      });

      const sources = await loadUsageDashboardSources([tempRoot]);
      expect(sources.errorRecords).toHaveLength(1);
      expect(sources.errorRecords![0]?.executionId).toBe('e2e-exec-1');
      expect(sources.quotaWindows).toHaveLength(1);
      expect(sources.quotaWindows![0]?.id).toBe('qwen-oauth||weekly');

      const dashboard = buildUsageDashboard(
        sources.records,
        {
          range: 'today',
          errorRecords: sources.errorRecords,
          quotaWindows: sources.quotaWindows,
        },
        sources.ledgerDaily,
        sources.runtimeScopes,
        now,
      );
      expect(dashboard.errors?.totalFailed).toBe(1);
      expect(dashboard.errors?.byReason[0]?.reason).toBe(
        MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
      );
      expect(dashboard.quotaWindows?.[0]?.id).toBe('qwen-oauth||weekly');
    } finally {
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      await fs.rm(globalRoot, { recursive: true, force: true });
    }
  });
});
