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
  handleSessionLiveTranscript,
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

describe('handleSessionLiveTranscript', () => {
  it('validates and persists one entry with the exact model and transcript', async () => {
    const append = vi.fn();
    const transcript = [
      { role: 'user' as const, text: '你好' },
      { role: 'assistant' as const, text: '你好！' },
    ];
    await expect(
      handleSessionLiveTranscript(
        { sessionId: 'session-live', entries: transcript, model: 'qwen-omni' },
        append,
      ),
    ).resolves.toEqual({ sessionId: 'session-live', persisted: 2 });
    expect(append).toHaveBeenCalledWith(
      'session-live',
      transcript,
      'qwen-omni',
    );
  });

  it.each([
    [{ entries: [], model: 'qwen' }, 'Invalid or missing sessionId'],
    [{ sessionId: 's', entries: [] }, 'Invalid or missing realtime model'],
    [{ sessionId: 's', model: 'qwen' }, 'Invalid realtime transcript entries'],
  ])('rejects missing metadata %j before saving', async (params, message) => {
    const append = vi.fn();
    await expect(handleSessionLiveTranscript(params, append)).rejects.toThrow(
      message,
    );
    expect(append).not.toHaveBeenCalled();
  });

  it('rejects malformed entries and more than 128 entries', async () => {
    for (const { entries, message } of [
      { entries: [null], message: 'Invalid realtime transcript entry' },
      {
        entries: Array.from({ length: 129 }, () => ({
          role: 'user',
          text: 'x',
        })),
        message: 'Invalid realtime transcript entries',
      },
    ]) {
      const append = vi.fn();
      await expect(
        handleSessionLiveTranscript(
          { sessionId: 's', model: 'qwen', entries },
          append,
        ),
      ).rejects.toThrow(message);
      expect(append).not.toHaveBeenCalled();
    }
  });

  it('rejects invalid entry text and oversize text without saving', async () => {
    for (const entry of [
      { role: 'system', text: 'x' },
      { role: 'user', text: '' },
      { role: 'user', text: 'x'.repeat(32_769) },
    ]) {
      const append = vi.fn();
      await expect(
        handleSessionLiveTranscript(
          { sessionId: 's', model: 'qwen', entries: [entry] },
          append,
        ),
      ).rejects.toThrow('Invalid realtime transcript entry');
      expect(append).not.toHaveBeenCalled();
    }
  });

  it('accepts exactly 131072 text bytes and rejects one more', async () => {
    const appendAtLimit = vi.fn();
    const entries = Array.from({ length: 4 }, () => ({
      role: 'assistant' as const,
      text: 'x'.repeat(32_768),
    }));
    await expect(
      handleSessionLiveTranscript(
        { sessionId: 's', model: 'qwen', entries },
        appendAtLimit,
      ),
    ).resolves.toEqual({ sessionId: 's', persisted: 4 });
    const appendOverLimit = vi.fn();
    await expect(
      handleSessionLiveTranscript(
        {
          sessionId: 's',
          model: 'qwen',
          entries: [...entries, { role: 'user', text: 'x' }],
        },
        appendOverLimit,
      ),
    ).rejects.toThrow('Realtime transcript is too large');
    expect(appendOverLimit).not.toHaveBeenCalled();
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
