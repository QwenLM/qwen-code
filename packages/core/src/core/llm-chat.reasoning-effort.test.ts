/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from './contentGenerator.js';
import { StalledToolGuard } from './stalled-tool-guard.js';

import { collect } from '../test-utils/model-fixtures.js';
import {
  createHarness,
  hasChunkText,
  textStream,
} from './llm-chat.retry-backoff.test-helper.js';

const { mockRetryWithBackoff } = vi.hoisted(() => ({
  mockRetryWithBackoff: vi.fn(),
}));

vi.mock('../utils/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/retry.js')>();
  return { ...actual, retryWithBackoff: mockRetryWithBackoff };
});

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

vi.mock('../telemetry/loggers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../telemetry/loggers.js')>();
  return { ...actual, logApiRetry: vi.fn() };
});

const unavailable = Object.assign(new Error('503 Service Unavailable'), {
  status: 503,
});
const highOnly = {
  profile: 'openai-effort',
  efforts: ['high'],
  defaultEffort: 'high',
};

function harness({
  pinned = false,
  restricted = '',
  model = 'test-model',
  redirect = '',
} = {}) {
  const fallback = vi.fn(async (..._args: unknown[]) =>
    textStream('Fallback answered'),
  );
  const authType = AuthType.USE_OPENAI;
  const { chat, generateContentStream } = createHarness(
    {
      maxRetries: 0,
      model,
      ...(redirect && { extra_body: { model: redirect } }),
    },
    {
      getExplicitReasoningEffort: () => 'low',
      getResolvedModelConfig: (_: AuthType, id: string) =>
        id === restricted
          ? { capabilities: { reasoning: highOnly } }
          : undefined,
      isReasoningSelectionPinned: (route: { model: string }) =>
        pinned && route.model === 'fallback',
      getModelFallbacks: () => ['fallback'],
      getAllConfiguredModels: () =>
        ['test-model', 'fallback'].map((id) => ({ id, authType })),
      getBaseLlmClient: () => ({
        resolveForModel: async () => ({
          model: 'fallback',
          contentGenerator: { generateContentStream: fallback },
          contentGeneratorConfig: { model: 'fallback', authType },
        }),
      }),
    },
  );
  generateContentStream.mockRejectedValue(unavailable);
  const send = async (isSessionTurn = true) =>
    collect(
      await chat.sendMessageStream(
        'test-model',
        { message: 'test' },
        'prompt',
        undefined,
        { isSessionTurn },
      ),
    );
  return { send, generateContentStream, fallback };
}

describe('LlmChat explicit reasoning effort on fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes the tier through to an undeclared fallback', async () => {
    const { send, fallback } = harness();
    expect(hasChunkText(await send(), 'Fallback answered')).toBe(true);
    expect(fallback.mock.calls[0]?.[0]).toMatchObject({
      model: 'fallback',
      reasoningEffort: 'low',
    });
  });

  it.each([{ restricted: 'fallback' }, { pinned: true }])(
    'skips incompatible fallback %j',
    async (options) => {
      const { send, fallback } = harness(options);
      await expect(send()).rejects.toBe(unavailable);
      expect(fallback).not.toHaveBeenCalled();
    },
  );

  it('validates the attempt model even when it differs from the generator', async () => {
    const { send, generateContentStream } = harness({
      model: 'generator',
      restricted: 'test-model',
    });
    await expect(send()).rejects.toThrow(/Model "test-model" does not support/);
    expect(generateContentStream).not.toHaveBeenCalled();
  });

  it('checks the unredirected model on single-attempt answer recovery', async () => {
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);
    const { send, generateContentStream } = harness({
      restricted: 'test-model',
      redirect: 'other',
    });
    generateContentStream.mockImplementation(async () =>
      textStream('Answered'),
    );
    expect(hasChunkText(await send(), 'Answered')).toBe(true);
    generateContentStream.mockClear();

    vi.spyOn(StalledToolGuard.prototype, 'observe').mockReturnValueOnce({
      action: 'stop',
      reason: 'Repeated tool calls',
    });
    await expect(send()).rejects.toThrow(/Model "test-model" does not support/);
    expect(generateContentStream).not.toHaveBeenCalled();
  });

  it('keeps the tier off background sends sharing the config', async () => {
    const { send, generateContentStream } = harness();
    generateContentStream.mockResolvedValue(textStream('Background answer'));
    expect(hasChunkText(await send(false), 'Background answer')).toBe(true);
    expect(generateContentStream.mock.calls[0]?.[0]).not.toHaveProperty(
      'reasoningEffort',
    );
  });
});
