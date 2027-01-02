/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs';
import { selectionLabels } from './web-preview-selection';

const LANGUAGES = ['zh-CN', 'zh-TW', 'ja', 'ru', 'ar'] as const;
const EN_KEYS = Object.keys(selectionLabels.en).sort();

describe('web preview selection label parity', () => {
  it('keeps the same keys in every shipped language', () => {
    for (const language of LANGUAGES) {
      expect(Object.keys(selectionLabels[language]).sort()).toEqual(EN_KEYS);
    }
  });

  it('localizes every selection label and avoids simplified zh-TW glyphs', () => {
    for (const language of LANGUAGES) {
      for (const key of EN_KEYS as Array<keyof typeof selectionLabels.en>) {
        const source = selectionLabels.en[key];
        const translated = selectionLabels[language][key];
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(source);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
