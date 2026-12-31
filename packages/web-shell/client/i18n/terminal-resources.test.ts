/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../i18n-language';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs';
import { terminalResources } from './terminal-resources';

describe('terminal resources i18n', () => {
  it('translates every value in every locale and keeps zh-TW free of Simplified-only glyphs', () => {
    const keys = Object.keys(terminalResources.en);
    expect(keys.length).toBeGreaterThan(0);
    for (const language of WEB_SHELL_LANGUAGES) {
      expect(Object.keys(terminalResources[language])).toEqual(keys);
      for (const key of keys) {
        const value = terminalResources[language][key]!;
        expect(value.trim().length).toBeGreaterThan(0);
        if (language !== 'en') {
          expect(value).not.toBe(terminalResources.en[key]);
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
