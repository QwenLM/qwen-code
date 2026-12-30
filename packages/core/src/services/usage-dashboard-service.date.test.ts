/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  getTokenUsageFilePath,
  loadTokenUsageDailyByModel,
  type TokenUsageRecord,
} from './tokenUsageService.js';
import { buildUsageDashboard } from './usage-dashboard-service.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

function record(timestamp: number, sessionId: string): UsageSummaryRecord {
  return {
    version: 1,
    timestamp,
    startTime: timestamp,
    sessionId,
    project: '/project',
    durationMs: 0,
    totalLatencyMs: 0,
    models: {},
    tools: { totalCalls: 1, totalSuccess: 1, totalFail: 0, byName: {} },
    files: { linesAdded: 3, linesRemoved: 1 },
    skills: {
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: { [sessionId]: { count: 1, success: 1, fail: 0 } },
    },
  };
}

describe('usage dashboard local day selection', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('isolates local-day records and ledger sessions while keeping recent history anchored to today', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 2, 9, 12));
    const date = '2026-03-08';
    const start = new Date(2026, 2, 8).getTime();
    const next = new Date(2026, 2, 9).getTime();
    const records = [
      record(start - 1, 'before'),
      record(start, 'selected'),
      record(next - 1, 'selected'),
      record(next, 'today'),
    ];
    const rows: TokenUsageRecord[] = ['selected', 'ledger', 'today'].map(
      (sessionId, i): TokenUsageRecord => ({
        schemaVersion: 1,
        id: sessionId,
        executionId: sessionId,
        timestamp: new Date(i === 2 ? next : start).toISOString(),
        localDate: i === 2 ? '2026-03-09' : date,
        localMonth: '2026-03',
        sessionId,
        model: i === 2 ? 'other' : 'chosen',
        authType: 'openai',
        source: 'main',
        inputTokens: 100,
        outputTokens: 0,
        cachedTokens: 25,
        thoughtsTokens: 0,
        totalTokens: 100,
        apiDurationMs: 10,
      }),
    );
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-date-'));
    try {
      const ledger = await Storage.runWithResolvedRuntimeBaseDir(root, () => {
        const file = getTokenUsageFilePath('2026-03');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          file,
          rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
        );
        return loadTokenUsageDailyByModel(date);
      });
      const selected = buildUsageDashboard(records, { date }, ledger);
      expect(selected.date).toBe(date);
      expect(selected.summary).toMatchObject({
        sessions: 2,
        requests: 2,
        totalTokens: 200,
        toolCalls: 2,
        linesAdded: 6,
        linesRemoved: 2,
      });
      expect(selected.models.map((m) => m.model)).toEqual(['chosen']);
      expect(selected.skills).toEqual([{ name: 'selected', count: 2 }]);
      expect(selected.daily).toEqual([{ date, tokens: 200, sessions: 2 }]);
      expect(selected.recentDaily).toHaveLength(30);
      expect(selected.recentDaily?.[0]).toEqual({
        date: '2026-02-08',
        tokens: 0,
        sessions: 0,
      });
      expect(selected.recentDaily?.at(-2)).toEqual(selected.daily[0]);
      expect(selected.heatmap[date]?.cacheReadRate).toBe(0.25);
      const today = buildUsageDashboard(records, {}, ledger);
      expect(today).not.toHaveProperty('date');
      expect(today.daily).toEqual([
        { date: '2026-03-09', tokens: 100, sessions: 1 },
      ]);
      expect(selected.recentDaily?.at(-1)).toEqual(today.daily[0]);
      expect(selected.heatmap).toEqual(today.heatmap);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['today', 'week', 'all'] as const)(
    'counts early sessions on the first calendar day of the %s series',
    (range) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 3, 2, 17));
      const records = [
        record(new Date(2026, 0, 1, 0, 30).getTime(), 'chart-boundary'),
        record(new Date(2026, 2, 4, 0, 30).getTime(), 'recent-boundary'),
      ];
      const result = buildUsageDashboard(records, { range });
      expect(result.recentDaily?.[0]).toMatchObject({
        date: '2026-03-04',
        sessions: 1,
      });
      if (range === 'all') {
        expect(result.daily[0]).toMatchObject({
          date: '2026-01-01',
          sessions: 1,
        });
      }
    },
  );

  it('keeps an empty day outside the daily chart cap as a single point', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 2, 12));
    const date = '2025-11-02';
    const selected = buildUsageDashboard([record(Date.now(), 'today')], {
      date,
      heatmapDays: 1,
    });
    expect(selected.daily).toEqual([{ date, tokens: 0, sessions: 0 }]);
    expect(selected.skills).toEqual([]);
    expect(selected.recentDaily).toHaveLength(30);
    expect(selected.recentDaily?.[0]?.date).toBe('2026-10-04');
    expect(selected.recentDaily?.at(-1)?.sessions).toBe(1);
  });
});
