/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  AUTO_APPROVAL_MESSAGE_KEYS,
  WEB_SHELL_LANGUAGES,
  getTranslator,
} from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';

describe('web-shell Auto approval catalogs', () => {
  it.skipIf(import.meta.env.MODE === 'transcript')(
    'keeps auto approval keys in sync across production catalogs',
    async () => {
      const { lazyCatalogs } =
        await vi.importActual<typeof import('./i18n-catalogs.js')>(
          './i18n-catalogs.js',
        );
      expect(AUTO_APPROVAL_MESSAGE_KEYS).toContain('autoApproval.title');
      const english = getTranslator('en');
      for (const language of WEB_SHELL_LANGUAGES) {
        if (language === 'en') continue;
        const catalog = await lazyCatalogs.get(language)?.();
        const keys = Object.keys(catalog ?? {}).filter((key) =>
          key.startsWith('autoApproval.'),
        );
        expect({ language, keys: keys.sort() }).toEqual({
          language,
          keys: [...AUTO_APPROVAL_MESSAGE_KEYS].sort(),
        });
        for (const key of AUTO_APPROVAL_MESSAGE_KEYS) {
          const value = catalog?.[key];
          expect(typeof value, `${language}: ${key}`).toBe('string');
          expect(value, `${language}: ${key}`).not.toBe(english(key));
          if (language === 'zh-TW') {
            expect(`${key}: ${String(value)}`).not.toMatch(
              SIMPLIFIED_ONLY_GLYPHS,
            );
          }
        }
      }
    },
  );

  it.skipIf(import.meta.env.MODE === 'transcript')(
    'keeps the localized Auto mode list labels',
    async () => {
      const { lazyCatalogs } =
        await vi.importActual<typeof import('./i18n-catalogs.js')>(
          './i18n-catalogs.js',
        );
      const expected = {
        'zh-CN': 'Auto（auto）',
        'zh-TW': 'Auto（auto）',
        ru: 'Auto (auto)',
        ar: 'Auto (auto)',
        ja: 'Auto (auto)',
      } as const;
      for (const [language, label] of Object.entries(expected)) {
        const catalog = await lazyCatalogs.get(
          language as keyof typeof expected,
        )?.();
        expect({
          language,
          label: catalog?.['mode.listLabel.auto'],
        }).toEqual({ language, label });
      }
    },
  );
});
