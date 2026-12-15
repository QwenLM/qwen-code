/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  CONTEXT_REQUEST_MESSAGES_AR,
  CONTEXT_REQUEST_MESSAGES_EN,
  CONTEXT_REQUEST_MESSAGES_RU,
  CONTEXT_REQUEST_MESSAGES_ZH,
  CONTEXT_REQUEST_MESSAGES_ZH_TW,
} from './context-request-messages';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as transcriptStub from './context-request-messages.transcript-stub';

describe('context-request-messages five-locale parity', () => {
  const enKeys = Object.keys(CONTEXT_REQUEST_MESSAGES_EN).sort();

  it('uses the dedicated contextRequests.* prefix for every key', () => {
    expect(enKeys.length).toBeGreaterThan(20);
    for (const key of enKeys) {
      expect(key.startsWith('contextRequests.')).toBe(true);
    }
  });

  it('keeps identical keys across en, zh-CN, zh-TW, ru, and ar', () => {
    expect(Object.keys(CONTEXT_REQUEST_MESSAGES_ZH).sort()).toEqual(enKeys);
    expect(Object.keys(CONTEXT_REQUEST_MESSAGES_ZH_TW).sort()).toEqual(enKeys);
    expect(Object.keys(CONTEXT_REQUEST_MESSAGES_RU).sort()).toEqual(enKeys);
    expect(Object.keys(CONTEXT_REQUEST_MESSAGES_AR).sort()).toEqual(enKeys);
  });

  it('uses authentic Traditional Chinese in zh-TW without simplified-only glyphs', () => {
    for (const [key, entry] of Object.entries(CONTEXT_REQUEST_MESSAGES_ZH_TW)) {
      const rendered =
        typeof entry === 'function'
          ? entry({ count: 2, max: 12, seq: 1, before: 1, after: 2 })
          : entry;
      expect(`${key}: ${rendered}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  it('stubs all five locale maps to empty objects for transcript export builds', () => {
    expect(transcriptStub.CONTEXT_REQUEST_MESSAGES_EN).toEqual({});
    expect(transcriptStub.CONTEXT_REQUEST_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.CONTEXT_REQUEST_MESSAGES_ZH_TW).toEqual({});
    expect(transcriptStub.CONTEXT_REQUEST_MESSAGES_RU).toEqual({});
    expect(transcriptStub.CONTEXT_REQUEST_MESSAGES_AR).toEqual({});
  });
});
