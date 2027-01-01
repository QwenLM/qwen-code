/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  getTokenUsageFilePath,
  type TokenUsageRecord,
} from '@qwen-code/qwen-code-core/services/tokenUsageService.js';
import {
  _flushPendingUsageSummaryCacheWritesForTest,
  _resetReplayCacheForTest,
} from '@qwen-code/qwen-code-core/services/usageHistoryService.js';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as usage from '@qwen-code/qwen-code-core/services/usage-dashboard-service.js';
import { registerUsageStatsRoutes } from './usage-stats.js';

describe('GET /usage/dashboard by local date', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2025, 1, 28, 23, 59, 59));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('updates current and future hours within the same day on a stale snapshot', async ({
    onTestFinished,
  }) => {
    const app = express();
    const loadSources = vi.fn(async () => ({
      records: [],
      ledgerDaily: new Map(),
    }));
    registerUsageStatsRoutes(app, {
      loadSources,
      cacheTtlMs: 60_000,
      staleWhileRevalidateMs: 600_000,
    });
    const spy = vi.spyOn(usage, 'loadUsageHourly');
    onTestFinished(() => {
      spy.mockRestore();
    });
    const get = () =>
      request(app).get('/usage/dashboard?range=today').expect(200);
    vi.setSystemTime(new Date(2025, 1, 28, 10, 59));
    const before = await get();
    expect(before.body.hourly.hours.slice(10, 12)).toMatchObject([
      { status: 'current' },
      { status: 'future' },
    ]);
    vi.setSystemTime(new Date(2025, 1, 28, 10, 59, 30));
    await get();
    expect(spy).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(2025, 1, 28, 11, 1));
    const after = await get();
    expect(after.body.hourly.hours.slice(10, 12)).toMatchObject([
      { status: 'past' },
      { status: 'current' },
    ]);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1]![0]).toBe(spy.mock.calls[0]![0]);
    expect(loadSources).toHaveBeenCalledTimes(2);
  });

  it('shares pending hourly work across heatmap sizes and evicts only the oldest of 32 dates', async ({
    onTestFinished,
  }) => {
    const app = express();
    const loadSources = vi.fn(async () => ({
      records: [],
      ledgerDaily: new Map(),
    }));
    registerUsageStatsRoutes(app, { loadSources });
    const load = usage.loadUsageHourly;
    const spy = vi.spyOn(usage, 'loadUsageHourly');
    onTestFinished(() => {
      spy.mockRestore();
    });
    const get = (day: number, size = 30) => {
      const date = usage.localDateKey(new Date(2025, 1, 28 - day).getTime());
      return request(app)
        .get(`/usage/dashboard?date=${date}&heatmapDays=${size}`)
        .expect(200);
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    spy.mockImplementationOnce(async (...args) => {
      await gate;
      return load(...args);
    });
    const build = vi.spyOn(usage, 'buildUsageDashboard');
    onTestFinished(() => {
      build.mockRestore();
    });
    const pending = Promise.all([get(0), get(0, 60)]);
    try {
      await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(2));
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await pending;
    }
    for (let i = 1; i <= 32; i++) await get(i);
    expect(spy).toHaveBeenCalledTimes(33);
    await get(1);
    expect(spy).toHaveBeenCalledTimes(33);
    await get(0);
    expect(spy).toHaveBeenCalledTimes(34);
    expect(loadSources).toHaveBeenCalledTimes(1);
  });

  it('recomputes yesterday when hourly aggregation crosses midnight', async ({
    onTestFinished,
  }) => {
    const app = express();
    const loadSources = vi.fn(async () => ({
      records: [],
      ledgerDaily: new Map(),
    }));
    registerUsageStatsRoutes(app, { loadSources });
    const load = usage.loadUsageHourly;
    const spy = vi
      .spyOn(usage, 'loadUsageHourly')
      .mockImplementationOnce(async (...args) => {
        const result = await load(...args);
        vi.setSystemTime(new Date(2025, 2, 1));
        return result;
      });
    onTestFinished(() => {
      spy.mockRestore();
    });
    const { body } = await request(app)
      .get('/usage/dashboard?date=yesterday')
      .expect(200);
    expect(body.date).toBe('2025-02-28');
    expect(body.hourly.date).toBe(body.date);
    expect(body.recentDaily.at(-1).date).toBe('2025-03-01');
    expect(loadSources).toHaveBeenCalledTimes(2);
  });

  it('rejects a date that falls outside the window during a cold load', async () => {
    const app = express();
    registerUsageStatsRoutes(app, {
      loadSources: async () => {
        vi.setSystemTime(new Date(2025, 2, 1));
        return { records: [], ledgerDaily: new Map() };
      },
    });
    await request(app).get('/usage/dashboard?date=2024-02-29').expect(400);
  });

  it('does not reuse a load that started before midnight for the next day', async () => {
    const app = express();
    const loadSources = vi.fn(async () => {
      const ledgerDaily = new Map();
      if (new Date().getMonth() === 2) {
        ledgerDaily.set(
          '2025-02-28',
          new Map([
            [
              'late',
              {
                requests: 1,
                inputTokens: 67,
                outputTokens: 10,
                cachedTokens: 0,
                thoughtsTokens: 0,
                totalTokens: 77,
                apiDurationMs: 1,
              },
            ],
          ]),
        );
      }
      vi.setSystemTime(new Date(2025, 2, 1));
      return { records: [], ledgerDaily };
    });
    registerUsageStatsRoutes(app, { loadSources });
    const result = await request(app)
      .get('/usage/dashboard?date=yesterday')
      .expect(200);
    expect(result.body.date).toBe('2025-02-28');
    expect(result.body.summary.totalTokens).toBe(77);
    expect(loadSources).toHaveBeenCalledTimes(2);
    await request(app).get('/usage/dashboard?range=today').expect(200);
    expect(loadSources).toHaveBeenCalledTimes(2);
  });

  it('uses calendar days when the target day skips 23:30 in America/Nuuk', async ({
    onTestFinished,
  }) => {
    vi.stubEnv('TZ', 'America/Nuuk');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    expect(new Date(2026, 2, 28, 23, 30).getDate()).toBe(29);
    const app = express();
    registerUsageStatsRoutes(app, {
      loadSources: async () => ({ records: [], ledgerDaily: new Map() }),
    });
    vi.setSystemTime(new Date(2026, 2, 29, 23, 30));
    const res = await request(app)
      .get('/usage/dashboard?date=yesterday')
      .expect(200);
    expect(res.body.date).toBe('2026-03-28');
    vi.setSystemTime(new Date(2027, 2, 28, 23, 30));
    await request(app).get('/usage/dashboard?date=2026-03-28').expect(200);
  });

  it('isolates selected days and rolls recent history over at local midnight', async () => {
    const app = express();
    const loadSources = vi.fn(async () => ({
      records: [],
      ledgerDaily: new Map(),
    }));
    registerUsageStatsRoutes(app, { loadSources });
    const get = (query: string) =>
      request(app).get(`/usage/dashboard?${query}`).expect(200);

    const oldest = await get('date=2024-02-29');
    expect(oldest.body.date).toBe('2024-02-29');
    expect(oldest.body.daily).toEqual([
      { date: '2024-02-29', tokens: 0, sessions: 0 },
    ]);
    expect(oldest.body.recentDaily).toHaveLength(30);
    expect(oldest.body.recentDaily.at(-1).date).toBe('2025-02-28');
    const selected = await get('range=today&date=2025-02-28');
    expect(selected.body.date).toBe('2025-02-28');
    expect((await get('range=today')).body).not.toHaveProperty('date');

    expect((await get('date=yesterday')).body.date).toBe('2025-02-27');
    vi.setSystemTime(new Date(2025, 2, 1));
    expect((await get('date=yesterday')).body.date).toBe('2025-02-28');
    const next = await get('range=today&date=2025-02-28');
    expect(next.body.date).toBe('2025-02-28');
    expect(next.body.recentDaily.at(-1).date).toBe('2025-03-01');
    expect(loadSources).toHaveBeenCalledTimes(2);
  });

  it('keeps ledger day details separate across the 30-day window', async ({
    onTestFinished,
  }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-date-'));
    const runtime = path.join(home, 'owner');
    vi.stubEnv('QWEN_HOME', home);
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(home, 'ambient'));
    onTestFinished(async () => {
      await _flushPendingUsageSummaryCacheWritesForTest();
      _resetReplayCacheForTest();
      usage._resetDashboardCompletedMonthCacheForTest();
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    });

    vi.setSystemTime(new Date(2025, 1, 28, 18, 30));
    const days = [
      { date: '2025-01-30', model: 'first', tokens: 110, sessions: 1 },
      { date: '2025-02-27', model: 'yesterday', tokens: 420, sessions: 2 },
      { date: '2025-02-28', model: 'today', tokens: 310, sessions: 1 },
    ];
    const append = (entries: typeof days) =>
      Storage.runWithResolvedRuntimeBaseDir(runtime, () => {
        for (const { date, model, tokens, sessions } of entries) {
          const localMonth = date.slice(0, 7);
          const file = getTokenUsageFilePath(localMonth);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          const rows = Array.from({ length: sessions }, (_, i) => ({
            model,
            sessionId: `${model}-${i}`,
            time: '12:00',
            totalTokens: tokens / sessions,
          }));
          if (model === 'today') {
            rows[0].totalTokens = 120;
            rows.push(
              { ...rows[0], time: '18:05', totalTokens: 90 },
              { ...rows[0], time: '18:15', model: 'second', totalTokens: 100 },
            );
          }
          for (const entry of rows) {
            const row: TokenUsageRecord = {
              schemaVersion: 1,
              id: `${entry.sessionId}-${entry.time}`,
              sessionId: entry.sessionId,
              timestamp: new Date(`${date}T${entry.time}:00`).toISOString(),
              localDate: date,
              localMonth,
              model: entry.model,
              authType: 'openai',
              source: 'main',
              inputTokens: entry.totalTokens - 10,
              outputTokens: 10,
              totalTokens: entry.totalTokens,
              cachedTokens: 20,
              thoughtsTokens: 0,
              apiDurationMs: 50,
            };
            fs.appendFileSync(file, JSON.stringify(row) + '\n');
          }
        }
      });

    append(days);
    const app = express();
    registerUsageStatsRoutes(app, {
      getLedgerRuntimeBaseDirs: () => [runtime],
    });
    const get = (query: string) =>
      request(app).get(`/usage/dashboard?${query}`).expect(200);
    const { body } = await get('range=today');
    expect(body.summary).toMatchObject({ totalTokens: 310, sessions: 1 });
    expect(body.models).toMatchObject([
      { model: 'today', totalTokens: 210 },
      { model: 'second', totalTokens: 100 },
    ]);
    expect(body.recentDaily).toHaveLength(30);
    const recent = body.recentDaily;
    expect([recent[0], recent[28], recent[29]]).toEqual(
      days.map(({ date, tokens, sessions }) => ({ date, tokens, sessions })),
    );
    for (const { date, model, tokens, sessions } of days) {
      const today = model === 'today';
      const detail = await get(`date=${date}`);
      expect(detail.body).toMatchObject({
        date,
        summary: {
          totalTokens: tokens,
          sessions,
          requests: today ? 3 : sessions,
        },
        models: today
          ? body.models
          : [{ model, totalTokens: tokens, share: 1 }],
        daily: [{ date, tokens, sessions }],
        recentDaily: body.recentDaily,
        hourly: { date, partial: false },
      });
      const { hours } = detail.body.hourly;
      expect(hours).toHaveLength(24);
      expect(hours[12]).toMatchObject({
        hour: 12,
        status: 'past',
        totalTokens: today ? 120 : tokens,
        sessions,
        requests: sessions,
        models: [{ model, totalTokens: today ? 120 : tokens }],
      });
      if (today) {
        expect(hours[18]).toEqual({
          hour: 18,
          status: 'current',
          totalTokens: 190,
          inputTokens: 170,
          outputTokens: 20,
          cachedTokens: 40,
          sessions: 1,
          requests: 2,
          models: [
            { model: 'second', totalTokens: 100 },
            { model: 'today', totalTokens: 90 },
          ],
        });
        expect(hours[19]).toMatchObject({ status: 'future', totalTokens: 0 });
      } else {
        expect(hours[18]).toMatchObject({ status: 'past', totalTokens: 0 });
      }
    }
    for (const range of ['week', 'month']) {
      expect((await get(`range=${range}`)).body).not.toHaveProperty('hourly');
    }
    append([{ date: '2025-02-28', model: 'late', tokens: 77, sessions: 1 }]);
    expect((await get('range=today')).body.summary.totalTokens).toBe(310);
    vi.setSystemTime(new Date(2025, 2, 1));
    const yesterday = await get('date=yesterday');
    expect(yesterday.body.summary.totalTokens).toBe(387);
    expect(yesterday.body.recentDaily.at(-2).tokens).toBe(387);
    expect(yesterday.body.hourly.partial).toBe(false);
    expect(yesterday.body.hourly.hours[12].totalTokens).toBe(197);
    expect(yesterday.body.hourly.hours[18]).toMatchObject({
      status: 'past',
      totalTokens: 190,
    });
  });

  it.each([
    '',
    '2025-2-28',
    '2024-02-28',
    '2024-04-31',
    '2025-03-01',
    '2025-02-28&date=2025-02-27',
    '2025-02-28&range=week',
    '2025-02-28&range=month',
    '2025-02-28&range=invalid',
  ])('rejects date=%s before loading history', async (date) => {
    const app = express();
    const loadSources = vi.fn(async () => ({
      records: [],
      ledgerDaily: new Map(),
    }));
    registerUsageStatsRoutes(app, { loadSources });
    await request(app).get(`/usage/dashboard?date=${date}`).expect(400);
    expect(loadSources).not.toHaveBeenCalled();
  });
});
