/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  formatCompactCompressionTokens,
  formatModelDividerName,
  formatReasoningEffortDividerValue,
  parseModelChangeDividerData,
  parseReasoningEffortChangeDividerData,
} from './timeline-dividers';

describe('formatCompactCompressionTokens', () => {
  it('formats token counts compactly while preserving estimated tilde prefix', () => {
    expect(formatCompactCompressionTokens(850, false)).toBe('850');
    expect(formatCompactCompressionTokens(1_500, false)).toBe('1.5k');
    expect(formatCompactCompressionTokens(2_000, false)).toBe('2k');
    expect(formatCompactCompressionTokens(128_000, false)).toBe('128k');
    expect(formatCompactCompressionTokens(32_000, false)).toBe('32k');
    expect(formatCompactCompressionTokens(99_799, true)).toBe('~100k');
    expect(formatCompactCompressionTokens(1_500_000, false)).toBe('1.5M');
    expect(formatCompactCompressionTokens(999_950, false)).toBe('1M');
    expect(formatCompactCompressionTokens(999_950, true)).toBe('~1M');
    expect(formatCompactCompressionTokens(999_499, false)).toBe('999k');
  });
});

describe('formatModelDividerName', () => {
  it('prefers explicit label, strips provider suffix, and hides opaque route ids', () => {
    expect(formatModelDividerName('qwen-route:openai:1', 'Model B')).toBe(
      'Model B',
    );
    expect(formatModelDividerName('qwen-route:openai:1')).toBeUndefined();
    expect(formatModelDividerName('qwen3-coder-plus(openai)')).toBe(
      'qwen3-coder-plus',
    );
    expect(formatModelDividerName('Model A')).toBe('Model A');
  });
});

describe('parseModelChangeDividerData & parseReasoningEffortChangeDividerData', () => {
  it('validates and normalizes model and reasoning effort payloads', () => {
    expect(
      parseModelChangeDividerData({
        previousModelId: 'model-a',
        previousModelLabel: 'Model A',
        modelId: 'model-b',
        modelLabel: 'Model B',
        pending: true,
      }),
    ).toEqual({
      previousModelId: 'model-a',
      previousModelLabel: 'Model A',
      modelId: 'model-b',
      modelLabel: 'Model B',
      pending: true,
    });
    expect(parseModelChangeDividerData({ modelId: '   ' })).toBeUndefined();

    expect(
      parseReasoningEffortChangeDividerData({
        previous: 'medium',
        next: 'high',
      }),
    ).toEqual({ previous: 'medium', next: 'high' });
    expect(parseReasoningEffortChangeDividerData({})).toBeUndefined();
  });

  it('localizes known reasoning effort values and preserves unknown ones', () => {
    const t = (key: string) =>
      ({
        'reasoning.effort.none': 'Off',
        'reasoning.effort.default': 'On',
        'reasoning.effort.medium': 'Medium',
        'reasoning.effort.high': 'High',
      })[key] ?? key;
    expect(formatReasoningEffortDividerValue('medium', t)).toBe('Medium');
    expect(formatReasoningEffortDividerValue('high', t)).toBe('High');
    expect(formatReasoningEffortDividerValue('none', t)).toBe('Off');
    expect(formatReasoningEffortDividerValue('custom', t)).toBe('custom');
  });
});
