/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { findRecordedModel, viewProviders } from './legacy-providers.js';

describe('findRecordedModel', () => {
  const providers = viewProviders({
    modelProviders: {
      openai: [
        { id: 'shared', baseUrl: 'http://a/v1', envKey: 'A_KEY' },
        { id: 'vendor/only-a', baseUrl: 'http://a/v1', envKey: 'A_KEY' },
        { id: 'shared', baseUrl: 'http://b/v1', envKey: 'B_KEY' },
      ],
      anthropic: [{ id: 'claude', baseUrl: 'http://c', envKey: 'C_KEY' }],
    },
  });

  it.each([
    [
      'the recorded endpoint',
      { modelId: 'shared', authType: 'openai', baseUrl: 'http://b/v1' },
      'openai-2/shared',
    ],
    [
      'an endpoint that is gone',
      { modelId: 'shared', authType: 'openai', baseUrl: 'http://old/v1' },
      'openai/shared',
    ],
    [
      'a model id with a slash',
      { modelId: 'vendor/only-a', authType: 'openai' },
      'openai/vendor/only-a',
    ],
    [
      'a model picked at runtime',
      { modelId: '$runtime|openai|shared', authType: 'openai' },
      'openai/shared',
    ],
    ['only the model of a reply', { modelId: 'claude' }, 'anthropic/claude'],
    ['a model several providers have', { modelId: 'shared' }, undefined],
    [
      'a model of another type',
      { modelId: 'claude', authType: 'openai' },
      undefined,
    ],
  ])('resolves %s', (_name, recorded, expected) => {
    expect(findRecordedModel(providers, recorded)).toBe(expected);
  });
});
