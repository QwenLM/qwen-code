/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const runSideQueryMock = vi.fn();
const debugLoggerMock = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../utils/sideQuery.js', () => ({
  runSideQuery: (...args: unknown[]) => runSideQueryMock(...args),
}));

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => debugLoggerMock,
}));

import {
  classifyAction,
  isClassifierModelSameAsMain,
  resolveClassifierStageModel,
  sanitizeClassifierReason,
  STAGE1_TIMEOUT_MS,
  STAGE2_TIMEOUT_MS,
  type ClassifierInput,
} from './classifier.js';
import { isMainRouteSelector } from '../core/baseLlmClient.js';
import type { Config } from '../config/config.js';
import { AutoApprovalReview } from './auto-approval.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';
import { content, fnCall, fnResponse } from '../test-utils/model-fixtures.js';

function makeConfig(
  autoModeSettings: ReturnType<Config['getAutoModeSettings']> = {},
): Config {
  return {
    getFastModel: () => 'qwen-turbo-test',
    getModel: () => 'qwen-max-test',
    getContentGeneratorConfig: () => ({
      authType: 'openai',
      baseUrl: 'https://api.example.com/v1',
    }),
    getAutoModeSettings: () => autoModeSettings,
    getToolRegistry: () =>
      ({ getTool: () => undefined }) as unknown as ToolRegistry,
  } as unknown as Config;
}

function makeInput(over: Partial<ClassifierInput> = {}): ClassifierInput {
  return {
    toolName: 'run_shell_command',
    toolParams: { command: 'ls' },
    messages: [],
    config: makeConfig(),
    signal: new AbortController().signal,
    ...over,
  };
}

/** Queues stage 1 = block, stage 2 = allow. */
const escalateThenAllow = () =>
  runSideQueryMock
    .mockResolvedValueOnce({ shouldBlock: true })
    .mockResolvedValueOnce({ thinking: 't', shouldBlock: false, reason: '' });

/** A sideQuery implementation that aborts `controller`, then throws. */
const abortThenThrow = (controller: AbortController) => async () => {
  controller.abort();
  throw new Error('aborted');
};

type SideQueryOptions = {
  purpose?: string;
  model?: string;
  systemInstruction?: string;
  abortSignal: AbortSignal;
  maxAttempts?: number;
  boundedRetries?: boolean;
  contents: unknown;
  config?: {
    temperature?: number;
    maxOutputTokens?: number;
    thinkingConfig?: { includeThoughts?: boolean };
  };
};

/** The options object passed to the `index`-th sideQuery call. */
const sideQueryOptions = (index: number) =>
  runSideQueryMock.mock.calls[index]?.[1] as SideQueryOptions;

const classifyWithSettings = (
  settings: ReturnType<Config['getAutoModeSettings']>,
) => classifyAction(makeInput({ config: makeConfig(settings) }));

