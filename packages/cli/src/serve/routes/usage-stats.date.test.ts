/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerUsageStatsRoutes } from './usage-stats.js';

describe('GET /usage/dashboard by local date', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2025, 1, 28, 23, 59, 59));
  });

  afterEach(() => {
    vi.useRealTimers();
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

    vi.setSystemTime(new Date(2025, 2, 1));
    const next = await get('range=today&date=2025-02-28');
    expect(next.body.date).toBe('2025-02-28');
    expect(next.body.recentDaily.at(-1).date).toBe('2025-03-01');
    expect(loadSources).toHaveBeenCalledTimes(1);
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
