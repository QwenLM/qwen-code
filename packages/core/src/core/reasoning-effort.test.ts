/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { Config } from '../config/config.js';
import {
  REASONING_EFFORT_TIERS,
  applyReasoningEffort,
  setGeneratorReasoningEffort,
  reasoningEffortsForCapability,
  clampReasoningEffort,
  getGptReasoningCapabilities,
  isReasoningEffortPlaceholder,
  isSessionReasoningEffort,
  normalizeReasoningEffort,
  parseModelReasoningCapabilities,
  type ReasoningEffort,
} from './reasoning-effort.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';

describe('getGptReasoningCapabilities', () => {
  const UP_TO_HIGH = ['low', 'medium', 'high'] as const;
  const UP_TO_XHIGH = [...UP_TO_HIGH, 'xhigh'] as const;
  const UP_TO_MAX = [...UP_TO_XHIGH, 'max'] as const;
  const PRO_TIERS = ['medium', 'high', 'xhigh'] as const;

  it.each([
    ['gpt-5', UP_TO_HIGH, 'medium', true, true],
    ['gpt-5-mini', UP_TO_HIGH, 'medium', true, true],
    ['gpt-5-nano', UP_TO_HIGH, 'medium', true, true],
    ['gpt-5.4-mini', UP_TO_XHIGH, 'medium', false, false],
    ['gpt-5.4-nano', UP_TO_XHIGH, 'medium', false, false],
    ['gpt-5.1', UP_TO_HIGH, 'medium', false, false],
    ['gpt-5.1-codex', UP_TO_HIGH, 'medium', true, true],
    ['gpt-5.1-codex-max', UP_TO_XHIGH, 'medium', true, true],
    ['gpt-5.2', UP_TO_XHIGH, 'medium', false, false],
    ['gpt-5.3-codex', UP_TO_XHIGH, 'medium', true, true],
    ['gpt-5.4-2026-03-05', UP_TO_XHIGH, 'medium', false, false],
    ['openai/gpt-5.4', UP_TO_XHIGH, 'medium', false, false],
    ['GPT-5.5', UP_TO_XHIGH, 'medium', true, false],
    ['gpt-5.6', UP_TO_MAX, 'medium', true, false],
    ['gpt-5.6-sol', UP_TO_MAX, 'medium', true, false],
    ['gpt-5-pro', ['high'], 'high', true, true],
    ['gpt-5.2-pro', PRO_TIERS, 'medium', true, true],
    ['gpt-5.5-pro', PRO_TIERS, 'high', true, true],
    ['gpt-5.6.1', REASONING_EFFORT_TIERS, 'medium', true, false],
    ['bailian/gpt-5.6-sol', REASONING_EFFORT_TIERS, 'medium', true, false],
    ['azure/gpt-5.6-terra', REASONING_EFFORT_TIERS, 'medium', true, false],
    ['gpt-5.6-luna', REASONING_EFFORT_TIERS, 'medium', true, false],
    ['litellm/gpt-6-astra', REASONING_EFFORT_TIERS, 'medium', true, true],
    [' gpt-5.4 ', UP_TO_XHIGH, 'medium', false, false],
    ['openai:gpt-5.4', UP_TO_XHIGH, 'medium', false, false],
    ['gateway|gpt-5.4', UP_TO_XHIGH, 'medium', false, false],
    ['openai/gpt-5:free', UP_TO_HIGH, 'medium', true, true],
    ['openai/gpt-5.5-pro:batch', PRO_TIERS, 'high', true, true],
    ['  OPENAI/GPT-5.5-PRO:BATCH  ', PRO_TIERS, 'high', true, true],
    ['openai/gpt-6-astra:floor', REASONING_EFFORT_TIERS, 'medium', true, true],
    ['openai/gpt-5.6.1:batch', REASONING_EFFORT_TIERS, 'medium', true, false],
    ['gpt-6-astra', REASONING_EFFORT_TIERS, 'medium', true, true],
    ['GPT-6-ASTRA', REASONING_EFFORT_TIERS, 'medium', true, true],
    [
      'openai/gpt-6-astra-2026-09-03',
      REASONING_EFFORT_TIERS,
      'medium',
      true,
      true,
    ],
    ['gpt-6-luna', UP_TO_XHIGH, 'medium', true, false],
    ['GPT-6-LUNA', UP_TO_XHIGH, 'medium', true, false],
    ['openai/gpt-6-luna-2026-10-01', UP_TO_XHIGH, 'medium', true, false],
    ['gpt-6-sol', UP_TO_XHIGH, 'medium', true, false],
    ['openai/gpt-6-sol:batch', UP_TO_XHIGH, 'medium', true, false],
    ['gpt-6.1-terra', UP_TO_XHIGH, 'medium', true, false],
    ['gpt-6.1.1-terra', UP_TO_XHIGH, 'medium', true, false],
    ['gpt-6.1-sol', UP_TO_XHIGH, 'medium', true, true],
    ['openai/gpt-6.1-sol', UP_TO_XHIGH, 'medium', true, true],
    ['gpt-6.2-astra', UP_TO_XHIGH, 'medium', true, true],
    ['gpt-6.2-sol', UP_TO_XHIGH, 'medium', true, true],
    ['gpt-6.2.1-sol', UP_TO_XHIGH, 'medium', true, true],
    ['openai/gpt-6.2-sol:batch', UP_TO_XHIGH, 'medium', true, true],
    ['openai/gpt-6.2.1-sol:batch', UP_TO_XHIGH, 'medium', true, true],
  ] as const)(
    'describes %s',
    (model, efforts, defaultEffort, defaultEnabled, thinkingMandatory) => {
      expect(getGptReasoningCapabilities(model)).toEqual({
        efforts,
        defaultEffort,
        defaultEnabled,
        thinkingMandatory,
      });
    },
  );

  it.each([
    undefined,
    '',
    'gpt-4.1',
    'gpt-50',
    'my-gpt-5.4',
    'gpt-5.4custom',
    'gpt-5-chatgpt',
    'gpt-5-turbo',
    'gpt-5-air',
    'gpt-5-lite',
    'gpt-5-instruct',
    'gpt-5.0',
    'gpt-5.10',
    'gpt-5.99',
    'gpt-5.4-realtime',
    'gpt-5.4-pro-custom',
    'gpt-5.6-sol-custom',
    'bailian/gpt-5-turbo',
    'gpt-5-chat-latest',
    'openai/gpt-5.2-chat-latest',
    'openai/gpt-5.2-chat-latest:batch',
    'gpt-5.4custom:free',
    'gpt-6',
    'gpt-6.1',
    'gpt-6.2',
    'gpt-6-astra-custom',
    'my-gpt-6-astra',
    'gpt-6-astra-chat-latest',
    'gpt-6-luna-custom',
    'gpt-6.2.1',
    'gpt-6.2-sol-chat-latest',
    'qwen3.8-max',
  ])('does not assign GPT reasoning controls to %s', (model) => {
    expect(getGptReasoningCapabilities(model)).toBeUndefined();
  });
});

