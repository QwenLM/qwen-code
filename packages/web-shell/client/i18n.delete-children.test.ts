/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';

const DELETE_CHILDREN_KEYS = [
  'sidebar.deleteConfirmIncludeChildren',
  'sidebar.bulkDeleteConfirmIncludeChildren',
  'sidebar.deleteConfirmIncludeChildrenUnknown',
  'sidebar.deleteConfirmActiveChildrenWarning',
  'sidebar.deleteConfirmProtectedChildrenSkipped',
  'sidebar.deleteConfirmIncludesCurrentChildHint',
  'sidebar.deleteChildrenSkippedNotice',
] as const;

describe('delete confirmation sub-session catalog parity', () => {
  it('translates every delete-children key in all non-English catalogs and preserves count and lower-bound markers', () => {
    const locales = ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const;
    for (const key of DELETE_CHILDREN_KEYS) {
      const en = getTranslator('en')(key, { count: 3, atLeast: 1 });
      expect(en).not.toBe(key);
      for (const language of locales) {
        const translated = getTranslator(language)(key, {
          count: 3,
          atLeast: 1,
        });
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (en.includes('3+')) expect(translated).toContain('3+');
        else if (en.includes('3')) expect(translated).toContain('3');
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
