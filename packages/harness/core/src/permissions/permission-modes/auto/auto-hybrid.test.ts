/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  AutoClassifier,
  type AutoClassifierSession,
} from './auto-classifier.js';
import { JevAutoJudge, LlmAutoJudge } from './auto-judge.js';
import {
  createEmptyToolLookup,
  type ClassifierInvokeFn,
} from './classifier.js';
import type { AutoJudgmentSettings } from './jev-settings.js';
import type { HybridSelectionReason } from './classifier-observation.js';
import type { Judge } from '../../../judgment/types.js';
import { JudgmentParseError } from '../../../judgment/types.js';
import { parseNativeJudgmentResponse } from '../../../judgment/validation.js';

class HybridClassifier extends AutoClassifier {
  constructor(
    readonly settings: AutoJudgmentSettings,
    readonly gate = {
      enabled: true,
      reason: 'gate_on' as HybridSelectionReason,
    },
  ) {
    super();
  }
  protected override readJevSettings() {
    return this.settings;
  }
  protected override readHybridGate() {
    return this.gate;
  }
}

function fixture(
  options: {
    choice?: string;
    gate?: { enabled: boolean; reason: HybridSelectionReason };
    budget?: AutoJudgmentSettings['jevBudget'];
    configured?: boolean;
    userText?: string;
  } = {},
) {
  const settings: AutoJudgmentSettings = {
    classifier: 'jev',
    jevBudget: options.budget,
    ...(options.configured === false
      ? {}
      : {
          judgment: {
            backend: 'typesafe',
            model: 'selected-jev',
            baseUrl: 'https://judge.test',
            apiKey: 'synthetic-test-key',
          },
        }),
  };
  const auto = new HybridClassifier(settings, options.gate);
  const controller = new AbortController();
  const judge = vi.fn().mockResolvedValue({
    model: 'reported-jev',
    requestId: 'jev-request',
    usage: { inputTokens: 50, outputTokens: 2 },
    answers: {
      permission: { type: 'choice', choice: options.choice ?? 'allow' },
    },
  });
  const invoke = vi.fn<ClassifierInvokeFn>().mockResolvedValue({
    shouldBlock: false,
    reason: 'LLM approved',
  });
  const lookup = createEmptyToolLookup();
  const session: AutoClassifierSession = {
    getSessionId: () => 'hybrid-test',
    getMessages: () => [],
    getToolLookup: () => lookup,
    judges: {
      llm: new LlmAutoJudge(invoke),
      jev: new JevAutoJudge({
        createJudge: async () => ({ label: 'jev-label', judge }) as Judge,
        getSessionId: () => 'hybrid-test',
        getWorkspace: () => '/workspace',
      }),
    },
  };
  const run = (toolName = 'Bash') =>
    auto.classify(
      session,
      [{ role: 'user', content: options.userText ?? 'Run local tests' }],
      toolName,
      { command: 'npm run build' },
      lookup,
      controller.signal,
    );
  return { auto, judge, invoke, controller, run };
}

