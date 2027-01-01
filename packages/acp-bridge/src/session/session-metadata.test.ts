/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { InvalidSessionMetadataError } from '../bridgeErrors.js';
import {
  applySessionPrUnbind,
  validateSessionMetadataPrUpdate,
} from './session-metadata.js';

describe('validateSessionMetadataPrUpdate', () => {
  it('accepts valid unbindPr with number only or number + url', () => {
    expect(() =>
      validateSessionMetadataPrUpdate({ unbindPr: { number: 42 } }),
    ).not.toThrow();
    expect(() =>
      validateSessionMetadataPrUpdate({
        unbindPr: {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
        },
      }),
    ).not.toThrow();
  });

  it('rejects combining pr and unbindPr in a single request', () => {
    expect(() =>
      validateSessionMetadataPrUpdate({
        pr: {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
        },
        unbindPr: { number: 42 },
      }),
    ).toThrow(InvalidSessionMetadataError);
  });

  it.each([
    null,
    [],
    { number: 0 },
    { number: -1 },
    { number: 1.5 },
    { number: 42, url: 'ftp://example.com/pull/42' },
    { number: 42, url: 'https://github.com/o/r/pull/42\nforged' },
  ])('rejects invalid unbindPr shape: %j', (bad) => {
    expect(() =>
      validateSessionMetadataPrUpdate({
        unbindPr: bad as unknown as { number: number; url?: string },
      }),
    ).toThrow(InvalidSessionMetadataError);
  });
});

describe('applySessionPrUnbind', () => {
  const existing = [
    {
      number: 10,
      url: 'https://github.com/Owner/Repo/pull/10',
      state: 'open' as const,
    },
    {
      number: 20,
      url: 'https://github.com/Owner/Repo/pull/20',
      state: 'merged' as const,
    },
  ];

  it('removes by number alone', () => {
    const result = applySessionPrUnbind(existing, { number: 10 });
    expect(result.removed?.number).toBe(10);
    expect(result.next.map((pr) => pr.number)).toEqual([20]);
  });

  it('requires canonical URL match when url is supplied', () => {
    const mismatch = applySessionPrUnbind(existing, {
      number: 10,
      url: 'https://github.com/Other/Repo/pull/10',
    });
    expect(mismatch.removed).toBeUndefined();
    expect(mismatch.next).toHaveLength(2);

    const match = applySessionPrUnbind(existing, {
      number: 10,
      url: 'https://GITHUB.COM/owner/repo/pull/10/',
    });
    expect(match.removed?.number).toBe(10);
    expect(match.next.map((pr) => pr.number)).toEqual([20]);

    const variantMatch = applySessionPrUnbind(existing, {
      number: 10,
      url: 'https://github.com/Owner/Repo/pull/10/files',
    });
    expect(variantMatch.removed?.number).toBe(10);
    expect(variantMatch.next.map((pr) => pr.number)).toEqual([20]);
  });
});
