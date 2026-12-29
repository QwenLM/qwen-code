/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator, WEB_SHELL_LANGUAGES } from '../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs';
import {
  BACKGROUND_STATUS_MESSAGES_AR,
  BACKGROUND_STATUS_MESSAGES_EN,
  BACKGROUND_STATUS_MESSAGES_JA,
  BACKGROUND_STATUS_MESSAGES_RU,
  BACKGROUND_STATUS_MESSAGES_ZH,
  BACKGROUND_STATUS_MESSAGES_ZH_TW,
} from './background-status-messages';
import * as transcriptStub from './background-status-messages.transcript-stub';

const SAMPLE_VARS: Record<string, string | number> = {
  time: '2h ago',
  label: 'gh-pr-watch',
  id: 'bg_1234',
  total: '12.4k',
  input: '9.1k',
  output: '2.1k',
  cached: '1.2k',
};

describe('background-status-messages', () => {
  const enKeys = Object.keys(BACKGROUND_STATUS_MESSAGES_EN).sort();

  it('ships identical key sets across all 5 locale catalogs', () => {
    expect(enKeys.length).toBeGreaterThan(0);
    expect(Object.keys(BACKGROUND_STATUS_MESSAGES_ZH).sort()).toEqual(enKeys);
    expect(Object.keys(BACKGROUND_STATUS_MESSAGES_ZH_TW).sort()).toEqual(
      enKeys,
    );
    expect(Object.keys(BACKGROUND_STATUS_MESSAGES_RU).sort()).toEqual(enKeys);
    expect(Object.keys(BACKGROUND_STATUS_MESSAGES_AR).sort()).toEqual(enKeys);
    expect(Object.keys(BACKGROUND_STATUS_MESSAGES_JA).sort()).toEqual(enKeys);
  });

  it('resolves every key in every language through getTranslator without falling back to raw keys', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      const t = getTranslator(language);
      for (const key of enKeys) {
        const value = t(key, SAMPLE_VARS);
        expect(value).not.toBe(key);
        expect(value.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('keeps zh-TW entries free of Simplified-only glyphs', () => {
    for (const entry of Object.values(BACKGROUND_STATUS_MESSAGES_ZH_TW)) {
      const rendered = typeof entry === 'function' ? entry(SAMPLE_VARS) : entry;
      expect(rendered).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  it('stubs all catalogs to empty objects in transcript export mode', () => {
    expect(transcriptStub.BACKGROUND_STATUS_MESSAGES_EN).toEqual({});
    expect(transcriptStub.BACKGROUND_STATUS_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.BACKGROUND_STATUS_MESSAGES_ZH_TW).toEqual({});
    expect(transcriptStub.BACKGROUND_STATUS_MESSAGES_RU).toEqual({});
    expect(transcriptStub.BACKGROUND_STATUS_MESSAGES_AR).toEqual({});
    expect(transcriptStub.BACKGROUND_STATUS_MESSAGES_JA).toEqual({});
  });
});