describe('isReasoningEffortPlaceholder', () => {
  it.each([undefined, null, ''])(
    'accepts the cleared flat value %j',
    (value) => {
      expect(isReasoningEffortPlaceholder(value)).toBe(true);
    },
  );
  it.each(['none', 'high', 'ludicrous', 42, false])(
    'preserves the explicit flat value %j',
    (value) => {
      expect(isReasoningEffortPlaceholder(value)).toBe(false);
    },
  );
});

describe('REASONING_EFFORT_TIERS', () => {
  it('is ordered weakest to strongest', () => {
    expect(REASONING_EFFORT_TIERS).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
  });
});

describe('normalizeReasoningEffort', () => {
  it('accepts canonical tiers case-insensitively', () => {
    expect(normalizeReasoningEffort('LOW')).toBe('low');
    expect(normalizeReasoningEffort('Medium')).toBe('medium');
    expect(normalizeReasoningEffort('high')).toBe('high');
  });

  it('accepts separators and aliases', () => {
    expect(normalizeReasoningEffort('x-high')).toBe('xhigh');
    expect(normalizeReasoningEffort('extra high')).toBe('xhigh');
    expect(normalizeReasoningEffort('  MAX ')).toBe('max');
    expect(normalizeReasoningEffort('maximum')).toBe('max');
    expect(normalizeReasoningEffort('med')).toBe('medium');
  });

  it('returns undefined for unknown or empty input', () => {
    expect(normalizeReasoningEffort('off')).toBeUndefined();
    expect(normalizeReasoningEffort('ultra')).toBeUndefined();
    expect(normalizeReasoningEffort('')).toBeUndefined();
    expect(normalizeReasoningEffort(undefined)).toBeUndefined();
    expect(normalizeReasoningEffort(null)).toBeUndefined();
  });

  it('returns undefined for non-string input without throwing', () => {
    // A hand-edited settings.json can hold a non-string reasoningEffort
    // (e.g. `true` or `123`); the runtime call site forwards the raw value,
    // so normalize must not call `.trim()` on it and crash at startup.
    expect(normalizeReasoningEffort(true as unknown as string)).toBeUndefined();
    expect(normalizeReasoningEffort(123 as unknown as string)).toBeUndefined();
    expect(normalizeReasoningEffort({} as unknown as string)).toBeUndefined();
  });
});

