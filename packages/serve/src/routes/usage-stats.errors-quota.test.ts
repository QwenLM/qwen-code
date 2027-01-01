/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsageDashboardSources } from '@qwen-code/qwen-code-core/services/usage-dashboard-service.js';
import { localDateKey } from '@qwen-code/qwen-code-core/services/usage-dashboard-service.js';
import { registerUsageStatsRoutes } from './usage-stats.js';

describe('GET /usage/dashboard errors and quotaWindows', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns structured errors and filters expired quotaWindows across SWR cache hits', async () => {
    vi.useFakeTimers();
    const baseTime = new Date(2026, 6, 15, 10, 0, 0);
    vi.setSystemTime(baseTime);
    const today = localDateKey(baseTime.getTime());

    const sources: UsageDashboardSources = {
      records: [],
      ledgerDaily: new Map(),
      errorRecords: [
        {
          schemaVersion: 1,
          id: 'err-1',
          timestamp: baseTime.toISOString(),
          localDate: today,
          localMonth: today.slice(0, 7),
          sessionId: 's1',
          model: 'qwen3-coder',
          authType: 'qwen-oauth',
          failureReason: 'rate_limited',
          statusCode: 429,
          durationMs: 150,
        },
      ],
      quotaWindows: [
        {
          id: 'openai|gpt-4.1|cooldown',
          provider: 'openai',
          model: 'gpt-4.1',
          window: 'cooldown',
          status: 'throttled',
          resetAt: new Date(baseTime.getTime() + 20_000).toISOString(),
          observedAt: baseTime.toISOString(),
          source: 'retry_after',
        },
        {
          id: 'qwen-oauth||weekly',
          provider: 'qwen-oauth',
          tier: 'pro',
          window: 'weekly',
          utilization: 1,
          status: 'exhausted',
          resetAt: new Date(baseTime.getTime() + 3_600_000).toISOString(),
          observedAt: baseTime.toISOString(),
          source: 'subscription_quota',
        },
      ],
    };

    const loadSources = vi.fn(async () => sources);
    const app = express();
    registerUsageStatsRoutes(app, { loadSources, cacheTtlMs: 60_000 });

    const first = await request(app).get('/usage/dashboard?range=today');
    expect(first.status).toBe(200);
    expect(first.body.errors.totalFailed).toBe(1);
    expect(first.body.errors.byReason).toEqual([
      { reason: 'rate_limited', count: 1, share: 1 },
    ]);
    expect(first.body.quotaWindows).toHaveLength(2);

    // Advance 30s (still within the 60s cache TTL, past the 20s cooldown).
    vi.advanceTimersByTime(30_000);
    const second = await request(app).get('/usage/dashboard?range=today');
    expect(second.status).toBe(200);
    expect(loadSources).toHaveBeenCalledTimes(1);
    expect(second.body.dataAsOf).toBe(baseTime.toISOString());
    expect(second.body.serverTime).toBe(new Date().toISOString());
    expect(second.body.quotaWindows).toHaveLength(1);
    expect(second.body.quotaWindows[0].id).toBe('qwen-oauth||weekly');
  });
});