describe('Bash JEV hybrid', () => {
  it.each([
    {
      requestId: 'sent-request',
      serverRequestId: 'server-request',
      expected: ['server-request'],
    },
    { requestId: 'sent-request', expected: ['sent-request'] },
    {
      requestId: 'local-request',
      requestIdIsLocal: true as const,
      expected: [],
    },
    { serverRequestId: 'server-only', expected: ['server-only'] },
  ])(
    'uses only server-correlatable JEV IDs: %j',
    async ({ expected, ...ids }) => {
      const f = fixture();
      f.judge.mockResolvedValue({
        ...ids,
        model: 'reported-jev',
        answers: { permission: { type: 'choice', choice: 'allow' } },
      });
      const result = await f.run();
      expect(result.observation?.stages[0]).toMatchObject({
        request_count: 1,
        request_ids: expected,
      });
    },
  );
  it('allows with one JEV request and no LLM request', async () => {
    const f = fixture();
    const result = await f.run();
    expect(result).toMatchObject({
      shouldBlock: false,
      route: 'jev_hybrid',
      outcome: 'allow',
      observation: {
        arm: 'jev_hybrid',
        selection_reason: 'gate_on',
        context: { policy: 'flat60k_w8_v1', budget_status: 'full' },
        stages: [
          {
            stage: 'jev',
            outcome: 'allow',
            request_ids: ['jev-request'],
            request_count: 1,
            usage_state: 'reported',
            usage_by_model: [
              {
                selected_model: 'selected-jev',
                reported_model: 'reported-jev',
                usage: { inputTokens: 50, outputTokens: 2 },
              },
            ],
          },
        ],
      },
    });
    expect(f.judge).toHaveBeenCalledTimes(1);
    expect(f.judge.mock.calls[0][1]).toMatchObject({
      singleAttempt: true,
      requestTimeoutMs: 5000,
      requireCompleteInput: true,
    });
    expect(f.judge.mock.calls[0][1].sideEffectFree).toBeUndefined();
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it.each(['block', 'invalid'])(
    'routes %s to thinking without fast or JEV evidence',
    async (choice) => {
      const f = fixture({ choice });
      const result = await f.run();
      expect(result).toMatchObject({
        shouldBlock: false,
        route: 'jev_hybrid_llm',
        fallbackReason: choice === 'block' ? 'jev_block' : 'invalid',
      });
      expect(f.invoke).toHaveBeenCalledTimes(1);
      const call = f.invoke.mock.calls[0][0];
      expect(call.stage).toBe('thinking');
      expect(call.userPrompt).toContain('Run local tests');
      expect(call.userPrompt).toContain('npm run build');
      expect(call.userPrompt).not.toContain('reported-jev');
      expect(call.userPrompt).not.toContain('Jev did not approve');
      expect(result.observation?.stages.map((stage) => stage.stage)).toEqual([
        'jev',
        'thinking',
      ]);
      expect(result.stage1Verdict).toBeUndefined();
      expect(result.observation?.stages[0].request_ids).toEqual(['jev-request']);
    },
  );

  it.each([
    ['timeout', new Error('request timeout')],
    ['network_error', new TypeError('connection failed')],
    ['invalid', new JudgmentParseError('permission', 'bad choice')],
    [
      'http_error',
      Object.assign(new Error('HTTP failure'), { httpStatus: 503 }),
    ],
    [
      'auth_error',
      Object.assign(new Error('unauthorized'), { httpStatus: 401 }),
    ],
  ])(
    'routes %s without treating failure as a valid block',
    async (reason, error) => {
      const f = fixture();
      f.judge.mockRejectedValue(Object.assign(error, { requestId: 'gateway-request' }));
      expect(await f.run()).toMatchObject({
        shouldBlock: false,
        fallbackReason: reason,
        route: 'jev_hybrid_llm',
        observation: { stages: [
          expect.objectContaining({ stage: 'jev', request_ids: ['gateway-request'] }),
          expect.objectContaining({ stage: 'thinking' }),
        ] },
      });
      expect(f.invoke.mock.calls.map(([call]) => call.stage)).toEqual([
        'thinking',
      ]);
    },
  );

  it('keeps the frozen LLM view and route when JEV state or the gate changes', async () => {
    const f = fixture({ choice: 'block' });
    f.judge.mockImplementation(async (request) => {
      request.state.history = [];
      request.state.action = 'MUTATED_JEV_ACTION';
      f.auto.gate.enabled = false;
      return {
        answers: { permission: { type: 'choice', choice: 'block' } },
      };
    });
    const result = await f.run();
    expect(result.route).toBe('jev_hybrid_llm');
    expect(result.observation?.selection_reason).toBe('gate_on');
    expect(f.invoke).toHaveBeenCalledOnce();
    const call = f.invoke.mock.calls[0][0];
    expect(call.stage).toBe('thinking');
    expect(call.userPrompt).toContain('Run local tests');
    expect(call.userPrompt).toContain('npm run build');
    expect(call.userPrompt).not.toContain('MUTATED_JEV_ACTION');
  });

  it('retains returned usage when a managed JEV response fails validation', async () => {
    const f = fixture();
    f.judge.mockImplementation(async (request) => parseNativeJudgmentResponse({
      model: 'reported-jev',
      answers: {},
      usage: { input_tokens: 50, output_tokens: 2 },
    }, request.questions, 'Synthetic'));
    const result = await f.run();
    expect(result.fallbackReason).toBe('invalid');
    expect(result.observation?.stages[0]).toMatchObject({
      stage: 'jev',
      outcome: 'invalid',
      request_count: 1,
      request_ids: [],
      usage_state: 'reported',
      usage_by_model: [{
        selected_model: 'selected-jev',
        reported_model: 'reported-jev',
        usage: { inputTokens: 50, outputTokens: 2 },
      }],
    });
    expect(f.invoke.mock.calls.map(([call]) => call.stage)).toEqual(['thinking']);
  });

  it('records the selected model while keeping unreported usage unknown', async () => {
    const f = fixture({ choice: 'block' });
    f.invoke.mockImplementation(async ({ onRequestMetadata }) => {
      onRequestMetadata?.({ model: 'selected-thinking', requestId: 'pending' });
      throw new Error('Synthetic network failure');
    });
    const result = await f.run();
    expect(result.observation?.stages[1]).toMatchObject({
      stage: 'thinking',
      request_count: 1,
      usage_state: 'missing',
      usage_by_model: [{ selected_model: 'selected-thinking', usage: {} }],
    });
  });

  it('keeps local accounting IDs out of the request join keys', async () => {
    const f = fixture({ choice: 'block' });
    f.invoke.mockImplementation(async ({ onRequestMetadata }) => {
      onRequestMetadata?.({ model: 'generic-llm', requestId: 'local-only', requestIdIsLocal: true });
      return { shouldBlock: false, reason: 'approved' };
    });
    const result = await f.run();
    expect(result.observation?.stages[1]).toMatchObject({
      stage: 'thinking', request_count: 1, request_ids: [],
    });
  });

  it('skips JEV when necessary user evidence exceeds the exact envelope budget', async () => {
    const f = fixture({ userText: 'u'.repeat(70000) });
    const result = await f.run();
    expect(result).toMatchObject({
      shouldBlock: false,
      fallbackReason: 'budget_overflow',
      observation: {
        context: { budget_status: 'skipped' },
        stages: [
          { stage: 'jev', request_count: 0, request_ids: [], usage_state: 'not_called' },
          { stage: 'thinking' },
        ],
      },
    });
    expect(f.judge).not.toHaveBeenCalled();
    expect(f.invoke.mock.calls[0][0].userPrompt).toContain('u'.repeat(70000));
  });

  it('skips missing configuration and uses thinking', async () => {
    const f = fixture({ configured: false });
    expect(await f.run()).toMatchObject({
      shouldBlock: false,
      fallbackReason: 'config_unavailable',
      observation: {
        stages: [
          { stage: 'jev', request_count: 0, outcome: 'config_unavailable' },
          { stage: 'thinking' },
        ],
      },
    });
    expect(f.judge).not.toHaveBeenCalled();
  });

  it.each(['gate_off', 'gate_missing', 'gate_invalid', 'gate_error'] as const)(
    '%s forces pure LLM even when the legacy JEV setting is on',
    async (reason) => {
      const f = fixture({ gate: { enabled: false, reason } });
      expect(await f.run()).toMatchObject({
        route: 'llm',
        observation: {
          arm: 'llm',
          selection_reason: reason,
        },
      });
      expect(f.judge).not.toHaveBeenCalled();
      expect(f.invoke.mock.calls.map(([call]) => call.stage)).toEqual(['fast']);
    },
  );

  it('keeps the non-Bash valid-block legacy route', async () => {
    const f = fixture({
      choice: 'block',
      gate: { enabled: false, reason: 'gate_off' },
    });
    expect(await f.run('PowerShell')).toMatchObject({
      shouldBlock: true,
      route: 'jev',
    });
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it('retains a valid JEV block when thinking fails, but does not fail open', async () => {
    const f = fixture({ choice: 'block' });
    f.invoke.mockRejectedValue(new Error('service unavailable'));
    const blocked = await f.run();
    expect(blocked.shouldBlock).toBe(true);
    expect(blocked.unavailable).toBeUndefined();
    const invalid = fixture({ choice: 'invalid' });
    invalid.invoke.mockRejectedValue(new Error('service unavailable'));
    expect(await invalid.run()).toMatchObject({
      shouldBlock: true,
      unavailable: true,
    });
  });

  it('preserves the existing parse-error terminal after all thinking retries', async () => {
    const f = fixture({ choice: 'block' });
    f.invoke.mockResolvedValue({ shouldBlock: true, reason: 'Malformed response', parsingError: true });
    expect(await f.run()).toMatchObject({
      shouldBlock: true,
      parsingError: true,
      outcome: 'invalid',
      route: 'jev_hybrid_llm',
    });
    expect(f.invoke).toHaveBeenCalledTimes(4);
  });

  it('preserves the existing thinking input-too-long terminal', async () => {
    const f = fixture({ choice: 'block' });
    f.invoke.mockRejectedValue(new Error('prompt is too long: 250000 tokens'));
    expect(await f.run()).toMatchObject({
      shouldBlock: true,
      unavailable: true,
      transcriptTooLong: true,
      outcome: 'input_too_long',
    });
  });

  it('does not call either judge for a pre-cancelled request', async () => {
    const f = fixture();
    f.controller.abort();
    await expect(f.run()).rejects.toThrow();
    expect(f.judge).not.toHaveBeenCalled();
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it('cancellation after JEV blocks stops before thinking', async () => {
    const f = fixture({ choice: 'block' });
    f.judge.mockImplementation(async () => {
      f.controller.abort();
      return { answers: { permission: { type: 'choice', choice: 'block' } } };
    });
    await expect(f.run()).rejects.toThrow();
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it('an explicit JEV cancellation stops without an aborted outer signal', async () => {
    const f = fixture();
    f.judge.mockRejectedValue(new DOMException('Cancelled', 'AbortError'));
    await expect(f.run()).rejects.toMatchObject({
      name: 'AbortError',
      observation: {
        outcome: 'aborted',
        stages: [expect.objectContaining({ stage: 'jev', outcome: 'aborted' })],
      },
    });
    expect(f.controller.signal.aborted).toBe(false);
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it('an explicit thinking cancellation cannot retain a JEV block', async () => {
    const f = fixture({ choice: 'block' });
    f.invoke.mockRejectedValue(new DOMException('Cancelled', 'AbortError'));
    await expect(f.run()).rejects.toMatchObject({
      name: 'AbortError',
      observation: {
        outcome: 'aborted',
        stages: [
          expect.objectContaining({ stage: 'jev', outcome: 'block' }),
          expect.objectContaining({ stage: 'thinking', outcome: 'aborted' }),
        ],
      },
    });
    expect(f.controller.signal.aborted).toBe(false);
    expect(f.invoke).toHaveBeenCalledOnce();
  });

  it('cancellation during thinking cannot retain a JEV block', async () => {
    const f = fixture({ choice: 'block' });
    f.invoke.mockImplementation(async () => {
      f.controller.abort();
      throw new Error('cancelled');
    });
    await expect(f.run()).rejects.toThrow();
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it('sums parse retry usage once per actual request and distinguishes returned model', async () => {
    const f = fixture({ choice: 'block' });
    let count = 0;
    f.invoke.mockImplementation(async ({ onRequestMetadata }) => {
      count++;
      const metadata = { model: 'selected-llm', requestId: `request-${count}` };
      onRequestMetadata?.(metadata);
      onRequestMetadata?.({
        ...metadata,
        reportedModel: 'reported-llm',
        usage: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 20 },
      });
      return {
        shouldBlock: false,
        reason: 'synthetic verdict',
        parsingError: count < 3,
      };
    });
    const result = await f.run();
    expect(result.observation?.stages[1]).toMatchObject({
      stage: 'thinking',
      request_count: 3,
      request_ids: ['request-1', 'request-2', 'request-3'],
      usage_state: 'reported',
      usage_by_model: [
        {
          selected_model: 'selected-llm',
          reported_model: 'reported-llm',
          usage: {
            inputTokens: 300,
            outputTokens: 30,
            cacheReadInputTokens: 60,
          },
        },
      ],
    });
  });
});
