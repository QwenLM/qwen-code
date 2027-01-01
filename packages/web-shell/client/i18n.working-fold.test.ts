/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import {
  WORKING_FOLD_MESSAGES_AR,
  WORKING_FOLD_MESSAGES_EN,
  WORKING_FOLD_MESSAGES_JA,
  WORKING_FOLD_MESSAGES_RU,
  WORKING_FOLD_MESSAGES_ZH,
  WORKING_FOLD_MESSAGES_ZH_TW,
} from './components/sidebar/working-fold-messages';
import * as transcriptStub from './components/sidebar/working-fold-messages.transcript-stub';

const EXPECTED_KEYS = ['sidebar.foldWorking', 'sidebar.workingSection'];

describe('working fold i18n parity', () => {
  const locales = [
    ['en', WORKING_FOLD_MESSAGES_EN],
    ['ja', WORKING_FOLD_MESSAGES_JA],
    ['zh-CN', WORKING_FOLD_MESSAGES_ZH],
    ['zh-TW', WORKING_FOLD_MESSAGES_ZH_TW],
    ['ru', WORKING_FOLD_MESSAGES_RU],
    ['ar', WORKING_FOLD_MESSAGES_AR],
  ] as const;

  it.each(locales)(
    'defines every working-fold key with non-empty copy for %s',
    (_locale, bundle) => {
      expect(Object.keys(bundle).sort()).toEqual([...EXPECTED_KEYS].sort());
      for (const key of EXPECTED_KEYS) {
        const value = bundle[key as keyof typeof bundle];
        expect(typeof value).toBe('string');
        expect(value.trim().length).toBeGreaterThan(0);
      }
    },
  );

  it('ships every key through getTranslator across all six locales without Simplified glyphs in zh-TW', () => {
    for (const key of EXPECTED_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['ja', 'zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        expect(translated.trim().length).toBeGreaterThan(0);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('keeps the transcript stub empty so HTML exports stay free of sidebar chrome', () => {
    expect(transcriptStub.WORKING_FOLD_MESSAGES_EN).toEqual({});
    expect(transcriptStub.WORKING_FOLD_MESSAGES_JA).toEqual({});
    expect(transcriptStub.WORKING_FOLD_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.WORKING_FOLD_MESSAGES_ZH_TW).toEqual({});
    expect(transcriptStub.WORKING_FOLD_MESSAGES_RU).toEqual({});
    expect(transcriptStub.WORKING_FOLD_MESSAGES_AR).toEqual({});
  });
});
