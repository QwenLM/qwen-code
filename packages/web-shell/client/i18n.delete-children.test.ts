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

const LOWER_BOUND_KEYS = new Set<string>([
  'sidebar.deleteConfirmIncludeChildren',
  'sidebar.bulkDeleteConfirmIncludeChildren',
  'sidebar.deleteConfirmActiveChildrenWarning',
  'sidebar.deleteConfirmProtectedChildrenSkipped',
]);

describe('delete confirmation sub-session catalog parity', () => {
  it('translates every delete-children key in all non-English catalogs and preserves count and lower-bound markers', () => {
    const locales = ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const;
    for (const key of DELETE_CHILDREN_KEYS) {
      for (const count of [1, 2, 3]) {
        for (const atLeast of [0, 1]) {
          const vars = { count, atLeast };
          const en = getTranslator('en')(key, vars);
          expect(en).not.toBe(key);
          if (LOWER_BOUND_KEYS.has(key) && atLeast === 1) {
            expect(en).toContain(`${count}+`);
          }
          for (const language of locales) {
            const translated = getTranslator(language)(key, vars);
            expect(translated).not.toBe(key);
            expect(translated).not.toBe(en);
            if (en.includes(`${count}+`)) {
              expect(translated).toContain(`${count}+`);
            }
            if (language === 'zh-TW') {
              expect(`${key}: ${translated}`).not.toMatch(
                SIMPLIFIED_ONLY_GLYPHS,
              );
            }
          }
        }
      }
    }
  });
});
