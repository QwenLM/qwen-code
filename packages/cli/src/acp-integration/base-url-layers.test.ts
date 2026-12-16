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
    'https://gateway.example/v1',
  ],
  [
    'the provider default for another route',
    {
      baseUrl: 'https://user:secret@api.example/v1?token=query#fragment',
    },
    'other(openai)',
    'chat(openai)',
    'https://user:secret@gateway.example/v1?token=current#fragment',
    'https://api.example/v1',
  ],
  [
    'the provider endpoint when the effective address is blank',
    { baseUrl: 'https://user:secret@api.example/v1?token=query' },
    'chat(openai)',
    'chat(openai)',
    '   ',
    'https://api.example/v1',
  ],
])(
  'publishes the public endpoint and opaque channel digest for %s',
  (_label, model, modelId, currentModelId, currentBaseUrl, expectedBaseUrl) => {
    const result = meta(model, modelId, currentModelId, currentBaseUrl);
    expect(result.baseUrl).toBe(expectedBaseUrl);
    expect(result.channelBaseUrlDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(JSON.stringify(result)).not.toMatch(/secret|token=|fragment/i);
  },
);

it('keeps query-separated channels distinct behind the same public endpoint', () => {
  const a = meta(
    { baseUrl: 'https://gw.example/v1?tenant=a' },
    'chat(openai)',
    'chat(openai)',
    undefined,
  );
  const b = meta(
    { baseUrl: 'https://gw.example/v1?tenant=b' },
    'chat(openai)',
    'chat(openai)',
    undefined,
  );
  expect(a.baseUrl).toBe('https://gw.example/v1');
  expect(b.baseUrl).toBe('https://gw.example/v1');
  expect(a.channelBaseUrlDigest).not.toBe(b.channelBaseUrlDigest);
});

it('publishes an opaque marker for an endpoint that cannot be made public', () => {
  const invalidA = meta(
    { baseUrl: 'ftp://user:secret@api.example/v1?token=query' },
    'other(openai)',
    'chat(openai)',
    undefined,
  );
  const invalidB = meta(
    {
      baseUrl:
        'https://gw.example/v1/https:%2F%2Fuser:sk-secret@other.example/v1',
    },
    'other(openai)',
    'chat(openai)',
    undefined,
  );
  expect(invalidA.baseUrl).toBeUndefined();
  expect(invalidB.baseUrl).toBeUndefined();
  expect(invalidA.channelBaseUrlDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(invalidB.channelBaseUrlDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(invalidA.channelBaseUrlDigest).not.toBe(invalidB.channelBaseUrlDigest);
  expect(JSON.stringify([invalidA, invalidB])).not.toMatch(
    /secret|token=|sk-secret/i,
  );
  expect(
    meta({ baseUrl: '   ' }, 'other(openai)', 'chat(openai)', undefined),
  ).toEqual({});
});
