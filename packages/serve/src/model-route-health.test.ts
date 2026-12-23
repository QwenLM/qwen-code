/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  resolveModelRouteKey,
  type ModelRouteHealthEvent,
} from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import {
  MODEL_FAILURE_REASON_PERMISSION_DENIED,
  MODEL_FAILURE_REASON_RATE_LIMITED,
} from '@qwen-code/qwen-code-core/telemetry/constants.js';
import { ModelRouteHealthTracker } from './model-route-health.js';

function makeEvent(
  overrides: Partial<ModelRouteHealthEvent> & {
    kind: 'success' | 'error';
    routeKey: string;
    timestamp: number;
  },
): ModelRouteHealthEvent {
  return {
    authType: 'openai',
    modelId: 'deepseek-v4.1-flash',
    durationMs: 1000,
    ...overrides,
  };
}

describe('ModelRouteHealthTracker', () => {
  it('computes sliding-window speed, TTFT P50, error grading, and expires stale events', () => {
    let now = 1_700_000_000_000;
    const tracker = new ModelRouteHealthTracker({
      windowMs: 15 * 60 * 1000,
      now: () => now,
    });
    const fastKey = resolveModelRouteKey(
      'openai',
      'deepseek-v4.1-flash',
      'https://fast.example/v1',
    );
    const slowKey = resolveModelRouteKey(
      'openai',
      'deepseek-v4.1-flash',
      'https://slow.example/v1',
    );
    const failingKey = resolveModelRouteKey(
      'anthropic',
      'DeepSeek/deepseek-v4.1-flash',
      'https://idealab.example/v1',
    );

    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey: fastKey,
        endpointHost: 'fast.example',
        sessionId: 's1',
        timestamp: now,
        durationMs: 1200,
        ttftMs: 400,
        generationMs: 800,
        outputTokens: 120,
      }),
    );
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey: fastKey,
        endpointHost: 'fast.example',
        sessionId: 's2',
        timestamp: now + 1000,
        durationMs: 2000,
        ttftMs: 800,
        generationMs: 1200,
        outputTokens: 200,
      }),
    );

    // Slow provider: slow TTFT (>= 6s) and low throughput (< 12 tok/s) -> degraded.
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey: slowKey,
        endpointHost: 'slow.example',
        sessionId: 's3',
        timestamp: now + 1000,
        durationMs: 12000,
        ttftMs: 7000,
        generationMs: 5000,
        outputTokens: 60,
      }),
    );

    // Hard 403 quota failure with zero successful usage frames -> immediately unhealthy.
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'error',
        routeKey: failingKey,
        authType: 'anthropic',
        modelId: 'DeepSeek/deepseek-v4.1-flash',
        endpointHost: 'idealab.example',
        sessionId: 's4',
        timestamp: now + 1500,
        durationMs: 250,
        statusCode: 403,
        failureReason: MODEL_FAILURE_REASON_PERMISSION_DENIED,
        errorType: 'PermissionDeniedError',
      }),
    );

    now += 2000;
    const snap = tracker.snapshot();
    const byKey = new Map(snap.routes.map((r) => [r.routeKey, r]));

    expect(byKey.get(fastKey)).toMatchObject({
      source: 'local',
      status: 'healthy',
      // (120 + 200) tokens / ((1200 + 2000) / 1000) s = 100 tok/s
      outputTokensPerSec: 100,
      // (120 + 200) tokens / ((800 + 1200) / 1000) s = 160 tok/s
      generationTokensPerSec: 160,
      ttftP50Ms: 600,
      requests: 2,
      errors: 0,
      errorRate: 0,
      activeSessions: 2,
    });
    expect(byKey.get(slowKey)).toMatchObject({
      source: 'local',
      status: 'degraded',
      outputTokensPerSec: 5,
      ttftP50Ms: 7000,
      activeSessions: 1,
    });
    expect(byKey.get(failingKey)).toMatchObject({
      source: 'local',
      status: 'unhealthy',
      requests: 1,
      errors: 1,
      consecutiveErrors: 1,
      activeSessions: 1,
      lastError: {
        statusCode: 403,
        failureReason: MODEL_FAILURE_REASON_PERMISSION_DENIED,
      },
    });

    // Advance past 15-minute live window: live local metrics expire and routes
    // drop to top-level status 'unknown' with 24h historical baseline only.
    now += 16 * 60 * 1000;
    const afterLiveExpire = tracker.snapshot().routes;
    expect(afterLiveExpire).toHaveLength(3);
    for (const route of afterLiveExpire) {
      expect(route.status).toBe('unknown');
      expect(route.local).toBeUndefined();
      expect(route.outputTokensPerSec).toBeUndefined();
      expect(route.baseline).toBeDefined();
    }

    // Advance past 24-hour baseline window: all stale entries expire cleanly.
    now += 25 * 60 * 60 * 1000;
    expect(tracker.snapshot().routes).toHaveLength(0);
  });

  it('moves activeSessions immediately when a session switches to another provider route', () => {
    let now = 1_700_000_000_000;
    const tracker = new ModelRouteHealthTracker({ now: () => now });
    const keyA = resolveModelRouteKey(
      'openai',
      'deepseek-v4.1-flash',
      'https://a.example/v1',
    );
    const keyB = resolveModelRouteKey(
      'openai',
      'deepseek-v4.1-flash',
      'https://b.example/v1',
    );

    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey: keyA,
        sessionId: 'sess-1',
        timestamp: now,
      }),
    );
    expect(
      tracker.snapshot().routes.find((r) => r.routeKey === keyA)
        ?.activeSessions,
    ).toBe(1);

    now += 5000;
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey: keyB,
        sessionId: 'sess-1',
        timestamp: now,
      }),
    );
    const snap = tracker.snapshot();
    expect(snap.routes.find((r) => r.routeKey === keyA)?.activeSessions).toBe(
      0,
    );
    expect(snap.routes.find((r) => r.routeKey === keyB)?.activeSessions).toBe(
      1,
    );
  });

  it('prefers fresh provider-reported metrics over local estimates while still surfacing recent local 403/consecutive faults', () => {
    let now = 1_700_000_000_000;
    const tracker = new ModelRouteHealthTracker({
      defaultProviderTtlMs: 60_000,
      now: () => now,
    });
    const routeKey = resolveModelRouteKey(
      'openai',
      'deepseek-v4.1-flash',
      'https://gw.example/v1',
    );

    // Local observation estimates 40 tok/s.
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey,
        sessionId: 'sess-1',
        timestamp: now,
        durationMs: 2500,
        ttftMs: 500,
        generationMs: 2000,
        outputTokens: 100,
      }),
    );

    // Model provider reports authoritative 95 tok/s and 320ms TTFT.
    tracker.ingestProviderReport(
      {
        routeKey,
        authType: 'openai',
        modelId: 'deepseek-v4.1-flash',
        baseUrl: 'https://gw.example/v1',
        status: 'healthy',
        outputTokensPerSec: 95,
        ttftP50Ms: 320,
        errorRate: 0.002,
        note: 'Provider telemetry live',
      },
      now + 1000,
    );

    now += 2000;
    const providerWins = tracker.snapshot().routes[0]!;
    expect(providerWins).toMatchObject({
      source: 'provider',
      status: 'healthy',
      outputTokensPerSec: 95,
      ttftP50Ms: 320,
      errorRate: 0.002,
      note: 'Provider telemetry live',
      activeSessions: 1,
      provider: {
        source: 'provider',
        outputTokensPerSec: 95,
      },
      local: {
        source: 'local',
        outputTokensPerSec: 40,
      },
    });
    expect(providerWins.localFaultOverride).toBeUndefined();

    // Now the local API key hits 403 quota exhaustion while provider globally stays healthy.
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'error',
        routeKey,
        sessionId: 'sess-1',
        timestamp: now + 1000,
        durationMs: 180,
        statusCode: 403,
        failureReason: MODEL_FAILURE_REASON_PERMISSION_DENIED,
      }),
    );
    now += 2000;
    const withFault = tracker.snapshot().routes[0]!;
    expect(withFault).toMatchObject({
      source: 'provider',
      status: 'unhealthy',
      localFaultOverride: true,
      outputTokensPerSec: 95,
      lastError: {
        statusCode: 403,
        failureReason: MODEL_FAILURE_REASON_PERMISSION_DENIED,
      },
    });

    // Once the local route succeeds again, the local fault override clears.
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey,
        sessionId: 'sess-1',
        timestamp: now + 1000,
        durationMs: 1000,
        ttftMs: 300,
        generationMs: 700,
        outputTokens: 80,
      }),
    );
    now += 2000;
    const recovered = tracker.snapshot().routes[0]!;
    expect(recovered.status).toBe('healthy');
    expect(recovered.localFaultOverride).toBeUndefined();

    // After provider TTL expires, falls back cleanly to local sliding window.
    now += 70_000;
    const fallbackLocal = tracker.snapshot().routes[0]!;
    expect(fallbackLocal.source).toBe('local');
    expect(fallbackLocal.provider).toBeUndefined();
  });

  it('refreshes configured provider healthUrls with caching, same-origin auth isolation, and metadata host blocking', async () => {
    const now = 1_700_000_000_000;
    const fetchUrl = vi.fn(
      async (url: string, _headers: Record<string, string>) => {
        if (url === 'https://gw.example/health') {
          return {
            models: [
              {
                modelId: 'deepseek-v4.1-flash',
                status: 'healthy',
                outputTokensPerSec: 88,
                ttftP50Ms: 410,
              },
            ],
          };
        }
        if (url === 'https://other.example/health') {
          return {
            status: 'degraded',
            outputTokensPerSec: 22,
            lastError: {
              statusCode: 429,
              failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
            },
          };
        }
        throw new Error('unexpected url');
      },
    );

    const tracker = new ModelRouteHealthTracker({
      healthUrlCacheMs: 30_000,
      now: () => now,
      fetchUrl,
      resolveUrl: async () => undefined,
    });

    const targets = [
      {
        healthUrl: 'https://gw.example/health',
        authType: 'openai',
        modelId: 'deepseek-v4.1-flash',
        baseUrl: 'https://gw.example/v1',
        apiKey: 'secret-same-origin',
      },
      {
        // Different origin from baseUrl: API key must NOT be attached.
        healthUrl: 'https://other.example/health',
        authType: 'anthropic',
        modelId: 'DeepSeek/deepseek-v4.1-flash',
        baseUrl: 'https://api.anthropic-gw.example/v1',
        apiKey: 'secret-must-not-leak',
      },
      {
        // Cloud metadata host: must be blocked before fetch.
        healthUrl: 'http://169.254.169.254/latest/meta-data',
        authType: 'openai',
        modelId: 'blocked-model',
      },
    ];

    await tracker.refreshConfiguredProviderHealthUrls(targets);
    expect(fetchUrl).toHaveBeenCalledTimes(2);
    expect(fetchUrl).toHaveBeenCalledWith('https://gw.example/health', {
      Accept: 'application/json',
      Authorization: 'Bearer secret-same-origin',
    });
    expect(fetchUrl).toHaveBeenCalledWith('https://other.example/health', {
      Accept: 'application/json',
    });

    const snap = tracker.snapshot();
    expect(snap.routes).toHaveLength(2);
    expect(
      snap.routes.find(
        (r) =>
          r.routeKey ===
          resolveModelRouteKey(
            'openai',
            'deepseek-v4.1-flash',
            'https://gw.example/v1',
          ),
      ),
    ).toMatchObject({
      source: 'provider',
      status: 'healthy',
      outputTokensPerSec: 88,
      ttftP50Ms: 410,
    });

    // Within cache TTL, repeated refresh does not hit fetchUrl again.
    await tracker.refreshConfiguredProviderHealthUrls(targets);
    expect(fetchUrl).toHaveBeenCalledTimes(2);

    // Explicit force refresh bypasses cache.
    await tracker.refreshConfiguredProviderHealthUrls(targets, { force: true });
    expect(fetchUrl).toHaveBeenCalledTimes(4);
  });

  it('merges unhashed provider reports onto an unambiguous local route but refuses ambiguous same-ID endpoints', () => {
    const now = 1_700_000_000_000;
    const tracker = new ModelRouteHealthTracker({ now: () => now });

    // Single endpoint for unique modelId.
    const uniqueKey = resolveModelRouteKey(
      'openai',
      'deepseek-v4.1-flash-1214',
      'https://dashscope.example/v1',
    );
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey: uniqueKey,
        modelId: 'deepseek-v4.1-flash-1214',
        endpointHost: 'dashscope.example',
        timestamp: now,
        outputTokens: 40,
        durationMs: 1000,
      }),
    );
    tracker.ingestProviderReport(
      {
        authType: 'openai',
        modelId: 'deepseek-v4.1-flash-1214',
        status: 'healthy',
        outputTokensPerSec: 105,
      },
      now,
    );

    // Two distinct endpoints sharing the same modelId.
    const dupA = resolveModelRouteKey(
      'openai',
      'shared-flash',
      'https://dup-a.example/v1',
    );
    const dupB = resolveModelRouteKey(
      'openai',
      'shared-flash',
      'https://dup-b.example/v1',
    );
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey: dupA,
        modelId: 'shared-flash',
        endpointHost: 'dup-a.example',
        timestamp: now,
        outputTokens: 30,
        durationMs: 1000,
      }),
    );
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey: dupB,
        modelId: 'shared-flash',
        endpointHost: 'dup-b.example',
        timestamp: now,
        outputTokens: 50,
        durationMs: 1000,
      }),
    );
    tracker.ingestProviderReport(
      {
        authType: 'openai',
        modelId: 'shared-flash',
        status: 'healthy',
        outputTokensPerSec: 200,
      },
      now,
    );

    const snap = tracker.snapshot();
    const uniqueRoutes = snap.routes.filter(
      (r) => r.modelId === 'deepseek-v4.1-flash-1214',
    );
    expect(uniqueRoutes).toHaveLength(1);
    expect(uniqueRoutes[0]).toMatchObject({
      routeKey: uniqueKey,
      source: 'provider',
      outputTokensPerSec: 105,
      endpointHost: 'dashscope.example',
    });

    // Ambiguous dupA and dupB must stay local and never inherit unhashed 200 tok/s.
    expect(snap.routes.find((r) => r.routeKey === dupA)?.source).toBe('local');
    expect(snap.routes.find((r) => r.routeKey === dupB)?.source).toBe('local');
  });

  it('derives provider status when explicit unknown or zero throughput is reported and never shadows local observations', () => {
    const now = 1_700_000_000_000;
    const tracker = new ModelRouteHealthTracker({ now: () => now });
    const routeKey = resolveModelRouteKey(
      'openai',
      'deepseek-v4.1-flash',
      'https://gw.example/v1',
    );

    // Explicit `unknown` status with a real throughput signal derives healthy.
    tracker.ingestProviderReport(
      {
        routeKey,
        authType: 'openai',
        modelId: 'deepseek-v4.1-flash',
        status: 'unknown',
        outputTokensPerSec: 64,
      },
      now,
    );
    expect(tracker.snapshot().routes[0]).toMatchObject({
      source: 'provider',
      status: 'healthy',
      outputTokensPerSec: 64,
    });

    // A provider entry reporting only status unknown yields to local observations.
    tracker.ingestProviderReport(
      {
        routeKey,
        authType: 'openai',
        modelId: 'deepseek-v4.1-flash',
        status: 'unknown',
        note: 'no provider signal',
      },
      now,
    );
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey,
        sessionId: 'sess-local',
        timestamp: now,
        durationMs: 1000,
        ttftMs: 250,
        generationMs: 750,
        outputTokens: 90,
      }),
    );
    const fallback = tracker.snapshot().routes[0]!;
    expect(fallback).toMatchObject({
      source: 'local',
      status: 'healthy',
      outputTokensPerSec: 90,
      provider: { source: 'provider', status: 'unknown' },
    });

    // Zero throughput passed directly is degraded, never healthy.
    const zeroKey = resolveModelRouteKey(
      'openai',
      'zero-model',
      'https://zero.example/v1',
    );
    tracker.ingestProviderReport(
      {
        routeKey: zeroKey,
        authType: 'openai',
        modelId: 'zero-model',
        outputTokensPerSec: 0,
      },
      now,
    );
    expect(
      tracker.snapshot().routes.find((r) => r.routeKey === zeroKey)?.status,
    ).toBe('degraded');
  });

  it('rejects healthUrl targets whose resolved address is blocked before fetching', async () => {
    const fetchUrl = vi.fn(async () => ({ status: 'healthy' }));
    const resolveUrl = vi.fn(async (url: URL) => {
      if (url.hostname.includes('rebind.example')) {
        throw new Error('resolved to a blocked address');
      }
      return undefined;
    });
    const tracker = new ModelRouteHealthTracker({ fetchUrl, resolveUrl });
    await tracker.refreshConfiguredProviderHealthUrls([
      {
        healthUrl: 'http://rebind.example/latest/meta-data',
        authType: 'openai',
        modelId: 'm',
      },
      {
        healthUrl: 'http://metadata.google.internal./computeMetadata/v1/',
        authType: 'openai',
        modelId: 'm',
      },
      {
        healthUrl: 'http://[64:ff9b::a9fe:a9fe]/',
        authType: 'openai',
        modelId: 'm',
      },
    ]);
    expect(fetchUrl).not.toHaveBeenCalled();
    expect(
      resolveUrl.mock.calls.some(([url]) =>
        url.hostname.includes('rebind.example'),
      ),
    ).toBe(true);
  });

  it('derives provider status from non-hard lastError and errors/requests', () => {
    const now = 1_700_000_000_000;
    const tracker = new ModelRouteHealthTracker({ now: () => now });
    const key = (id: string) =>
      resolveModelRouteKey('openai', id, 'https://gw.example/v1');

    tracker.ingestProviderReport(
      {
        routeKey: key('m500'),
        authType: 'openai',
        modelId: 'm500',
        lastError: { at: now, statusCode: 500 },
      },
      now,
    );
    tracker.ingestProviderReport(
      {
        routeKey: key('m80'),
        authType: 'openai',
        modelId: 'm80',
        requests: 100,
        errors: 80,
      },
      now,
    );
    tracker.ingestProviderReport(
      {
        routeKey: key('m1'),
        authType: 'openai',
        modelId: 'm1',
        requests: 100,
        errors: 1,
      },
      now,
    );

    const routes = tracker.snapshot().routes;
    expect(routes.find((r) => r.routeKey === key('m500'))?.status).toBe(
      'degraded',
    );
    expect(routes.find((r) => r.routeKey === key('m80'))?.status).toBe(
      'unhealthy',
    );
    expect(routes.find((r) => r.routeKey === key('m1'))?.status).toBe(
      'degraded',
    );
  });

  it('matches explicit report baseUrl to its own target instead of broadcasting across same-ID targets', async () => {
    const now = 1_700_000_000_000;
    const baseA = 'https://a.example/v1';
    const baseB = 'https://b.example/v1';
    const keyA = resolveModelRouteKey('openai', 'shared-flash', baseA);
    const keyB = resolveModelRouteKey('openai', 'shared-flash', baseB);
    const tracker = new ModelRouteHealthTracker({
      now: () => now,
      resolveUrl: async () => undefined,
      fetchUrl: async () => ({
        routes: [
          {
            authType: 'openai',
            modelId: 'shared-flash',
            baseUrl: baseB,
            status: 'unhealthy',
            errorRate: 0.9,
          },
        ],
      }),
    });

    await tracker.refreshConfiguredProviderHealthUrls([
      {
        healthUrl: 'https://gw.example/health',
        authType: 'openai',
        modelId: 'shared-flash',
        baseUrl: baseA,
      },
      {
        healthUrl: 'https://gw.example/health',
        authType: 'openai',
        modelId: 'shared-flash',
        baseUrl: baseB,
      },
    ]);

    const routes = tracker.snapshot().routes;
    expect(routes.find((r) => r.routeKey === keyB)).toMatchObject({
      source: 'provider',
      status: 'unhealthy',
    });
    expect(routes.find((r) => r.routeKey === keyA)).toBeUndefined();
  });

  it('refuses endpoint-host-mismatched unhashed provider adoption and preserves local identity', () => {
    const now = 1_700_000_000_000;
    const tracker = new ModelRouteHealthTracker({ now: () => now });
    const key = resolveModelRouteKey(
      'openai',
      'shared-flash',
      'https://a.example/v1',
    );
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey: key,
        authType: 'openai',
        modelId: 'shared-flash',
        endpointHost: 'a.example',
        sessionId: 's1',
        timestamp: now,
        durationMs: 1000,
        ttftMs: 200,
        generationMs: 800,
        outputTokens: 80,
      }),
    );
    tracker.ingestProviderReport(
      {
        authType: 'openai',
        modelId: 'shared-flash',
        endpointHost: 'b.example',
        status: 'unhealthy',
        errorRate: 0.9,
      },
      now,
    );
    const routes = tracker.snapshot().routes;
    expect(routes.find((r) => r.routeKey === key)).toMatchObject({
      source: 'local',
      status: 'healthy',
      endpointHost: 'a.example',
    });
    expect(
      routes.find(
        (r) =>
          r.routeKey === 'openai/shared-flash' &&
          r.endpointHost === 'b.example',
      ),
    ).toMatchObject({ source: 'provider', status: 'unhealthy' });
  });

  it('keeps real local authType/modelId when a provider entry only supplies a routeKey', () => {
    const now = 1_700_000_000_000;
    const tracker = new ModelRouteHealthTracker({ now: () => now });
    const key = resolveModelRouteKey(
      'openai',
      'deepseek-v4.1-flash',
      'https://gw.example/v1',
    );
    tracker.recordLocalEvent(
      makeEvent({
        kind: 'success',
        routeKey: key,
        authType: 'openai',
        modelId: 'deepseek-v4.1-flash',
        sessionId: 's1',
        timestamp: now,
        durationMs: 1000,
        ttftMs: 200,
        generationMs: 800,
        outputTokens: 80,
      }),
    );
    tracker.ingestProviderReport(
      { routeKey: key, status: 'healthy', outputTokensPerSec: 100 },
      now,
    );
    expect(
      tracker.snapshot().routes.find((r) => r.routeKey === key),
    ).toMatchObject({
      routeKey: key,
      authType: 'openai',
      modelId: 'deepseek-v4.1-flash',
      status: 'healthy',
      outputTokensPerSec: 100,
    });
  });

  it('computes ttftP95Ms, retryRate, and cacheReadRate for local and provider metrics', () => {
    const now = 1_700_000_000_000;
    const tracker = new ModelRouteHealthTracker({ now: () => now });
    const localKey = resolveModelRouteKey(
      'openai',
      'deepseek-v4.1-flash',
      'https://metrics.example/v1',
    );

    // 20 requests: TTFT 100..2000ms -> P95 = 1900ms; 2 retries -> retryRate = 0.1;
    // promptTokens = 1000 each, cachedTokens = 750 each (1 clamped above prompt) -> cacheReadRate = 0.763.
    for (let i = 0; i < 20; i += 1) {
      tracker.recordLocalEvent(
        makeEvent({
          kind: 'success',
          routeKey: localKey,
          endpointHost: 'metrics.example',
          timestamp: now + i * 100,
          durationMs: 1000,
          ttftMs: (i + 1) * 100,
          generationMs: 500,
          outputTokens: 50,
          promptTokens: 1000,
          cachedTokens: i === 0 ? 1500 : 750,
          ...(i < 2 ? { isRetry: true } : {}),
        }),
      );
    }

    const providerKey = resolveModelRouteKey(
      'openai',
      'provider-metrics-model',
      'https://gw.example/v1',
    );
    tracker.ingestProviderReport(
      {
        routeKey: providerKey,
        authType: 'openai',
        modelId: 'provider-metrics-model',
        status: 'healthy',
        outputTokensPerSec: 110,
        ttftP50Ms: 320,
        ttftP95Ms: 980,
        retryRate: 0.04,
        cacheReadRate: 0.85,
      },
      now,
    );

    const routes = tracker.snapshot().routes;
    expect(routes.find((r) => r.routeKey === localKey)).toMatchObject({
      source: 'local',
      status: 'healthy',
      ttftP50Ms: 1050,
      ttftP95Ms: 1900,
      retryRate: 0.1,
      // (1000 clamped + 19 * 750) / 20000 = 15250 / 20000 = 0.7625 -> round3 = 0.763
      cacheReadRate: 0.763,
      baseline: {
        ttftP50Ms: 1050,
        ttftP95Ms: 1900,
        retryRate: 0.1,
        cacheReadRate: 0.763,
        requests: 20,
        sampleCount: 20,
      },
    });
    expect(routes.find((r) => r.routeKey === providerKey)).toMatchObject({
      source: 'provider',
      status: 'healthy',
      ttftP50Ms: 320,
      ttftP95Ms: 980,
      retryRate: 0.04,
      cacheReadRate: 0.85,
    });
  });

  it('reloads 24h baseline across tracker restarts with top-level status unknown and never masks live faults', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tracker-baseline-'));
    try {
      const storePath = path.join(dir, 'baseline.json');
      let now = 1_700_000_000_000;
      const key = resolveModelRouteKey(
        'openai',
        'deepseek-v4.1-flash',
        'https://restart.example/v1',
      );

      const first = new ModelRouteHealthTracker({
        baselineStorePath: storePath,
        baselinePersistDebounceMs: 60_000,
        now: () => now,
      });
      first.recordLocalEvent(
        makeEvent({
          kind: 'success',
          routeKey: key,
          endpointHost: 'restart.example',
          sessionId: 's1',
          timestamp: now,
          durationMs: 1000,
          ttftMs: 400,
          generationMs: 600,
          outputTokens: 80,
          promptTokens: 1000,
          cachedTokens: 600,
        }),
      );
      await first.flushBaseline();
      first.dispose();

      // Simulate daemon restart 20 minutes later: no live traffic yet.
      now += 20 * 60 * 1000;
      const restarted = new ModelRouteHealthTracker({
        baselineStorePath: storePath,
        now: () => now,
      });
      try {
        const afterRestart = restarted
          .snapshot()
          .routes.find((r) => r.routeKey === key);
        expect(afterRestart).toMatchObject({
          source: 'local',
          status: 'unknown',
          modelId: 'deepseek-v4.1-flash',
          endpointHost: 'restart.example',
          activeSessions: 0,
          baseline: {
            outputTokensPerSec: 80,
            ttftP50Ms: 400,
            ttftP95Ms: 400,
            cacheReadRate: 0.6,
            requests: 1,
            sampleCount: 1,
          },
        });
        expect(afterRestart?.outputTokensPerSec).toBeUndefined();
        expect(afterRestart?.local).toBeUndefined();

        // A live 403 fault immediately marks top-level unhealthy despite healthy baseline.
        restarted.recordLocalEvent(
          makeEvent({
            kind: 'error',
            routeKey: key,
            endpointHost: 'restart.example',
            timestamp: now + 1000,
            statusCode: 403,
            failureReason: MODEL_FAILURE_REASON_PERMISSION_DENIED,
          }),
        );
        const afterFault = restarted
          .snapshot()
          .routes.find((r) => r.routeKey === key);
        expect(afterFault?.status).toBe('unhealthy');
        expect(afterFault?.lastError?.statusCode).toBe(403);
        expect(afterFault?.baseline?.outputTokensPerSec).toBe(80);
      } finally {
        restarted.dispose();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('does not dilute cacheReadRate with requests that omit cachedTokens', () => {
    const now = 1_700_000_000_000;
    const tracker = new ModelRouteHealthTracker({ now: () => now });
    const key = resolveModelRouteKey(
      'openai',
      'cache-mixed',
      'https://cache.example/v1',
    );
    try {
      tracker.recordLocalEvent(
        makeEvent({
          kind: 'success',
          routeKey: key,
          modelId: 'cache-mixed',
          timestamp: now - 2000,
          durationMs: 1000,
          ttftMs: 200,
          generationMs: 800,
          outputTokens: 80,
          promptTokens: 1000,
          cachedTokens: 800,
        }),
      );
      tracker.recordLocalEvent(
        makeEvent({
          kind: 'success',
          routeKey: key,
          modelId: 'cache-mixed',
          timestamp: now - 1000,
          durationMs: 1000,
          ttftMs: 250,
          generationMs: 750,
          outputTokens: 80,
          promptTokens: 3000,
        }),
      );
      const route = tracker.snapshot().routes.find((r) => r.routeKey === key);
      expect(route?.cacheReadRate).toBe(0.8);
      expect(route?.baseline?.cacheReadRate).toBe(0.8);
    } finally {
      tracker.dispose();
    }
  });
});
