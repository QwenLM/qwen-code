/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type {
  UsageDashboardProgress,
  UsageDashboardSources,
  UsageHourly,
} from '@qwen-code/qwen-code-core/services/usage-dashboard-service.js';
import type { UsageSummaryRecord } from '@qwen-code/qwen-code-core/services/usageHistoryService.js';
import { registerUsageStatsRoutes } from './usage-stats.js';

function makeSources(tokens = 100): UsageDashboardSources {
  const now = Date.now();
  const rec: UsageSummaryRecord = {
    version: 1,
    sessionId: 'sess-1',
    timestamp: now,
    startTime: now,
    project: '/p',
    durationMs: 0,
    totalLatencyMs: 0,
    models: {
      'qwen3-coder-plus': {
        inputTokens: tokens,
        outputTokens: 20,
        cachedTokens: 10,
        thoughtsTokens: 0,
        totalTokens: tokens + 20,
        requests: 1,
        totalLatencyMs: 0,
      },
    },
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
  };
  return { records: [rec], ledgerDaily: new Map() };
}

function makeHourly(): UsageHourly {
  return {
    date: '2026-12-22',
    hours: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      status: 'past' as const,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      requests: 0,
      sessions: 0,
      models: [],
    })),
    partial: false,
  };
}

describe('GET /usage/dashboard/progress', () => {
  it('returns { active: false } with Cache-Control: no-store when idle', async () => {
    const app = express();
    registerUsageStatsRoutes(app, { loadSources: async () => makeSources() });

    const res = await request(app).get('/usage/dashboard/progress');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ active: false });
  });

  it('exposes live in-flight progress while GET /usage/dashboard is running and clears once settled', async () => {
    const app = express();
    let emit: ((p: UsageDashboardProgress) => void) | undefined;
    let resolveLoad!: (s: UsageDashboardSources) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const loadSources = vi.fn(
      (onProgress?: (p: UsageDashboardProgress) => void) => {
        emit = onProgress;
        markStarted();
        return new Promise<UsageDashboardSources>((resolve) => {
          resolveLoad = resolve;
        });
      },
    );
    registerUsageStatsRoutes(app, { loadSources, cacheTtlMs: 60_000 });

    const dashPromise = Promise.resolve(
      request(app).get('/usage/dashboard?range=week'),
    );
    await started;

    const initial = await request(app).get('/usage/dashboard/progress');
    expect(initial.status).toBe(200);
    expect(initial.body.active).toBe(true);
    expect(initial.body.progress.stage).toBe('history');
    expect(typeof initial.body.progress.elapsedMs).toBe('number');

    emit!({
      stage: 'scanning',
      scannedFiles: 42,
      totalFiles: 200,
      cachedFiles: 120,
      skippedFiles: 15,
      completedRoots: 1,
      totalRoots: 2,
    });

    const mid = await request(app).get('/usage/dashboard/progress');
    expect(mid.status).toBe(200);
    expect(mid.body).toMatchObject({
      active: true,
      progress: {
        stage: 'scanning',
        scannedFiles: 42,
        totalFiles: 200,
        cachedFiles: 120,
        skippedFiles: 15,
        completedRoots: 1,
        totalRoots: 2,
      },
    });

    resolveLoad(makeSources(500));
    const dashRes = await dashPromise;
    expect(dashRes.status).toBe(200);
    expect(dashRes.body.summary.totalTokens).toBe(520);

    const done = await request(app).get('/usage/dashboard/progress');
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ active: false });
  });

  it('reports aggregating stage while hourly aggregation is in flight after sources settle', async () => {
    const app = express();
    let resolveHourly!: (h: UsageHourly) => void;
    let markHourlyStarted!: () => void;
    const hourlyStarted = new Promise<void>((resolve) => {
      markHourlyStarted = resolve;
    });
    registerUsageStatsRoutes(app, {
      loadSources: async () => makeSources(100),
      loadHourly: () => {
        markHourlyStarted();
        return new Promise<UsageHourly>((resolve) => {
          resolveHourly = resolve;
        });
      },
    });

    const dashPromise = Promise.resolve(
      request(app).get('/usage/dashboard?range=today'),
    );
    await hourlyStarted;

    const mid = await request(app).get('/usage/dashboard/progress');
    expect(mid.status).toBe(200);
    expect(mid.body).toMatchObject({
      active: true,
      progress: { stage: 'aggregating' },
    });

    resolveHourly(makeHourly());
    const dashRes = await dashPromise;
    expect(dashRes.status).toBe(200);

    const after = await request(app).get('/usage/dashboard/progress');
    expect(after.body).toEqual({ active: false });
  });
});
