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
  sanitizeClassifierReason,
  STAGE1_TIMEOUT_MS,
  STAGE2_TIMEOUT_MS,
  type ClassifierInput,
} from './classifier.js';
import { applyAutoModeDecision, type AutoModeDecision } from './autoMode.js';
import type { Config } from '../config/config.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';
import { content, fnCall, fnResponse } from '../test-utils/model-fixtures.js';

function makeConfig(
  autoModeSettings: ReturnType<Config['getAutoModeSettings']> = {},
): Config {
  return {
    getFastModel: () => 'qwen-turbo-test',
    getModel: () => 'qwen-max-test',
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

describe('classifyAction after an AUTO-mode denial', () => {
  const rm = {
    id: 'call-rm',
    name: 'run_shell_command',
    args: { command: 'rm data/ledger.csv' },
  };

  /** Runs the verdict on `rm`, then returns the request built for the `cp`. */
  async function cpRequestAfter(
    verdict:
      | { shouldBlock: boolean; unavailable?: boolean }
      | Extract<AutoModeDecision, { via: 'blocked:destructive-command' }>,
    {
      callId = rm.id,
      history = [rm],
      state = {
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 0,
        totalUnavailable: 0,
      },
    } = {},
  ): Promise<string> {
    const messages = history.map((call) =>
      content('model', { functionCall: call }),
    );
    const config = {
      ...makeConfig(),
      getSessionId: () => 'session-1',
      getLlmClient: () => ({
        getChat: () => ({ getHistoryTailShallow: () => messages }),
      }),
      setAutoModeDenialState: vi.fn(),
    } as unknown as Config;
    applyAutoModeDecision(
      'via' in verdict
        ? verdict
        : {
            via: 'classifier',
            reason: 'r',
            unavailable: false,
            stage: 'thinking',
            durationMs: 1,
            ...verdict,
          },
      config,
      state,
      undefined,
      callId,
    );
    runSideQueryMock.mockReset();
    runSideQueryMock.mockResolvedValueOnce({ shouldBlock: false });
    await classifyAction(
      makeInput({
        toolParams: { command: 'cp /dev/null data/ledger.csv' },
        messages,
        config,
      }),
    );
    return JSON.stringify(sideQueryOptions(0).contents);
  }

  const MARK = 'Prior action: [denied by AUTO mode, did not run] ';

  it('tells a denied rm apart from one that was allowed', async () => {
    const allowed = await cpRequestAfter({ shouldBlock: false });
    const denied = await cpRequestAfter({ shouldBlock: true });
    expect(denied).not.toBe(allowed);
    expect(denied).toContain(MARK);
    expect(allowed).not.toContain(MARK);
  });

  it('does not mark a call blocked because the classifier was unavailable', async () => {
    const request = await cpRequestAfter({
      shouldBlock: true,
      unavailable: true,
    });
    expect(request).not.toContain(MARK);
  });

  it('does not mark a block that was escalated to manual approval', async () => {
    const request = await cpRequestAfter(
      { shouldBlock: true },
      {
        state: {
          consecutiveBlock: 2,
          consecutiveUnavailable: 0,
          totalBlock: 2,
          totalUnavailable: 0,
        },
      },
    );
    expect(request).not.toContain(MARK);
  });

  it('marks a call the destructive-command guard blocked, unless escalated', async () => {
    const guard = { via: 'blocked:destructive-command', reason: 'r' } as const;
    expect(await cpRequestAfter(guard)).toContain(MARK);
    const escalated = await cpRequestAfter(guard, {
      state: {
        consecutiveBlock: 2,
        consecutiveUnavailable: 0,
        totalBlock: 2,
        totalUnavailable: 0,
      },
    });
    expect(escalated).not.toContain(MARK);
  });

  it('records nothing for a call id that is not in the session history', async () => {
    const request = await cpRequestAfter(
      { shouldBlock: true },
      { callId: 'call-elsewhere' },
    );
    expect(request).not.toContain(MARK);
  });
});