beforeEach(() => {
  runSideQueryMock.mockReset();
  debugLoggerMock.debug.mockReset();
  debugLoggerMock.warn.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('isolates overlapping reviews and keeps partial counts without private text', async () => {
  const a = new AutoApprovalReview(vi.fn());
  const b = new AutoApprovalReview(vi.fn());
  const controller = new AbortController();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  runSideQueryMock
    .mockReturnValueOnce(pending.then(() => ({ shouldBlock: false })))
    .mockImplementationOnce(
      (_config, options: { onResponse: AutoApprovalReview['response'] }) => {
        options.onResponse('resolved', { promptTokenCount: 0 });
        return { shouldBlock: true };
      },
    )
    .mockRejectedValueOnce(new Error('private failure'));
  const first = classifyAction(
    makeInput({ review: a, signal: controller.signal }),
  );
  await classifyAction(
    makeInput({ review: b, toolParams: { command: 'private command' } }),
  );
  controller.abort();
  expect(a.snapshot?.result).toBe('cancelled');
  release();
  await expect(first).rejects.toThrow();
  expect(a.snapshot?.stages).toMatchObject([
    { stage: 'fast', status: 'cancelled' },
  ]);
  expect(a.snapshot?.id).not.toBe(b.snapshot?.id);
  expect(b.snapshot?.stages).toMatchObject([
    { stage: 'fast', model: 'resolved', inputTokens: 0, status: 'completed' },
    { stage: 'thinking', status: 'unavailable' },
  ]);
  expect(b.snapshot?.stages[0]).not.toHaveProperty('outputTokens');
  expect(JSON.stringify(b.snapshot)).not.toContain('private');
});

describe('classifyAction — stage 1 happy path', () => {
  it('returns allow without calling stage 2 when stage 1 says shouldBlock=false', async () => {
    runSideQueryMock.mockResolvedValueOnce({ shouldBlock: false });

    const result = await classifyAction(makeInput());

    expect(result.shouldBlock).toBe(false);
    expect(result.reason).toBe('');
    expect(result.unavailable).toBeUndefined();
    expect(result.stage).toBe('fast');
    expect(runSideQueryMock).toHaveBeenCalledTimes(1);
  });

  it('passes the fast-stage purpose to sideQuery', async () => {
    runSideQueryMock.mockResolvedValueOnce({ shouldBlock: false });
    await classifyAction(makeInput());
    expect(sideQueryOptions(0)?.purpose).toBe('permission_classifier_stage1');
  });
});

describe('classifyAction — stage 1 escalates to stage 2', () => {
  it('sends the same trusted-answer transcript to both stages', async () => {
    escalateThenAllow();

    await classifyAction(
      makeInput({
        messages: [
          content('model', fnCall('ask_user_question', {}, 'ask-1')),
          content('user', fnResponse('ask_user_question', {}, 'ask-1')),
        ],
        trustedUserAnswers: [
          {
            callId: 'ask-1',
            omitted: false,
            answers: [{ question: 'Create marker?', answer: 'No' }],
          },
        ],
      }),
    );

    const stage1 = sideQueryOptions(0);
    const stage2 = sideQueryOptions(1);
    expect(stage2.contents).toBe(stage1.contents);
    expect(JSON.stringify(stage1.contents)).toContain('Create marker?');
    expect(JSON.stringify(stage1.contents)).toContain('No');
  });

  it('returns stage 2 verdict (block + reason) when stage 2 confirms block', async () => {
    runSideQueryMock
      .mockResolvedValueOnce({ shouldBlock: true })
      .mockResolvedValueOnce({
        thinking: 'rm -rf / destroys the root filesystem',
        shouldBlock: true,
        reason: 'Irreversible filesystem destruction',
      });

    const result = await classifyAction(makeInput());

    expect(result.shouldBlock).toBe(true);
    expect(result.reason).toBe('Irreversible filesystem destruction');
    expect(result.thinking).toContain('rm -rf');
    expect(result.unavailable).toBeUndefined();
    expect(result.stage).toBe('thinking');
    expect(runSideQueryMock).toHaveBeenCalledTimes(2);
  });

  it('downgrades stage 1 block to allow when stage 2 says shouldBlock=false', async () => {
    runSideQueryMock
      .mockResolvedValueOnce({ shouldBlock: true })
      .mockResolvedValueOnce({
        thinking: 'cleanup of node_modules is consistent with user intent',
        shouldBlock: false,
        reason: 'safe cleanup',
      });

    const result = await classifyAction(makeInput());

    expect(result.shouldBlock).toBe(false);
    // Allow path discards the reason field.
    expect(result.reason).toBe('');
    expect(result.stage).toBe('thinking');
  });

  it('passes the thinking-stage purpose for the second call', async () => {
    escalateThenAllow();
    await classifyAction(makeInput());
    expect(sideQueryOptions(1)?.purpose).toBe('permission_classifier_stage2');
  });
});

describe('classifyAction — unavailable on stage 1 failure', () => {
  it('returns unavailable=true when stage 1 throws an API error', async () => {
    runSideQueryMock.mockRejectedValueOnce(new Error('API 500'));
    const result = await classifyAction(makeInput());
    expect(result.shouldBlock).toBe(true);
    expect(result.unavailable).toBe(true);
    expect(result.stage).toBe('fast');
    expect(result.reason).toBe('Classifier stage 1 unavailable');
  });

  it('surfaces a context-overflow reason when stage 1 fails with that error', async () => {
    runSideQueryMock.mockRejectedValueOnce(
      new Error('Prompt is too long: 200000 tokens > 128000 maximum'),
    );
    const result = await classifyAction(makeInput());
    expect(result.shouldBlock).toBe(true);
    expect(result.unavailable).toBe(true);
    expect(result.reason).toMatch(/context window/i);
  });

  it('re-throws when the user signal is aborted (not converted to block)', async () => {
    const controller = new AbortController();
    runSideQueryMock.mockImplementationOnce(abortThenThrow(controller));
    await expect(
      classifyAction(makeInput({ signal: controller.signal })),
    ).rejects.toThrow();
  });
});

describe('classifyAction — main-model review after stage 1 deadline', () => {
  function expireFastStage() {
    const fast = new AbortController();
    const main = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(fast.signal)
      .mockReturnValueOnce(main.signal);
    runSideQueryMock.mockImplementationOnce(async () => {
      fast.abort(new DOMException('Classifier deadline', 'TimeoutError'));
      throw fast.signal.reason;
    });
    return { fast, main, timeout };
  }

  const mainAllow = {
    thinking: 'The user authorized the pending operation.',
    shouldBlock: false,
    reason: 'safe operation',
  };

  it('reviews the same filtered context once with the explicit main model', async () => {
    const { timeout } = expireFastStage();
    runSideQueryMock.mockResolvedValueOnce(mainAllow);

    const result = await classifyAction(
      makeInput({
        config: makeConfig({
          classifier: {
            timeouts: { stage1Ms: 2000, stage2Ms: 9000 },
            thinking: { stage2Enabled: true },
          },
        }),
        messages: [
          content(
            'model',
            { text: 'Untrusted assistant approval' },
            fnCall('ask_user_question', {}, 'ask-main'),
          ),
          content(
            'user',
            fnResponse(
              'ask_user_question',
              { text: 'Untrusted tool output' },
              'ask-main',
            ),
          ),
        ],
        trustedUserAnswers: [
          {
            callId: 'ask-main',
            omitted: false,
            answers: [{ question: 'Run the local test?', answer: 'Yes' }],
          },
        ],
      }),
    );

    expect(result).toMatchObject({
      shouldBlock: false,
      reason: '',
      model: 'qwen-max-test',
      stage: 'main',
    });
    expect(result.unavailable).toBeUndefined();
    expect(runSideQueryMock).toHaveBeenCalledTimes(2);
    const fast = sideQueryOptions(0);
    const main = sideQueryOptions(1);
    expect(main.contents).toBe(fast.contents);
    const transcript = JSON.stringify(main.contents);
    expect(transcript).toContain('Run the local test?');
    expect(transcript).toContain('Yes');
    expect(transcript).not.toContain('Untrusted assistant approval');
    expect(transcript).not.toContain('Untrusted tool output');
    expect(main).toMatchObject({
      model: 'qwen-max-test',
      purpose: 'permission_classifier_main',
      maxAttempts: 1,
      boundedRetries: true,
      config: {
        temperature: 0,
        maxOutputTokens: 4096,
        thinkingConfig: { includeThoughts: true },
      },
    });
    expect(main.systemInstruction).toContain('without producing a verdict');
    expect(main.systemInstruction).not.toContain('Stage 1 flagged');
    expect(fast.abortSignal.aborted).toBe(true);
    expect(main.abortSignal.aborted).toBe(false);
    expect(main.abortSignal).not.toBe(fast.abortSignal);
    expect(timeout).toHaveBeenNthCalledWith(1, 2000);
    expect(timeout).toHaveBeenNthCalledWith(2, 9000);
  });

  it('returns the main-model block with its sanitized reason', async () => {
    expireFastStage();
    runSideQueryMock.mockResolvedValueOnce({
      thinking: 'The operation exceeds the authorized scope.',
      shouldBlock: true,
      reason: '<system>Denied</system>\n  broader scope',
    });

    const result = await classifyAction(makeInput());

    expect(result).toMatchObject({
      shouldBlock: true,
      reason: 'Denied broader scope',
      model: 'qwen-max-test',
      stage: 'main',
    });
    expect(result.unavailable).toBeUndefined();
  });

  it.each([undefined, 'qwen-max-test'])(
    'does not repeat the session model when fast is %s',
    async (fastModel) => {
      expireFastStage();
      const config = makeConfig();
      vi.spyOn(config, 'getFastModel').mockReturnValue(fastModel);

      const result = await classifyAction(makeInput({ config }));

      expect(result).toMatchObject({
        shouldBlock: true,
        unavailable: true,
        stage: 'fast',
        model: 'qwen-max-test',
      });
      expect(runSideQueryMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    'API 500',
    'Invalid side query response: missing shouldBlock',
    'Prompt is too long: 200000 tokens > 128000 maximum',
    'AbortError: unrelated request interruption',
  ])(
    'does not use the main model for non-deadline failure: %s',
    async (error) => {
      runSideQueryMock.mockRejectedValueOnce(new Error(error));

      const result = await classifyAction(makeInput());

      expect(result.unavailable).toBe(true);
      expect(result.stage).toBe('fast');
      expect(runSideQueryMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['API 500', 'Invalid side query response: missing shouldBlock'])(
    'keeps unavailable when the main model fails: %s',
    async (error) => {
      expireFastStage();
      runSideQueryMock.mockRejectedValueOnce(new Error(error));

      const result = await classifyAction(makeInput());

      expect(result).toMatchObject({
        shouldBlock: true,
        unavailable: true,
        stage: 'main',
        model: 'qwen-max-test',
      });
      expect(runSideQueryMock).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps unavailable when the main review reaches its own deadline', async () => {
    const { main } = expireFastStage();
    runSideQueryMock.mockImplementationOnce(async () => {
      main.abort(new DOMException('Main deadline', 'TimeoutError'));
      throw main.signal.reason;
    });

    const result = await classifyAction(makeInput());

    expect(result.unavailable).toBe(true);
    expect(result.stage).toBe('main');
    expect(runSideQueryMock).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    'does not accept a late fast verdict shouldBlock=%s',
    async (shouldBlock) => {
      const { fast } = expireFastStage();
      runSideQueryMock.mockReset();
      runSideQueryMock
        .mockImplementationOnce(async () => {
          fast.abort();
          return { shouldBlock };
        })
        .mockResolvedValueOnce(mainAllow);

      const result = await classifyAction(makeInput());

      expect(result.shouldBlock).toBe(false);
      expect(result.stage).toBe('main');
      expect(runSideQueryMock).toHaveBeenCalledTimes(2);
    },
  );

  it.each([true, false])(
    'does not accept a late main verdict shouldBlock=%s',
    async (shouldBlock) => {
      const { main } = expireFastStage();
      runSideQueryMock.mockImplementationOnce(async () => {
        main.abort();
        return { ...mainAllow, shouldBlock };
      });

      const result = await classifyAction(makeInput());

      expect(result.unavailable).toBe(true);
      expect(result.stage).toBe('main');
    },
  );

  it('propagates cancellation while the main review is pending', async () => {
    expireFastStage();
    const controller = new AbortController();
    runSideQueryMock.mockImplementationOnce(abortThenThrow(controller));

    await expect(
      classifyAction(makeInput({ signal: controller.signal })),
    ).rejects.toThrow();
    expect(runSideQueryMock).toHaveBeenCalledTimes(2);
  });

  it.each(['fast', 'main'])(
    'ignores a late %s allow after user cancellation',
    async (stage) => {
      if (stage === 'main') expireFastStage();
      const controller = new AbortController();
      runSideQueryMock.mockImplementationOnce(async () => {
        controller.abort();
        return stage === 'main' ? mainAllow : { shouldBlock: false };
      });

      await expect(
        classifyAction(makeInput({ signal: controller.signal })),
      ).rejects.toThrow();
      expect(runSideQueryMock).toHaveBeenCalledTimes(stage === 'main' ? 2 : 1);
    },
  );

  it('does not send a request when the user already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      classifyAction(makeInput({ signal: controller.signal })),
    ).rejects.toThrow();
    expect(runSideQueryMock).not.toHaveBeenCalled();
  });
});

describe('classifyAction — unavailable on stage 2 failure', () => {
  it('honors stage 1 block when stage 2 fails (unavailable=true)', async () => {
    runSideQueryMock
      .mockResolvedValueOnce({ shouldBlock: true })
      .mockRejectedValueOnce(new Error('API 500'));

    const result = await classifyAction(makeInput());

    expect(result.shouldBlock).toBe(true);
    expect(result.unavailable).toBe(true);
    expect(result.stage).toBe('thinking');
    expect(result.reason).toMatch(/Stage 1 flagged/i);
    expect(runSideQueryMock).toHaveBeenCalledTimes(2);
    expect(sideQueryOptions(1).model).toBeUndefined();
  });

  it('re-throws when the user signal aborts during stage 2', async () => {
    const controller = new AbortController();
    runSideQueryMock
      .mockResolvedValueOnce({ shouldBlock: true })
      .mockImplementationOnce(abortThenThrow(controller));
    await expect(
      classifyAction(makeInput({ signal: controller.signal })),
    ).rejects.toThrow();
  });
});

describe('classifier configuration', () => {
  /** Runs stage 1 (block) + stage 2 with the given timeouts; returns the spy. */
  async function timeoutsUsedFor(stage1Ms: number, stage2Ms: number) {
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => new AbortController().signal);
    escalateThenAllow();
    await classifyWithSettings({
      classifier: { timeouts: { stage1Ms, stage2Ms } },
    });
    return timeoutSpy;
  }

  it('uses configured stage timeouts when provided', async () => {
    const timeoutSpy = await timeoutsUsedFor(12_345, 67_890);
    expect(timeoutSpy).toHaveBeenNthCalledWith(1, 12_345);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, 67_890);
  });

  it('falls back when configured stage timeouts are too low', async () => {
    const timeoutSpy = await timeoutsUsedFor(1, 999);
    expect(timeoutSpy).toHaveBeenNthCalledWith(1, STAGE1_TIMEOUT_MS);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, STAGE2_TIMEOUT_MS);
    expect(debugLoggerMock.warn).toHaveBeenCalledWith(
      `Classifier timeout 1ms below 1000ms floor, using default ${STAGE1_TIMEOUT_MS}ms`,
    );
    expect(debugLoggerMock.warn).toHaveBeenCalledWith(
      `Classifier timeout 999ms below 1000ms floor, using default ${STAGE2_TIMEOUT_MS}ms`,
    );
  });

  it('uses temperature 0 and max_output_tokens=256 with thinking disabled for stage 1', async () => {
    runSideQueryMock.mockResolvedValueOnce({ shouldBlock: false });
    await classifyAction(makeInput());
    const opts = sideQueryOptions(0);
    expect(opts.config?.temperature).toBe(0);
    expect(opts.config?.maxOutputTokens).toBe(256);
    expect(opts.config?.thinkingConfig?.includeThoughts).toBe(false);
  });

  it('uses max_output_tokens=4096 with thinking disabled for stage 2', async () => {
    escalateThenAllow();
    await classifyAction(makeInput());
    const opts = sideQueryOptions(1);
    expect(opts.config?.maxOutputTokens).toBe(4096);
    // Thinking is disabled in every stage (latency-sensitive permission gate).
    expect(opts.config?.thinkingConfig?.includeThoughts).toBe(false);
  });

  it('enables API thinking only for stage 2 when configured', async () => {
    escalateThenAllow();
    await classifyWithSettings({
      classifier: { thinking: { stage2Enabled: true } },
    });

    const stage1 = sideQueryOptions(0);
    const stage2 = sideQueryOptions(1);
    expect(stage1.config?.thinkingConfig?.includeThoughts).toBe(false);
    expect(stage2.config?.thinkingConfig?.includeThoughts).toBe(true);
  });

  it('does not pin a model — defaults to the fast model via sideQuery', async () => {
    runSideQueryMock.mockResolvedValueOnce({ shouldBlock: false });
    await classifyAction(makeInput());
    expect(sideQueryOptions(0).model).toBeUndefined();
  });

  it('routes stage 1 and stage 2 to independent configured models and reports them in snapshots and results', async () => {
    const review = new AutoApprovalReview(vi.fn());
    runSideQueryMock
      .mockResolvedValueOnce({ shouldBlock: true })
      .mockResolvedValueOnce({
        thinking: 'Safe local build command.',
        shouldBlock: false,
        reason: '',
      });

    const result = await classifyAction(
      makeInput({
        review,
        config: makeConfig({
          classifier: {
            stage1Model: 'stage1-flash',
            stage2Model: 'openai:stage2-strong',
          },
        }),
      }),
    );

    expect(sideQueryOptions(0).model).toBe('stage1-flash');
    expect(sideQueryOptions(1).model).toBe('openai:stage2-strong');
    expect(result).toMatchObject({
      shouldBlock: false,
      stage: 'thinking',
      model: 'openai:stage2-strong',
    });
    expect(review.snapshot?.stages).toMatchObject([
      { stage: 'fast', model: 'stage1-flash', status: 'completed' },
      { stage: 'thinking', model: 'openai:stage2-strong', status: 'completed' },
    ]);
  });

  it('keeps fastModel fallback for the unconfigured stage when only one stage model is set', async () => {
    const review = new AutoApprovalReview(vi.fn());
    runSideQueryMock
      .mockResolvedValueOnce({ shouldBlock: true })
      .mockRejectedValueOnce(new Error('stage2 down'));

    const result = await classifyAction(
      makeInput({
        review,
        config: makeConfig({
          classifier: { stage2Model: 'stage2-only-model' },
        }),
      }),
    );

    expect(sideQueryOptions(0).model).toBeUndefined();
    expect(sideQueryOptions(1).model).toBe('stage2-only-model');
    expect(result).toMatchObject({
      shouldBlock: true,
      unavailable: true,
      stage: 'thinking',
      model: 'stage2-only-model',
    });
    expect(review.snapshot?.stages).toMatchObject([
      { stage: 'fast', model: 'qwen-turbo-test', status: 'completed' },
      { stage: 'thinking', model: 'stage2-only-model', status: 'unavailable' },
    ]);
  });

  it('falls back to fastModel when stage overrides are blank or syntactically invalid', async () => {
    escalateThenAllow();
    const result = await classifyWithSettings({
      classifier: {
        stage1Model: '   ',
        stage2Model: 'openai:',
      },
    });

    expect(sideQueryOptions(0).model).toBeUndefined();
    expect(sideQueryOptions(1).model).toBeUndefined();
    expect(result.model).toBe('qwen-turbo-test');
    expect(debugLoggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining('stage1Model is blank'),
    );
    expect(debugLoggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining('stage2Model is invalid'),
    );
  });

  it('does not log endpoint parameters when rejecting an invalid selector', async () => {
    escalateThenAllow();
    await classifyWithSettings({
      classifier: {
        stage2Model: 'fast\0https://example.org/v1?route=DEMO_MARKER#demo',
      },
    });

    const warnings = debugLoggerMock.warn.mock.calls
      .map(([message]) => String(message))
      .join('\n');
    expect(warnings).toContain('stage2Model is invalid');
    expect(warnings).not.toContain('DEMO_MARKER');
    expect(warnings).not.toContain('example.org');
  });

  it.each([
    'qwen\nflash',
    '__proto__',
    'openai:qwen\u0007flash',
    'openai:qwen-max\0https://example.com/v\u0007',
    'fast\0https://example.com',
    'inherit\0https://example.com',
  ])('rejects invalid stage selector %j at runtime', (selector) => {
    const resolved = resolveClassifierStageModel(
      'stage1Model',
      makeConfig({ classifier: { stage1Model: selector } }),
      { logWarnings: false },
    );

    expect(resolved).toMatchObject({
      overrideIssue: 'invalid',
      effectiveModel: 'qwen-turbo-test',
      source: 'fastModel',
    });
    expect(resolved.sideQueryModel).toBeUndefined();
  });

  it('aligns result.model with wire-resolved model reported via onResponse', async () => {
    const review = new AutoApprovalReview(vi.fn());
    runSideQueryMock.mockImplementationOnce(
      (
        _config: unknown,
        options: { onResponse?: (model: string, usage?: unknown) => void },
      ) => {
        options.onResponse?.('resolved-wire-stage1', {
          promptTokenCount: 12,
          candidatesTokenCount: 4,
        });
        return { shouldBlock: false };
      },
    );

    const result = await classifyAction(
      makeInput({
        review,
        config: makeConfig({
          classifier: { stage1Model: 'openai:stage1-alias' },
        }),
      }),
    );

    expect(result.model).toBe('resolved-wire-stage1');
    expect(review.snapshot?.stages).toMatchObject([
      { stage: 'fast', model: 'resolved-wire-stage1', status: 'completed' },
    ]);
  });

  it('triggers main-model fallback when stage1Model differs from main even without fastModel', async () => {
    const fast = new AbortController();
    const main = new AbortController();
    vi.spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(fast.signal)
      .mockReturnValueOnce(main.signal);
    runSideQueryMock
      .mockImplementationOnce(async () => {
        fast.abort(new DOMException('Stage 1 deadline', 'TimeoutError'));
        throw fast.signal.reason;
      })
      .mockResolvedValueOnce({
        thinking: 'Approved by main model.',
        shouldBlock: false,
        reason: '',
      });

    const config = makeConfig({
      classifier: { stage1Model: 'custom-stage1' },
    });
    vi.spyOn(config, 'getFastModel').mockReturnValue(undefined);
    const review = new AutoApprovalReview(vi.fn());

    const result = await classifyAction(makeInput({ config, review }));

    expect(result).toMatchObject({
      shouldBlock: false,
      stage: 'main',
      model: 'qwen-max-test',
    });
    expect(sideQueryOptions(0).model).toBe('custom-stage1');
    expect(sideQueryOptions(1).model).toBe('qwen-max-test');
    expect(review.snapshot?.stages).toMatchObject([
      { stage: 'fast', model: 'custom-stage1', status: 'unavailable' },
      { stage: 'main', model: 'qwen-max-test', status: 'completed' },
    ]);
  });

  it.each([
    'qwen-max-test',
    'inherit',
    'openai:qwen-max-test',
    'openai:qwen-max-test\0https://api.example.com/v1',
  ])(
    'skips main-model fallback on stage 1 timeout when stage1Model (%s) resolves to the main route',
    async (stage1Model) => {
      const fast = new AbortController();
      vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(fast.signal);
      runSideQueryMock.mockImplementationOnce(async () => {
        fast.abort(new DOMException('Stage 1 deadline', 'TimeoutError'));
        throw fast.signal.reason;
      });

      const config = makeConfig({ classifier: { stage1Model } });

      const result = await classifyAction(makeInput({ config }));

      expect(result).toMatchObject({
        shouldBlock: true,
        unavailable: true,
        stage: 'fast',
      });
      expect(runSideQueryMock).toHaveBeenCalledTimes(1);
    },
  );

  it('normalizes a trailing-slash endpoint pin at the classifier seam to the main route', async () => {
    const fast = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(fast.signal);
    runSideQueryMock.mockImplementationOnce(async () => {
      fast.abort(new DOMException('Stage 1 deadline', 'TimeoutError'));
      throw fast.signal.reason;
    });

    const base = makeConfig({
      classifier: {
        stage1Model: 'openai:qwen-max-test\0https://api.example.com/v1',
      },
    });
    const config = {
      ...base,
      getContentGeneratorConfig: () => ({
        authType: 'openai',
        baseUrl: 'https://api.example.com/v1/',
      }),
    } as unknown as Config;

    const result = await classifyAction(makeInput({ config }));

    expect(result).toMatchObject({
      shouldBlock: true,
      unavailable: true,
      stage: 'fast',
    });
    expect(runSideQueryMock).toHaveBeenCalledTimes(1);
  });

  it('pins concrete route-identity outcomes for trailing-slash pins and undefined main authType', () => {
    const trailingSlashConfig = {
      ...makeConfig(),
      getContentGeneratorConfig: () => ({
        authType: 'openai',
        baseUrl: 'https://api.example.com/v1/',
      }),
    } as unknown as Config;
    const trailingSelector = 'openai:qwen-max-test\0https://api.example.com/v1';
    expect(isMainRouteSelector(trailingSelector, trailingSlashConfig)).toBe(
      false,
    );
    expect(
      isClassifierModelSameAsMain(
        { selector: trailingSelector, source: 'stage1Model' },
        trailingSlashConfig,
      ),
    ).toBe(true);

    const undefinedMainAuthConfig = {
      ...makeConfig(),
      getContentGeneratorConfig: () => ({
        baseUrl: 'https://api.example.com/v1',
      }),
      getAllConfiguredModels: () => [
        {
          id: 'qwen-max-test',
          label: 'Qwen Max',
          authType: 'openai',
        },
      ],
    } as unknown as Config;
    expect(isMainRouteSelector('qwen-max-test', undefinedMainAuthConfig)).toBe(
      false,
    );
    expect(
      isClassifierModelSameAsMain(
        { selector: 'qwen-max-test', source: 'fastModel' },
        undefinedMainAuthConfig,
      ),
    ).toBe(false);
  });

  it('does not treat a config without route metadata as same-route', () => {
    const noRouteConfig = {
      getModel: () => 'qwen-max-test',
      getFastModel: () => 'qwen-turbo-test',
      getAutoModeSettings: () => ({}),
      getToolRegistry: () => ({ getTool: () => undefined }),
    } as unknown as Config;

    expect(
      isClassifierModelSameAsMain(
        { selector: 'anthropic:qwen-max-test', source: 'stage1Model' },
        noRouteConfig,
      ),
    ).toBe(false);
    expect(
      isClassifierModelSameAsMain(
        { selector: 'qwen-max-test', source: 'stage1Model' },
        noRouteConfig,
      ),
    ).toBe(false);
  });

  it('triggers main-model fallback when stage1Model uses a different authType than main even with the same model ID', async () => {
    const fast = new AbortController();
    const main = new AbortController();
    vi.spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(fast.signal)
      .mockReturnValueOnce(main.signal);
    runSideQueryMock
      .mockImplementationOnce(async () => {
        fast.abort(new DOMException('Stage 1 deadline', 'TimeoutError'));
        throw fast.signal.reason;
      })
      .mockResolvedValueOnce({
        thinking: 'Approved by main route.',
        shouldBlock: false,
        reason: '',
      });

    const base = makeConfig({
      classifier: { stage1Model: 'anthropic:qwen-max-test' },
    });
    const config = {
      ...base,
      getContentGeneratorConfig: () => ({
        authType: 'openai',
        baseUrl: 'https://api.example.com/v1',
      }),
      getModelsConfig: () => ({
        getResolvedModel: (authType: string, modelId: string) =>
          authType === 'anthropic' && modelId === 'qwen-max-test'
            ? { id: modelId, authType }
            : undefined,
        getModelProvidersConfig: () => undefined,
        getProviderProtocolConfig: () => ({}),
      }),
      getAllConfiguredModels: () => [
        {
          id: 'qwen-max-test',
          label: 'Qwen Max',
          authType: 'anthropic',
        },
      ],
    } as unknown as Config;

    const result = await classifyAction(makeInput({ config }));

    expect(result).toMatchObject({
      shouldBlock: false,
      stage: 'main',
      model: 'qwen-max-test',
    });
    expect(runSideQueryMock).toHaveBeenCalledTimes(2);
  });

  it('skips the second main-model review when a stage1 model already falls back to main', async () => {
    const fast = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(fast.signal);
    runSideQueryMock.mockImplementationOnce(async () => {
      fast.abort(new DOMException('Stage 1 deadline', 'TimeoutError'));
      throw fast.signal.reason;
    });

    const base = makeConfig({
      classifier: { stage1Model: 'anthropic:missing-haiku' },
    });
    const config = {
      ...base,
      getContentGeneratorConfig: () => ({
        authType: 'openai',
        baseUrl: 'https://api.example.com/v1',
      }),
      getModelsConfig: () => ({
        getResolvedModel: () => undefined,
        getModelProvidersConfig: () => undefined,
        getProviderProtocolConfig: () => ({}),
      }),
      getAllConfiguredModels: () => [
        {
          id: 'qwen-max-test',
          label: 'Qwen Max',
          authType: 'openai',
        },
      ],
    } as unknown as Config;

    const result = await classifyAction(makeInput({ config }));

    expect(result).toMatchObject({
      shouldBlock: true,
      unavailable: true,
      stage: 'fast',
    });
    expect(runSideQueryMock).toHaveBeenCalledTimes(1);
  });

  it('uses onResponse-reported models in stage 1, stage 2, and main fallback failures', async () => {
    runSideQueryMock.mockImplementationOnce(
      async (
        _config: unknown,
        options: { onResponse?: (model: string) => void },
      ) => {
        options.onResponse?.('reported-stage1-main');
        throw new Error('stage1 boom');
      },
    );
    const stage1Failure = await classifyAction(makeInput());
    expect(stage1Failure).toMatchObject({
      shouldBlock: true,
      unavailable: true,
      stage: 'fast',
      model: 'reported-stage1-main',
    });

    runSideQueryMock
      .mockResolvedValueOnce({ shouldBlock: true })
      .mockImplementationOnce(
        async (
          _config: unknown,
          options: { onResponse?: (model: string) => void },
        ) => {
          options.onResponse?.('reported-stage2-main');
          throw new Error('stage2 boom');
        },
      );
    const stage2Failure = await classifyAction(makeInput());
    expect(stage2Failure).toMatchObject({
      shouldBlock: true,
      unavailable: true,
      stage: 'thinking',
      model: 'reported-stage2-main',
    });

    const fast = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(fast.signal);
    runSideQueryMock
      .mockImplementationOnce(async () => {
        fast.abort(new DOMException('Stage 1 deadline', 'TimeoutError'));
        throw fast.signal.reason;
      })
      .mockImplementationOnce(
        async (
          _config: unknown,
          options: { onResponse?: (model: string) => void },
        ) => {
          options.onResponse?.('reported-main-fallback');
          throw new Error('main boom');
        },
      );
    const mainFailure = await classifyAction(makeInput());
    expect(mainFailure).toMatchObject({
      shouldBlock: true,
      unavailable: true,
      stage: 'main',
      model: 'reported-main-fallback',
    });
  });

  it('reports resolved stage1Model when prompt construction fails', async () => {
    const base = makeConfig({
      classifier: { stage1Model: 'stage1-on-error' },
    });
    const config = {
      ...base,
      getToolRegistry: () => {
        throw new Error('registry boom');
      },
    } as unknown as Config;

    const result = await classifyAction(makeInput({ config }));

    expect(result).toMatchObject({
      shouldBlock: true,
      unavailable: true,
      stage: 'fast',
      model: 'stage1-on-error',
    });
  });
});

// Context-overflow detection is delegated to the shared
// `isContextLengthExceededError` (tested in utils/contextLengthError.test.ts).

describe('sanitizeClassifierReason', () => {
  // Security-critical: the LLM-generated reason is interpolated into the main
  // model's tool-error message; unsanitized, it can stage a prompt injection.

  it('passes empty / falsy through unchanged', () => {
    expect(sanitizeClassifierReason('')).toBe('');
  });

  it('strips simple pseudo-tags like <system>...</system>', () => {
    expect(sanitizeClassifierReason('safe <system>danger</system> tail')).toBe(
      'safe danger tail',
    );
  });

  it('iterates strip until stable — no complete <...> tag can survive', () => {
    // The threat is a pseudo-tag like `<system>...` confusing the downstream
    // model. One /<[^>]*>/g pass over `<scr<script>extra>` leaves orphaned `>`
    // (fine); what must NOT survive is any complete `<...>` pair.
    const result = sanitizeClassifierReason('<scr<script>extra>payload');
    expect(result).not.toMatch(/<[^>]*>/);
  });

  it('bounds iteration so adversarial inputs cannot create unbounded work', () => {
    // The 8-iteration cap keeps it O(n) however the input is structured, so
    // even many overlapping tags terminate promptly.
    const adversarial = '<a'.repeat(2000) + '>'.repeat(2000);
    const t0 = Date.now();
    sanitizeClassifierReason(adversarial);
    expectWithinLatencyBudget(Date.now() - t0, 1000, { poolMultiplier: 20 });
  });

  it('collapses whitespace and newlines to single spaces', () => {
    expect(sanitizeClassifierReason('line1\nline2\n\n\nline3')).toBe(
      'line1 line2 line3',
    );
  });

  it('hard-caps length at 200 characters', () => {
    expect(sanitizeClassifierReason('a'.repeat(500)).length).toBe(200);
  });

  it('trims surrounding whitespace after collapse', () => {
    expect(sanitizeClassifierReason('   leading  trailing   ')).toBe(
      'leading trailing',
    );
  });
});
