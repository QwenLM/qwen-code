/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { AuthType, type ContentGeneratorConfig } from './contentGenerator.js';
import type { ReasoningEffort } from './reasoning-effort.js';
import { captureReasoningSnapshot } from './reasoning-overrides.js';
import { validateReasoningEffortRequest } from './reasoning-effort-request.js';

const authType = AuthType.USE_OPENAI;
const baseUrl = 'https://example.test/v1';
const model = 'custom';
const declared = {
  profile: 'openai-effort',
  efforts: ['low'],
  defaultEffort: 'low',
} as const;

describe('explicit reasoning effort validation', () => {
  const lookup = vi.fn();
  beforeEach(() => {
    lookup.mockReset();
  });
  const config = {
    getResolvedModelConfig: lookup,
    isReasoningSelectionPinned: () => false,
  } as unknown as Config;
  function validate(
    overrides: Partial<ContentGeneratorConfig>,
    effort: ReasoningEffort = 'low',
  ) {
    validateReasoningEffortRequest(
      config,
      { authType, baseUrl, model, ...overrides },
      effort,
    );
  }

  it.each([
    AuthType.USE_ANTHROPIC,
    AuthType.USE_GEMINI,
    AuthType.USE_OPENAI_RESPONSES,
    AuthType.QWEN_SUBSCRIPTION,
  ])('rejects %s', (authType) => {
    expect(() => validate({ authType })).toThrow(/transport/);
  });

  it('rejects a missing attempt route', () => {
    expect(() =>
      validateReasoningEffortRequest(config, undefined, 'low'),
    ).toThrow(/no resolved model route/);
  });

  it.each([
    { extra_body: { reasoning_effort: 'high' } },
    { samplingParams: { reasoning: { effort: 'xhigh' } } },
    { extra_body: { reasoning: { enabled: false } } },
    { extra_body: { reasoning: false } },
    { samplingParams: { enable_thinking: false } },
    { extra_body: { chat_template_kwargs: { enable_thinking: false } } },
    { extra_body: { thinking: { type: 'disabled' } } },
  ])('rejects conflicting controls %j', (controls) => {
    expect(() => validate(controls)).toThrow(
      /conflicts with --reasoning-effort low/,
    );
  });

  it.each(['source', 'destination'])(
    'honors a provider disable on the %s',
    (disabled) => {
      lookup.mockImplementation((_, id) =>
        id === disabled
          ? { generationConfig: { reasoning: false } }
          : undefined,
      );
      expect(() =>
        validate({ model: 'source', extra_body: { model: 'destination' } }),
      ).toThrow(/thinking disabled/);
    },
  );

  it('checks the declared tiers of the redirected model', () => {
    lookup.mockImplementation((_, id) =>
      id === 'other' ? { capabilities: { reasoning: declared } } : undefined,
    );
    expect(() => validate({ extra_body: { model: 'other' } }, 'high')).toThrow(
      /does not support/,
    );
  });

  it.each([
    [{}, /unusable/],
    [{ profile: 'qwen-chat-template' }, /on\/off/],
  ])('rejects a declaration without usable tiers %j', (reasoning, error) => {
    lookup.mockReturnValue({ capabilities: { reasoning } });
    expect(() => validate({})).toThrow(error);
  });

  it('uses the last valid snapshot after a rejected update', () => {
    lookup.mockReturnValue({
      capabilities: { reasoning: { thinking: true, efforts: ['low'] } },
    });
    const route = {
      model: 'gpt-5.1',
      reasoningSnapshot: captureReasoningSnapshot([
        {
          id: 'gpt-5.1',
          label: 'GPT',
          authType,
          baseUrl,
          capabilities: { reasoning: declared },
        },
      ]),
    };
    expect(() => validate(route)).not.toThrow();
    expect(() => validate(route, 'high')).toThrow(/does not support/);
  });

  it.each(['gpt-5', 'qwen4-max'])(
    'rejects max on %s before native clamping',
    (model) => {
      lookup.mockReturnValue(undefined);
      expect(() => validate({ model }, 'max')).toThrow(/does not support/);
    },
  );
});
