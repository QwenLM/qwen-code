/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { meta } from './base-url-layers.js';

it.each([
  [
    'the current effective endpoint',
    { baseUrl: 'https://api.example/v1' },
    'chat(openai)',
    'chat(openai)',
    'https://user:secret@gateway.example/v1?token=query#fragment',
    { baseUrl: 'https://gateway.example/v1' },
  ],
  [
    'the provider default for another route',
    {
      baseUrl: 'https://user:secret@api.example/v1?token=query#fragment',
    },
    'other(openai)',
    'chat(openai)',
    'https://user:secret@gateway.example/v1?token=current#fragment',
    { baseUrl: 'https://api.example/v1' },
  ],
  [
    'the provider endpoint when the effective address is blank',
    { baseUrl: 'https://user:secret@api.example/v1?token=query' },
    'chat(openai)',
    'chat(openai)',
    '   ',
    { baseUrl: 'https://api.example/v1' },
  ],
])(
  'publishes only the public endpoint for %s',
  (_label, model, modelId, currentModelId, currentBaseUrl, expected) => {
    expect(meta(model, modelId, currentModelId, currentBaseUrl)).toEqual(
      expected,
    );
  },
);

it('omits an endpoint that cannot be made public', () => {
  expect(
    meta(
      { baseUrl: 'ftp://user:secret@api.example/v1' },
      'other(openai)',
      'chat(openai)',
      'https://user:secret@gateway.example/v1?token=query',
    ),
  ).toEqual({});
});
