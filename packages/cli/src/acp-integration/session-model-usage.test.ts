/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { EVENT_API_RESPONSE } from '@qwen-code/qwen-code-core/telemetry/constants.js';
import type { ApiResponseEvent } from '@qwen-code/qwen-code-core/telemetry/types.js';
import {
  uiTelemetryService,
  type UiEvent,
} from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import {
  handleSessionModelUsage,
  parseSessionModelUsage,
  recordSessionModelUsage,
} from './session-model-usage.js';

const { logApiResponse } = vi.hoisted(() => ({ logApiResponse: vi.fn() }));
vi.mock('@qwen-code/qwen-code-core/telemetry/loggers.js', () => ({
  logApiResponse,
}));

const valid = {
  sessionId: 'session-1',
  model: 'qwen3.5-omni-plus-realtime',
  source: 'live',
  inputTokens: 485,
  outputTokens: 184,
  cachedTokens: 0,
  totalTokens: 669,
  durationMs: 2306,
};

describe('parseSessionModelUsage', () => {
  it('accepts a valid entry', () => {
    const { sessionId: _sessionId, ...usage } = valid;
    expect(parseSessionModelUsage(valid)).toEqual(usage);
  });

  it('caps cached tokens at the input tokens', () => {
    expect(
      parseSessionModelUsage({ ...valid, cachedTokens: 900 })?.cachedTokens,
    ).toBe(485);
  });

  it.each([
    { model: '' },
    { model: 'm'.repeat(257) },
    { source: 'agent' },
    { inputTokens: -1 },
    { outputTokens: 1.5 },
    { totalTokens: '669' },
    { cachedTokens: undefined },
    { durationMs: 86_400_001 },
  ])('rejects %j', (override) => {
    expect(parseSessionModelUsage({ ...valid, ...override })).toBeUndefined();
  });
});

describe('recordSessionModelUsage', () => {
  beforeEach(() => {
    logApiResponse.mockReset();
    uiTelemetryService.resetSession('session-1');
  });

  it('logs one API response that counts tokens but no generation timing', () => {
    const config = {} as Config;
    const usage = parseSessionModelUsage(valid)!;

    recordSessionModelUsage(config, usage);

    expect(logApiResponse).toHaveBeenCalledTimes(1);
    const [passedConfig, event] = logApiResponse.mock.calls[0] as [
      Config,
      ApiResponseEvent,
    ];
    expect(passedConfig).toBe(config);
    expect(event).toMatchObject({
      model: 'qwen3.5-omni-plus-realtime',
      prompt_id: 'live',
      duration_ms: 2306,
      input_token_count: 485,
      output_token_count: 184,
      cached_content_token_count: 0,
      total_token_count: 669,
    });
    expect(event.response_id).toMatch(/^live-/);
    expect(event.ttft_ms).toBeUndefined();
    expect(event.generation_ms).toBeUndefined();

    uiTelemetryService.addEvent(
      { ...event, 'event.name': EVENT_API_RESPONSE } as UiEvent,
      'session-1',
    );
    const metrics = uiTelemetryService.getMetricsForSession('session-1');
    const model = metrics.models['qwen3.5-omni-plus-realtime'];
    expect(model?.api.totalRequests).toBe(1);
    expect(model?.tokens.total).toBe(669);
    expect(
      metrics.statsModels?.['qwen3.5-omni-plus-realtime']?.generation
        ?.timedRequests ?? 0,
    ).toBe(0);
  });
});

describe('handleSessionModelUsage', () => {
  beforeEach(() => {
    logApiResponse.mockReset();
  });

  it('records the usage with the config of the session it names', () => {
    const config = {} as Config;
    const getSession = vi.fn(() => ({ getConfig: () => config }));

    expect(handleSessionModelUsage(valid, getSession)).toEqual({
      sessionId: 'session-1',
    });

    expect(getSession).toHaveBeenCalledWith('session-1');
    expect(logApiResponse).toHaveBeenCalledWith(config, expect.anything());
  });

  it('rejects invalid usage without looking up a session', () => {
    const getSession = vi.fn();

    expect(() =>
      handleSessionModelUsage({ ...valid, inputTokens: -1 }, getSession),
    ).toThrow('Invalid model usage');
    expect(getSession).not.toHaveBeenCalled();
  });
});
