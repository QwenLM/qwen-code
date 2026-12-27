/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { ModelRouteHealthEvent } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import {
  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
  parseModelRouteHealthNotification,
} from '../status.js';

describe('model-route-health ACP notification forwarding', () => {
  it('validates notification payloads and drops malformed events', () => {
    expect(parseModelRouteHealthNotification(null)).toBeUndefined();
    expect(
      parseModelRouteHealthNotification({
        kind: 'other',
        routeKey: 'openai/deepseek-v4.1-flash',
        authType: 'openai',
        modelId: 'deepseek-v4.1-flash',
        timestamp: 1000,
        durationMs: 100,
      }),
    ).toBeUndefined();
    expect(
      parseModelRouteHealthNotification({
        kind: 'error',
        routeKey: '',
        authType: 'openai',
        modelId: 'deepseek-v4.1-flash',
        timestamp: 1000,
        durationMs: 100,
      }),
    ).toBeUndefined();

    const parsed = parseModelRouteHealthNotification({
      kind: 'error',
      routeKey: 'anthropic/DeepSeek%2Fdeepseek-v4.1-flash#abc',
      authType: 'anthropic',
      modelId: 'DeepSeek/deepseek-v4.1-flash',
      endpointHost: 'idealab.example',
      sessionId: 'sess-1',
      timestamp: 1_700_000_000_000,
      durationMs: 320,
      statusCode: 403,
      failureReason: 'permission_denied',
      errorType: 'PermissionDeniedError',
      isRetry: false,
    });
    expect(parsed).toEqual({
      kind: 'error',
      routeKey: 'anthropic/DeepSeek%2Fdeepseek-v4.1-flash#abc',
      authType: 'anthropic',
      modelId: 'DeepSeek/deepseek-v4.1-flash',
      endpointHost: 'idealab.example',
      sessionId: 'sess-1',
      timestamp: 1_700_000_000_000,
      durationMs: 320,
      statusCode: 403,
      failureReason: 'permission_denied',
      errorType: 'PermissionDeniedError',
    });
  });

  it('forwards valid child notifications to telemetry.metrics.modelRouteHealth even without a usage frame', async () => {
    const observed: ModelRouteHealthEvent[] = [];
    const modelRouteHealth = vi.fn((event: ModelRouteHealthEvent) => {
      observed.push(event);
    });
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      telemetry: {
        captureContext: () => undefined,
        runWithContext: (_ctx, fn) => fn(),
        withSpan: (_name, _attrs, fn) => fn(),
        event: () => undefined,
        injectPromptContext: (request) => request,
        metrics: {
          sessionLifecycle: () => undefined,
          channelLifecycle: () => undefined,
          promptQueueWait: () => undefined,
          promptDuration: () => undefined,
          cancelled: () => undefined,
          modelRouteHealth,
        },
      },
    });

    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await handle.agentConnection.extNotification(
        MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
        {
          kind: 'error',
          routeKey: 'openai/deepseek-v4.1-flash#aaa',
          authType: 'openai',
          modelId: 'deepseek-v4.1-flash',
          endpointHost: 'slow.provider.example',
          sessionId: 'sess-err',
          timestamp: 1_700_000_000_000,
          durationMs: 420,
          statusCode: 429,
          failureReason: 'rate_limited',
        },
      );
      await handle.agentConnection.extNotification(
        MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
        {
          kind: 'success',
          routeKey: 'openai/deepseek-v4.1-flash#bbb',
          authType: 'openai',
          modelId: 'deepseek-v4.1-flash',
          endpointHost: 'fast.provider.example',
          sessionId: 'sess-ok',
          timestamp: 1_700_000_001_000,
          durationMs: 1100,
          ttftMs: 300,
          generationMs: 800,
          outputTokens: 96,
          promptTokens: 1000,
          cachedTokens: 750,
        },
      );
      // Malformed payload is ignored without throwing.
      await handle.agentConnection.extNotification(
        MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
        { kind: 'error', routeKey: 123 },
      );

      expect(modelRouteHealth).toHaveBeenCalledTimes(2);
      expect(observed[0]).toMatchObject({
        kind: 'error',
        routeKey: 'openai/deepseek-v4.1-flash#aaa',
        statusCode: 429,
        failureReason: 'rate_limited',
      });
      expect(observed[1]).toMatchObject({
        kind: 'success',
        routeKey: 'openai/deepseek-v4.1-flash#bbb',
        ttftMs: 300,
        generationMs: 800,
        outputTokens: 96,
        promptTokens: 1000,
        cachedTokens: 750,
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('validates and clamps promptTokens and cachedTokens on notifications', () => {
    const clamped = parseModelRouteHealthNotification({
      kind: 'success',
      routeKey: 'openai/m',
      authType: 'openai',
      modelId: 'm',
      timestamp: 1000,
      durationMs: 200,
      promptTokens: 500.9,
      cachedTokens: 999,
    });
    expect(clamped).toMatchObject({
      promptTokens: 500,
      cachedTokens: 500,
    });

    const invalidDropped = parseModelRouteHealthNotification({
      kind: 'success',
      routeKey: 'openai/m',
      authType: 'openai',
      modelId: 'm',
      timestamp: 1000,
      durationMs: 200,
      promptTokens: -10,
      cachedTokens: Number.NaN,
    });
    expect(invalidDropped?.promptTokens).toBeUndefined();
    expect(invalidDropped?.cachedTokens).toBeUndefined();
  });
});