describe('clampReasoningEffort', () => {
  it('keeps a supported tier unchanged', () => {
    expect(clampReasoningEffort('high')).toBe('high');
    expect(clampReasoningEffort('max', ['low', 'medium', 'high', 'max'])).toBe(
      'max',
    );
  });

  it('caps over-strong requests to the model ceiling (walk down)', () => {
    const supported: ReasoningEffort[] = ['low', 'medium', 'high'];
    expect(clampReasoningEffort('xhigh', supported)).toBe('high');
    expect(clampReasoningEffort('max', supported)).toBe('high');
  });

  it('rounds up to the next stronger supported tier when the exact one is missing', () => {
    expect(clampReasoningEffort('medium', ['low', 'high'])).toBe('high');
    expect(clampReasoningEffort('low', ['high', 'max'])).toBe('high');
  });

  it('falls back to the full ladder when no supported set is given', () => {
    for (const tier of REASONING_EFFORT_TIERS) {
      expect(clampReasoningEffort(tier)).toBe(tier);
    }
  });

  it('handles an empty supported list as no clamping', () => {
    expect(clampReasoningEffort('xhigh', [])).toBe('xhigh');
  });
});

describe('applyReasoningEffort', () => {
  function makeConfig(thinkingDisabled = false) {
    let stored: ReasoningEffort | undefined;
    return {
      setReasoningEffort(effort: ReasoningEffort | undefined) {
        // Mirrors Config: a no-op when thinking is explicitly disabled.
        if (thinkingDisabled) return;
        stored = effort;
      },
      getReasoningEffort() {
        return stored;
      },
    } as unknown as Config;
  }

  it('applies the tier and reports true when the config accepts it', () => {
    const config = makeConfig();
    expect(applyReasoningEffort(config, 'high')).toBe(true);
    expect(config.getReasoningEffort()).toBe('high');
  });

  it('reports false when setReasoningEffort no-ops (thinking disabled)', () => {
    const config = makeConfig(true);
    expect(applyReasoningEffort(config, 'high')).toBe(false);
    expect(config.getReasoningEffort()).toBeUndefined();
  });

  it('clearing the override always reports true', () => {
    const active = makeConfig();
    applyReasoningEffort(active, 'max');
    expect(applyReasoningEffort(active, undefined)).toBe(true);
    expect(active.getReasoningEffort()).toBeUndefined();

    const disabled = makeConfig(true);
    expect(applyReasoningEffort(disabled, undefined)).toBe(true);
  });
});

