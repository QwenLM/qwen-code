/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  compareModelsByHealth,
  formatModelHealthCompact,
  formatModelHealthMetric,
  formatModelHealthTooltip,
  isBaselineOnlyModelHealth,
  sortModelsByHealthFlat,
  type WebShellModelRouteHealth,
} from './model-health';

const NOW = 1_700_000_120_000;

function makeHealth(
  overrides: Partial<WebShellModelRouteHealth>,
): WebShellModelRouteHealth {
  return {
    routeKey: 'openai/deepseek-v4.1-flash',
    authType: 'openai',
    modelId: 'deepseek-v4.1-flash',
    source: 'local',
    status: 'healthy',
    activeSessions: 0,
    updatedAt: NOW - 10_000,
    ...overrides,
  };
}

describe('model-health formatting and sorting', () => {
  it('formats compact summaries and tooltips clearly for both provider-reported and local observations in zh-CN and en', () => {
    const providerFast = makeHealth({
      source: 'provider',
      status: 'healthy',
      outputTokensPerSec: 94.6,
      generationTokensPerSec: 140,
      ttftP50Ms: 420,
      errorRate: 0.01,
      activeSessions: 3,
      note: 'Primary pool healthy',
    });

    expect(formatModelHealthCompact(providerFast, 'zh-CN', NOW)).toBe(
      '95 tok/s · 0.4s · 3活跃',
    );
    expect(formatModelHealthCompact(providerFast, 'en', NOW)).toBe(
      '95 tok/s · 0.4s · 3 active',
    );

    const zhTooltip = formatModelHealthTooltip(providerFast, 'zh-CN', NOW);
    expect(zhTooltip).toContain('来源：Model Provider 提供');
    expect(zhTooltip).toContain('95 tok/s');
    expect(zhTooltip).toContain('TTFT P50：0.4s');
    expect(zhTooltip).toContain('纯生成速度：140 tok/s');
    expect(zhTooltip).toContain('近 5 分钟活跃会话：3');
    expect(zhTooltip).toContain('提供方说明：Primary pool healthy');

    const localFault = makeHealth({
      source: 'provider',
      status: 'unhealthy',
      localFaultOverride: true,
      outputTokensPerSec: 88,
      lastError: {
        at: NOW - 120_000,
        statusCode: 403,
        failureReason: 'permission_denied',
      },
      local: {
        source: 'local',
        status: 'unhealthy',
        errors: 2,
        requests: 2,
        updatedAt: NOW - 120_000,
      },
    });
    expect(formatModelHealthCompact(localFault, 'zh-CN', NOW)).toBe(
      '403×2 · 2分钟前',
    );
    const faultTooltip = formatModelHealthTooltip(localFault, 'zh-CN', NOW);
    expect(faultTooltip).toContain('来源：Model Provider 提供');
    expect(faultTooltip).toContain('本机近期检测到故障');
    expect(faultTooltip).toContain('HTTP 403');
  });

  it('formats a single inline metric and leaves unknown routes blank', () => {
    expect(
      formatModelHealthMetric(
        makeHealth({ status: 'healthy', outputTokensPerSec: 94.6 }),
        'en',
      ),
    ).toBe('95 tok/s');
    expect(
      formatModelHealthMetric(
        makeHealth({
          status: 'unhealthy',
          errors: 3,
          lastError: { at: NOW, statusCode: 403 },
        }),
        'en',
      ),
    ).toBe('403×3');
    expect(
      formatModelHealthMetric(
        makeHealth({ status: 'unknown', activeSessions: 0 }),
        'zh-CN',
      ),
    ).toBe('');
  });

  it('sorts healthy fastest models first, keeps unknown ahead of unhealthy, and puts disabled last', () => {
    const items = [
      { id: 'failing-403' },
      { id: 'disabled-model', disabled: true },
      { id: 'slow-degraded' },
      { id: 'unknown-backup' },
      { id: 'healthy-medium' },
      { id: 'healthy-fastest' },
    ];
    const healthById = new Map<string, WebShellModelRouteHealth>([
      [
        'failing-403',
        makeHealth({
          status: 'unhealthy',
          lastError: { at: NOW - 30_000, statusCode: 403 },
        }),
      ],
      [
        'slow-degraded',
        makeHealth({
          status: 'degraded',
          outputTokensPerSec: 18,
          ttftP50Ms: 3200,
        }),
      ],
      [
        'healthy-medium',
        makeHealth({
          status: 'healthy',
          outputTokensPerSec: 45,
          ttftP50Ms: 900,
        }),
      ],
      [
        'healthy-fastest',
        makeHealth({
          source: 'provider',
          status: 'healthy',
          outputTokensPerSec: 110,
          ttftP50Ms: 350,
        }),
      ],
    ]);

    const sorted = compareModelsByHealth(items, healthById).map((i) => i.id);
    expect(sorted).toEqual([
      'healthy-fastest',
      'healthy-medium',
      'slow-degraded',
      'unknown-backup',
      'failing-403',
      'disabled-model',
    ]);

    const sectioned = sortModelsByHealthFlat(
      [
        { id: 'healthy-medium', section: 'model.favorites' },
        { id: 'healthy-fastest', section: 'model.section' },
      ],
      healthById,
    );
    expect(sectioned.map((item) => item.id)).toEqual([
      'healthy-fastest',
      'healthy-medium',
    ]);
    expect(sectioned.every((item) => item.flat)).toBe(true);
    expect(
      sectioned.find((item) => item.id === 'healthy-medium')?.section,
    ).toBe('model.favorites');
  });

  it('localizes every core failure reason and shows local error counts under localFaultOverride', () => {
    const serviceUnavailable = makeHealth({
      source: 'provider',
      status: 'degraded',
      lastError: {
        at: NOW - 60_000,
        failureReason: 'service_unavailable',
      },
    });
    const zhUnavailable = formatModelHealthTooltip(
      serviceUnavailable,
      'zh-CN',
      NOW,
    );
    expect(zhUnavailable).toContain('服务不可用');
    expect(zhUnavailable).not.toContain('service_unavailable');

    const unknownReason = makeHealth({
      source: 'provider',
      status: 'degraded',
      lastError: { at: NOW - 60_000, failureReason: 'unknown' },
    });
    const zhUnknown = formatModelHealthTooltip(unknownReason, 'zh-CN', NOW);
    expect(zhUnknown).toContain('未知错误');
    expect(zhUnknown).not.toContain(' unknown');

    const overridden = makeHealth({
      source: 'provider',
      status: 'unhealthy',
      errors: 0,
      requests: 50,
      localFaultOverride: true,
      lastError: { at: NOW - 120_000, statusCode: 403 },
      local: {
        source: 'local',
        status: 'unhealthy',
        errors: 2,
        requests: 2,
        updatedAt: NOW - 120_000,
      },
    });
    const tooltip = formatModelHealthTooltip(overridden, 'en', NOW);
    expect(tooltip).toContain('Errors: 2/2 (100%)');
    expect(tooltip).not.toContain('Errors: 0/50');
  });

  it('formats TTFT P50/P95, retry rate, cache read rate, and 24h baseline-only routes', () => {
    const rich = makeHealth({
      source: 'local',
      status: 'healthy',
      outputTokensPerSec: 84,
      ttftP50Ms: 420,
      ttftP95Ms: 1280,
      retryRate: 0.125,
      retries: 2,
      requests: 16,
      errors: 0,
      cacheReadRate: 0.78,
      sampleCount: 16,
    });
    const zhRich = formatModelHealthTooltip(rich, 'zh-CN', NOW);
    expect(zhRich).toContain('首字 TTFT P50：0.4s / P95：1.3s');
    expect(zhRich).toContain('重试：2/16 (13%)');
    expect(zhRich).toContain('缓存命中率：78%');

    const enRich = formatModelHealthTooltip(rich, 'en', NOW);
    expect(enRich).toContain('TTFT P50: 0.4s / P95: 1.3s');
    expect(enRich).toContain('Retries: 2/16 (13%)');
    expect(enRich).toContain('Cache read: 78%');

    const baselineOnly = makeHealth({
      status: 'unknown',
      activeSessions: 0,
      baseline: {
        windowMs: 86_400_000,
        updatedAt: NOW - 1_800_000,
        outputTokensPerSec: 52.4,
        ttftP50Ms: 500,
        ttftP95Ms: 1400,
        errorRate: 0.05,
        retryRate: 0.1,
        cacheReadRate: 0.72,
        requests: 20,
        sampleCount: 19,
      },
    });
    expect(isBaselineOnlyModelHealth(baselineOnly)).toBe(true);
    expect(formatModelHealthMetric(baselineOnly, 'zh-CN')).toBe('~52 tok/s');
    expect(formatModelHealthMetric(baselineOnly, 'en')).toBe('~52 tok/s');

    const zhBaseTooltip = formatModelHealthTooltip(baselineOnly, 'zh-CN', NOW);
    expect(zhBaseTooltip).toContain('历史基线 (24h)，暂无近 15 分钟实时流量');
    expect(zhBaseTooltip).toContain('52 tok/s');
    expect(zhBaseTooltip).toContain('P95：1.4s');
    expect(zhBaseTooltip).toContain('缓存命中率：72%');
    expect(zhBaseTooltip).toContain('重试率：10%');

    const enBaseTooltip = formatModelHealthTooltip(baselineOnly, 'en', NOW);
    expect(enBaseTooltip).toContain(
      'Historical baseline (24h) · No live traffic in last 15m',
    );
    expect(enBaseTooltip).toContain('Cache read: 72%');

    // Baseline-only routes stay in unknown tier (below healthy) and rank by baseline speed.
    const ordered = compareModelsByHealth(
      [{ id: 'base-slow' }, { id: 'base-fast' }, { id: 'live-ok' }],
      new Map<string, WebShellModelRouteHealth>([
        [
          'base-slow',
          makeHealth({
            status: 'unknown',
            baseline: {
              windowMs: 86_400_000,
              updatedAt: NOW - 1_800_000,
              outputTokensPerSec: 25,
              requests: 4,
              sampleCount: 4,
            },
          }),
        ],
        ['base-fast', baselineOnly],
        [
          'live-ok',
          makeHealth({
            status: 'healthy',
            outputTokensPerSec: 30,
          }),
        ],
      ]),
    );
    expect(ordered.map((item) => item.id)).toEqual([
      'live-ok',
      'base-fast',
      'base-slow',
    ]);
  });

  it('shows P50 / P95 when equal across multiple samples and single P50 for a single sample', () => {
    const multiSampleEqual = makeHealth({
      source: 'local',
      status: 'healthy',
      outputTokensPerSec: 80,
      ttftP50Ms: 500,
      ttftP95Ms: 500,
      sampleCount: 3,
      requests: 3,
    });
    expect(formatModelHealthTooltip(multiSampleEqual, 'en', NOW)).toContain(
      'TTFT P50: 0.5s / P95: 0.5s',
    );
    expect(formatModelHealthTooltip(multiSampleEqual, 'zh-CN', NOW)).toContain(
      '首字 TTFT P50：0.5s / P95：0.5s',
    );

    const singleSampleEqual = makeHealth({
      source: 'local',
      status: 'healthy',
      outputTokensPerSec: 80,
      ttftP50Ms: 500,
      ttftP95Ms: 500,
      sampleCount: 1,
      requests: 1,
    });
    const singleTooltip = formatModelHealthTooltip(
      singleSampleEqual,
      'en',
      NOW,
    );
    expect(singleTooltip).toContain('TTFT P50: 0.5s');
    expect(singleTooltip).not.toContain('P95:');
  });
});
