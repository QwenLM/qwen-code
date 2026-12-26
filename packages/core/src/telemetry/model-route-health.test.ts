/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { getModelPreferenceKey } from '../models/model-preferences.js';
import {
  emitModelRouteHealthEvent,
  extractSanitizedEndpointHost,
  hasModelRouteHealthListeners,
  parseProviderModelHealthEntry,
  parseProviderModelHealthPayload,
  resolveModelRouteKey,
  subscribeModelRouteHealth,
  type ModelRouteHealthEvent,
} from './model-route-health.js';

describe('model-route-health', () => {
  it('computes routeKey matching getModelPreferenceKey and disambiguates same modelId across baseUrls', () => {
    const routeA = resolveModelRouteKey(
      'anthropic',
      'claude-opus-5-5-high',
      'https://proxy-a.example/v1',
    );
    const routeB = resolveModelRouteKey(
      'anthropic',
      'claude-opus-5-5-high',
      'https://proxy-b.example/v1',
    );

    expect(routeA).toBe(
      getModelPreferenceKey(
        'anthropic',
        'claude-opus-5-5-high',
        'https://proxy-a.example/v1',
      ),
    );
    expect(routeA).not.toBe(routeB);
    expect(resolveModelRouteKey('openai', 'deepseek-v4.1-flash', '   ')).toBe(
      getModelPreferenceKey('openai', 'deepseek-v4.1-flash', '   '),
    );
    expect(resolveModelRouteKey('openai', 'deepseek-v4.1-flash', '')).toBe(
      getModelPreferenceKey('openai', 'deepseek-v4.1-flash', undefined),
    );
  });

  it('extracts only sanitized host without credentials, path, or query', () => {
    expect(
      extractSanitizedEndpointHost(
        'https://user:secret@api.provider.example:8443/v1/chat?api_key=sk-123',
      ),
    ).toBe('api.provider.example:8443');
    expect(extractSanitizedEndpointHost('not-a-url')).toBeUndefined();
    expect(extractSanitizedEndpointHost('  ')).toBeUndefined();
    expect(extractSanitizedEndpointHost(undefined)).toBeUndefined();
  });

  it('subscribes, emits, isolates listener throws, and unsubscribes cleanly', () => {
    const received: ModelRouteHealthEvent[] = [];
    const throwing = vi.fn(() => {
      throw new Error('listener boom');
    });
    const unsubThrow = subscribeModelRouteHealth(throwing);
    const unsubOk = subscribeModelRouteHealth((event) => received.push(event));

    try {
      expect(hasModelRouteHealthListeners()).toBe(true);
      const event: ModelRouteHealthEvent = {
        kind: 'success',
        routeKey: 'openai/deepseek-v4.1-flash',
        authType: 'openai',
        modelId: 'deepseek-v4.1-flash',
        endpointHost: 'api.example.com',
        sessionId: 'sess-1',
        timestamp: 1_700_000_000_000,
        durationMs: 1200,
        ttftMs: 400,
        generationMs: 800,
        outputTokens: 120,
      };
      emitModelRouteHealthEvent(event);
      expect(throwing).toHaveBeenCalledTimes(1);
      expect(received).toEqual([event]);
    } finally {
      unsubThrow();
      unsubOk();
    }
  });

  it('parses provider-supplied health payloads in array, map, and /v1/models nested shapes', () => {
    const fromBatch = parseProviderModelHealthPayload(
      {
        routes: [
          {
            authType: 'openai',
            modelId: 'deepseek-v4.1-flash',
            baseUrl: 'https://fast.provider.example/v1',
            status: 'ok',
            tokens_per_second: 92.5,
            ttft_ms: 480,
            error_rate_percent: 1.5, // explicit percent key normalized to 0.015
            updated_at: '2026-12-16T08:00:00Z',
            note: 'Primary pool healthy',
          },
          {
            model_id: 'deepseek-v4.1-flash-slow',
            state: 'down',
            errorRate: 0.85,
            last_error: {
              status_code: 429,
              failure_reason: 'rate_limited',
            },
          },
        ],
      },
      { authType: 'openai', now: 1_700_000_000_000 },
    );

    expect(fromBatch).toHaveLength(2);
    expect(fromBatch[0]).toMatchObject({
      authType: 'openai',
      modelId: 'deepseek-v4.1-flash',
      endpointHost: 'fast.provider.example',
      status: 'healthy',
      outputTokensPerSec: 92.5,
      ttftP50Ms: 480,
      errorRate: 0.015,
      note: 'Primary pool healthy',
    });
    expect(fromBatch[1]).toMatchObject({
      authType: 'openai',
      modelId: 'deepseek-v4.1-flash-slow',
      status: 'unhealthy',
      errorRate: 0.85,
      lastError: {
        statusCode: 429,
        failureReason: 'rate_limited',
      },
    });

    const fromOpenAiModels = parseProviderModelHealthPayload(
      {
        data: [
          {
            id: 'deepseek-v4.1-flash',
            health: {
              status: 'degraded',
              output_tokens_per_sec: 18,
              ttft_p50_ms: 3200,
            },
          },
          // Plain /v1/models entry without health signals must be ignored.
          {
            id: 'plain-model-without-health',
            object: 'model',
          },
        ],
      },
      {
        authType: 'openai',
        baseUrl: 'https://gw.example/v1',
        now: 1_700_000_000_000,
      },
    );
    expect(fromOpenAiModels).toHaveLength(1);
    expect(fromOpenAiModels[0]).toMatchObject({
      modelId: 'deepseek-v4.1-flash',
      authType: 'openai',
      endpointHost: 'gw.example',
      status: 'degraded',
      outputTokensPerSec: 18,
      ttftP50Ms: 3200,
    });

    const fromMap = parseProviderModelHealthPayload(
      {
        models: {
          'deepseek-v4.1-flash': {
            status: 'healthy',
            tps: 110,
            ttftMs: 350,
          },
        },
      },
      { authType: 'openai', now: 1_700_000_000_000 },
    );
    expect(fromMap).toHaveLength(1);
    expect(fromMap[0]).toMatchObject({
      modelId: 'deepseek-v4.1-flash',
      status: 'healthy',
      outputTokensPerSec: 110,
      ttftP50Ms: 350,
    });

    const fromRouteMap = parseProviderModelHealthPayload(
      {
        routes: {
          'openai/deepseek-v4.1-flash#mapkey': {
            status: 'healthy',
            outputTokensPerSec: 100,
          },
        },
      },
      { now: 1_700_000_000_000 },
    );
    expect(fromRouteMap).toHaveLength(1);
    expect(fromRouteMap[0]).toMatchObject({
      routeKey: 'openai/deepseek-v4.1-flash#mapkey',
      status: 'healthy',
      outputTokensPerSec: 100,
    });

    const fromConsecutiveErrors = parseProviderModelHealthPayload(
      {
        routes: [
          {
            authType: 'openai',
            modelId: 'deepseek-v4.1-flash',
            consecutiveErrors: 2,
          },
        ],
      },
      { now: 1_700_000_000_000 },
    );
    expect(fromConsecutiveErrors).toHaveLength(1);
    expect(fromConsecutiveErrors[0]).toMatchObject({
      authType: 'openai',
      modelId: 'deepseek-v4.1-flash',
      consecutiveErrors: 2,
    });
  });

  it('rejects entries without identity or health signals and sanitizes unknown failure reasons', () => {
    expect(
      parseProviderModelHealthEntry({ status: 'healthy' }),
    ).toBeUndefined();
    expect(
      parseProviderModelHealthEntry({ modelId: 'only-id' }),
    ).toBeUndefined();

    const parsed = parseProviderModelHealthEntry({
      modelId: 'deepseek-v4.1-flash',
      lastError: {
        statusCode: 503,
        failureReason: 'arbitrary_untrusted_code',
      },
    });
    expect(parsed?.lastError).toMatchObject({
      statusCode: 503,
      failureReason: 'unknown',
    });
  });

  it('ignores note-only payloads and non-positive throughput measurements', () => {
    expect(
      parseProviderModelHealthEntry({ modelId: 'note-only', note: 'hello' }),
    ).toBeUndefined();
    expect(
      parseProviderModelHealthEntry({
        modelId: 'zero-tps',
        outputTokensPerSec: 0,
        generationTokensPerSec: 0,
      }),
    ).toBeUndefined();

    const zeroWithStatus = parseProviderModelHealthEntry({
      modelId: 'zero-with-healthy',
      status: 'healthy',
      outputTokensPerSec: 0,
    });
    expect(zeroWithStatus?.status).toBe('healthy');
    expect(zeroWithStatus?.outputTokensPerSec).toBeUndefined();

    expect(
      parseProviderModelHealthEntry({
        modelId: 'overflow-tps',
        outputTokensPerSec: 2_000_000_000,
      }),
    ).toBeUndefined();

    const longKeyPayload = parseProviderModelHealthPayload({
      routes: {
        ['x'.repeat(600)]: { modelId: 'm', status: 'healthy' },
      },
    });
    expect(longKeyPayload).toHaveLength(1);
    expect(longKeyPayload[0]?.routeKey).toBeUndefined();

    const blankMapKeyPayload = parseProviderModelHealthPayload({
      routes: {
        '   ': { status: 'healthy' },
      },
    });
    expect(blankMapKeyPayload).toEqual([]);

    const outOfRangeRatio = parseProviderModelHealthPayload({
      routes: [{ modelId: 'ratio-high', errorRate: 1.5, status: 'healthy' }],
    });
    expect(outOfRangeRatio[0]?.errorRate).toBeUndefined();
    const percentKey = parseProviderModelHealthPayload({
      routes: [{ modelId: 'percent', errorRatePercent: 2 }],
    });
    expect(percentKey[0]?.errorRate).toBe(0.02);

    const blankModelMap = parseProviderModelHealthPayload({
      models: { ' ': { status: 'healthy' } },
    });
    expect(blankModelMap).toEqual([]);
    const longModelMap = parseProviderModelHealthPayload({
      models: { ['x'.repeat(600)]: { status: 'healthy' } },
    });
    expect(longModelMap).toHaveLength(1);
    expect(longModelMap[0]?.modelId).toHaveLength(256);

    const nullRoutesMap = parseProviderModelHealthPayload({
      routes: null,
      models: { 'm-1': { status: 'healthy' } },
    });
    expect(nullRoutesMap[0]).toMatchObject({ modelId: 'm-1' });
    expect(nullRoutesMap[0]?.routeKey).toBeUndefined();

    const nullFailureReason = parseProviderModelHealthEntry({
      modelId: 'm',
      lastError: { failureReason: null },
    });
    expect(nullFailureReason).toBeUndefined();
    const statusWithNullReason = parseProviderModelHealthEntry({
      modelId: 'm',
      lastError: { statusCode: 503, failureReason: null },
    });
    expect(statusWithNullReason?.lastError).toMatchObject({ statusCode: 503 });
    expect(statusWithNullReason?.lastError).not.toHaveProperty('failureReason');
  });

  it('parses ttftP95Ms, retryRate, and cacheReadRate in ratio and explicit percent forms', () => {
    const parsed = parseProviderModelHealthPayload({
      routes: [
        {
          modelId: 'fast-model',
          ttft_p95_ms: 1450,
          retry_rate_percent: 4.5,
          cache_read_rate_percent: 82,
        },
        {
          modelId: 'ratio-model',
          ttftP95Ms: 920,
          retryRate: 0.125,
          cacheReadRate: 0.65,
        },
        {
          modelId: 'out-of-range-ratios',
          status: 'healthy',
          retryRate: 1.5,
          cacheReadRate: 2.0,
        },
      ],
    });

    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({
      modelId: 'fast-model',
      ttftP95Ms: 1450,
      retryRate: 0.045,
      cacheReadRate: 0.82,
    });
    expect(parsed[1]).toMatchObject({
      modelId: 'ratio-model',
      ttftP95Ms: 920,
      retryRate: 0.125,
      cacheReadRate: 0.65,
    });
    expect(parsed[2]?.retryRate).toBeUndefined();
    expect(parsed[2]?.cacheReadRate).toBeUndefined();
  });
});