// The one rule `/effort` and a workflow `agent({ effort })` share for putting a
// tier on a config. A per-agent config is spread from the session's, so the
// block must be replaced rather than mutated or the session would change too.
describe('setGeneratorReasoningEffort', () => {
  type ReasoningHolder = { reasoning?: ContentGeneratorConfig['reasoning'] };

  it('writes the tier onto a config with no reasoning block', () => {
    const cfg: ReasoningHolder = {};
    expect(setGeneratorReasoningEffort(cfg, 'low')).toBe(true);
    expect(cfg.reasoning).toEqual({ effort: 'low' });
  });

  it('keeps sibling fields and replaces the block instead of mutating it', () => {
    const shared = { effort: 'high' as const, budget_tokens: 2048 };
    const cfg: ReasoningHolder = { reasoning: shared };
    expect(setGeneratorReasoningEffort(cfg, 'max')).toBe(true);
    expect(cfg.reasoning).toEqual({ effort: 'max', budget_tokens: 2048 });
    expect(shared).toEqual({ effort: 'high', budget_tokens: 2048 });
  });

  it('leaves a config with thinking turned off alone', () => {
    const cfg: ReasoningHolder = { reasoning: false };
    expect(setGeneratorReasoningEffort(cfg, 'high')).toBe(false);
    expect(cfg.reasoning).toBe(false);
  });

  it('collapses reasoning to undefined when clearing the last key', () => {
    const cfg: ReasoningHolder = { reasoning: { effort: 'medium' } };
    expect(setGeneratorReasoningEffort(cfg, undefined)).toBe(true);
    expect(cfg.reasoning).toBeUndefined();
  });

  it('reports false for a missing config', () => {
    expect(setGeneratorReasoningEffort(undefined, 'low')).toBe(false);
  });
});

// The tier set `/effort` offers a model, shared with the per-agent path.
describe('reasoningEffortsForCapability', () => {
  it('offers every tier when the model declares nothing', () => {
    expect(reasoningEffortsForCapability(undefined)).toEqual(
      REASONING_EFFORT_TIERS,
    );
  });

  it('offers nothing for a toggle-only model', () => {
    const toggleOnly = parseModelReasoningCapabilities({
      thinking: true,
      disableField: 'enable_thinking',
      toggleOnly: true,
    });
    expect(toggleOnly).toBeDefined();
    expect(reasoningEffortsForCapability(toggleOnly)).toEqual([]);
  });

  it('offers exactly the declared tiers', () => {
    const declared = parseModelReasoningCapabilities({
      thinking: true,
      disableField: 'reasoning_effort',
      efforts: ['low', 'high'],
    });
    expect(declared).toBeDefined();
    expect(reasoningEffortsForCapability(declared)).toEqual(['low', 'high']);
  });
});

describe('parseModelReasoningCapabilities', () => {
  const valid = {
    thinking: true,
    efforts: ['high', 'max'],
    defaultEffort: 'high',
    disableField: 'thinking',
  } as const;

  it('returns a complete capability unchanged', () => {
    expect(parseModelReasoningCapabilities(valid)).toBe(valid);
    expect(
      parseModelReasoningCapabilities({
        thinking: true,
        toggleOnly: true,
        disableField: 'enable_thinking',
      }),
    ).toEqual({
      thinking: true,
      toggleOnly: true,
      disableField: 'enable_thinking',
    });
  });

  it.each([
    ['a missing capability', undefined],
    ['a non-object', 'high'],
    ['thinking not true', { ...valid, thinking: false }],
    ['a missing disableField', { thinking: true, efforts: ['high', 'max'] }],
    ['an unknown disableField', { ...valid, disableField: 'budget' }],
    ['a malformed toggleOnly', { ...valid, toggleOnly: 'yes' }],
    ['a malformed canDisable', { ...valid, canDisable: true }],
    ['a missing efforts list', { thinking: true, disableField: 'thinking' }],
    ['an empty efforts list', { ...valid, efforts: [] }],
    ['duplicate tiers', { ...valid, efforts: ['high', 'high'] }],
    [
      'an unknown tier',
      { thinking: true, efforts: ['ultra'], disableField: 'thinking' },
    ],
    ['a defaultEffort outside efforts', { ...valid, defaultEffort: 'low' }],
  ])('rejects %s', (_label, value) => {
    expect(parseModelReasoningCapabilities(value)).toBeUndefined();
  });
});

describe('isSessionReasoningEffort', () => {
  it.each(['none', 'default', ...REASONING_EFFORT_TIERS] as const)(
    'accepts %s',
    (value) => {
      expect(isSessionReasoningEffort(value)).toBe(true);
    },
  );

  it.each(['highest', 'LOW', '', 1, null, undefined])('rejects %s', (value) => {
    expect(isSessionReasoningEffort(value)).toBe(false);
  });
});
