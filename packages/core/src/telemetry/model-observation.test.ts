/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAIContentConverter } from '../core/openaiContentGenerator/converter.js';
import { buildAnthropicUsageMetadata } from '../core/anthropicContentGenerator/usage.js';
import {
  getCurrentModelObservationSource,
  startModelInvocationObservation,
  withModelObservationScope,
  withModelObservationSource,
} from './model-observation.js';

afterEach(() => vi.useRealTimers());
const input = {
  sessionId: 'session-1',
  executionId: '00000000-0000-4000-8000-000000000001',
  model: 'qwen-test',
  startedAt: 0,
  retryAttempt: 3,
};

describe('model invocation observer', () => {
  it('ignores unowned and other-session generators', () => {
    expect(startModelInvocationObservation(input)).toBeUndefined();
    const observe = vi.fn();
    withModelObservationScope(
      {
        sessionId: 'other',
        source: 'main',
        observe,
        observationFailed: vi.fn(),
      },
      () => expect(startModelInvocationObservation(input)).toBeUndefined(),
    );
    expect(observe).not.toHaveBeenCalled();
  });

  it('captures nested source and retry ordinal at invocation, with first terminal winning', () => {
    const observe = vi.fn();
    const failed = vi.fn();
    const tracker = withModelObservationScope(
      {
        sessionId: input.sessionId,
        source: 'main',
        observe,
        observationFailed: failed,
      },
      () =>
        withModelObservationSource('compression', () =>
          startModelInvocationObservation(input),
        ),
    )!;
    tracker.update({
      promptTokenCount: 10,
      candidatesTokenCount: 3,
      thoughtsTokenCount: NaN,
    });
    tracker.finish('success');
    tracker.finish('error', new Error('business parse error'));
    expect(observe).toHaveBeenCalledOnce();
    expect(observe.mock.calls[0][0]).toMatchObject({
      source: 'compression',
      model: 'qwen-test',
      outcome: 'success',
      backoffRetryOrdinal: 2,
      usage: { promptTokenCount: 10, candidatesTokenCount: 3 },
    });
    expect(observe.mock.calls[0][0].usage).not.toHaveProperty(
      'thoughtsTokenCount',
    );
    expect(failed).not.toHaveBeenCalled();
  });

  it.each([
    [
      'OpenAI missing cached field',
      () =>
        OpenAIContentConverter.convertOpenAIResponseToLlm(
          {
            object: 'chat.completion',
            id: 'chatcmpl-absent',
            created: 1,
            model: 'qwen-test',
            choices: [],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
            },
          } as never,
          { model: 'qwen-test', modalities: {}, startTime: 0 },
        ).usageMetadata,
    ],
    [
      'Anthropic missing cache fields',
      () =>
        buildAnthropicUsageMetadata({
          inputTokens: 100,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 20,
        }),
    ],
  ])(
    'drops converter-synthesized zero cached tokens for %s',
    (_name, makeUsage) => {
      const observe = vi.fn();
      const tracker = withModelObservationScope(
        {
          sessionId: input.sessionId,
          source: 'main',
          observe,
          observationFailed: vi.fn(),
        },
        () => startModelInvocationObservation(input),
      )!;
      tracker.update(makeUsage());
      tracker.finish('success');
      expect(observe).toHaveBeenCalledOnce();
      expect(observe.mock.calls[0][0].usage?.promptTokenCount).toBe(100);
      expect(observe.mock.calls[0][0].usage).not.toHaveProperty(
        'cachedContentTokenCount',
      );
    },
  );

  it.each([
    [
      'OpenAI explicitly reported zero',
      () =>
        OpenAIContentConverter.convertOpenAIResponseToLlm(
          {
            object: 'chat.completion',
            id: 'chatcmpl-zero',
            created: 1,
            model: 'qwen-test',
            choices: [],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
              prompt_tokens_details: { cached_tokens: 0 },
            },
          } as never,
          { model: 'qwen-test', modalities: {}, startTime: 0 },
        ).usageMetadata,
    ],
    [
      'Anthropic explicitly reported zero',
      () =>
        buildAnthropicUsageMetadata({
          inputTokens: 100,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 20,
          cacheReadTokensReported: true,
        }),
    ],
  ])('preserves measured zero cached tokens for %s', (_name, makeUsage) => {
    const observe = vi.fn();
    const tracker = withModelObservationScope(
      {
        sessionId: input.sessionId,
        source: 'main',
        observe,
        observationFailed: vi.fn(),
      },
      () => startModelInvocationObservation(input),
    )!;
    tracker.update(makeUsage());
    tracker.finish('success');
    expect(observe).toHaveBeenCalledOnce();
    expect(observe.mock.calls[0][0].usage?.cachedContentTokenCount).toBe(0);
  });

  it('closes an idle iterator once without depending on telemetry', () => {
    vi.useFakeTimers();
    const observe = vi.fn();
    const tracker = withModelObservationScope(
      {
        sessionId: input.sessionId,
        source: 'main',
        observe,
        observationFailed: vi.fn(),
      },
      () => startModelInvocationObservation(input),
    )!;
    tracker.touchStream();
    vi.advanceTimersByTime(300_000);
    tracker.update({ candidatesTokenCount: 99 });
    tracker.finish('success');
    expect(observe).toHaveBeenCalledOnce();
    expect(observe.mock.calls[0][0].outcome).toBe('interrupted');
    expect(observe.mock.calls[0][0].usage).toBeUndefined();
  });

  it('contains observer failure without changing provider behavior', () => {
    const failed = vi.fn();
    const tracker = withModelObservationScope(
      {
        sessionId: input.sessionId,
        source: 'hook',
        observe: () => {
          throw new Error('observer');
        },
        observationFailed: failed,
      },
      () => startModelInvocationObservation(input),
    )!;
    expect(() => tracker.finish('success')).not.toThrow();
    expect(failed).toHaveBeenCalledOnce();
  });

  it('returns the active observation source only for the owning session', () => {
    expect(getCurrentModelObservationSource('session-1')).toBeUndefined();
    withModelObservationScope(
      {
        sessionId: 'session-1',
        source: 'main',
        observe: vi.fn(),
        observationFailed: vi.fn(),
      },
      () => {
        expect(getCurrentModelObservationSource('session-1')).toBe('main');
        expect(getCurrentModelObservationSource('other')).toBeUndefined();
        withModelObservationSource('compression', () => {
          expect(getCurrentModelObservationSource('session-1')).toBe(
            'compression',
          );
          expect(getCurrentModelObservationSource('other')).toBeUndefined();
        });
      },
    );
  });
});
