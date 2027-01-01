/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { outputBudgetWireKey } from './outputBudgetWireKey.js';

describe('outputBudgetWireKey', () => {
  it.each([
    // bare ids across the families the rule names
    'gpt-5',
    'gpt-5.5',
    'gpt-6',
    'gpt-9.1-mini',
    'o1',
    'o3-mini',
    'o4-mini',
    // the prefix shapes gateways put in front of the same ids
    'openai/gpt-5.5',
    'openai:gpt-5.5',
    'gateway|gpt-5.4',
    'openai.gpt-5.5',
    'openai.o3-mini',
    'openai/gpt-5.5:batch',
    'gpt-5.5:free:batch',
    'gpt-5.5:batch:free',
    'openai.gpt-5-1:0',
    'gateway|openai:gpt-5.5',
    '  GPT-5.5  ',
  ])('%s -> max_completion_tokens', (modelId) => {
    expect(outputBudgetWireKey(modelId)).toBe('max_completion_tokens');
  });

  it.each([
    'gpt-4.1',
    'gpt-4o',
    'gpt-oss-120b',
    'openai.gpt-oss-120b-1:0',
    'gpt-x5-turbo',
    'qwen3-coder-plus',
    'qwen3-coder:free',
    'deepseek-chat',
    'o',
    'omni-1',
    '',
  ])('%s -> max_tokens', (modelId) => {
    expect(outputBudgetWireKey(modelId)).toBe('max_tokens');
  });

  it('agrees with the core helper on the ids the two copies are documented to share', () => {
    // Pinned here because this package cannot import core. If either side
    // changes its prefix handling, update both and this table.
    const shared: Array<[string, 'max_tokens' | 'max_completion_tokens']> = [
      ['openai.gpt-5.5', 'max_completion_tokens'],
      ['openai:gpt-5.5', 'max_completion_tokens'],
      ['gateway|gpt-5.4', 'max_completion_tokens'],
      ['openai/gpt-5.5:batch', 'max_completion_tokens'],
      ['openai.gpt-5-1:0', 'max_completion_tokens'],
      ['openai.gpt-oss-120b-1:0', 'max_tokens'],
      ['gpt-4.1', 'max_tokens'],
    ];
    for (const [modelId, key] of shared) {
      expect(outputBudgetWireKey(modelId), modelId).toBe(key);
    }
  });
});
