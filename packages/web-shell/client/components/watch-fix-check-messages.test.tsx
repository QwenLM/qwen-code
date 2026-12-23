// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  WATCH_FIX_CHECK_MESSAGES_AR,
  WATCH_FIX_CHECK_MESSAGES_EN,
  WATCH_FIX_CHECK_MESSAGES_JA,
  WATCH_FIX_CHECK_MESSAGES_RU,
  WATCH_FIX_CHECK_MESSAGES_ZH,
  WATCH_FIX_CHECK_MESSAGES_ZH_TW,
} from './watch-fix-check-messages';
import { SIMPLIFIED_ONLY_GLYPHS } from '../test/zh-tw-glyphs';
import { I18nProvider, useI18n, type WebShellLanguage } from '../i18n';
import { createRoot } from 'react-dom/client';
import { act } from 'react';

const EXPECTED_KEYS = [
  'watchFix.checks.unchanged',
  'watchFix.checks.expand',
  'watchFix.checks.collapse',
] as const;

const CATALOGS = {
  en: WATCH_FIX_CHECK_MESSAGES_EN,
  'zh-CN': WATCH_FIX_CHECK_MESSAGES_ZH,
  'zh-TW': WATCH_FIX_CHECK_MESSAGES_ZH_TW,
  ru: WATCH_FIX_CHECK_MESSAGES_RU,
  ar: WATCH_FIX_CHECK_MESSAGES_AR,
  ja: WATCH_FIX_CHECK_MESSAGES_JA,
} as const;

function renderEntry(
  catalog: typeof WATCH_FIX_CHECK_MESSAGES_EN,
  key: string,
  vars?: Record<string, string | number>,
): string {
  const entry = catalog[key];
  expect(entry).toBeDefined();
  return typeof entry === 'function' ? entry(vars) : entry!;
}

describe('watch-fix-check-messages', () => {
  it('defines the exact same key set across all five locales', () => {
    const expected = [...EXPECTED_KEYS].sort();
    for (const [locale, catalog] of Object.entries(CATALOGS)) {
      expect(Object.keys(catalog).sort(), `locale=${locale}`).toEqual(expected);
    }
  });

  it('localizes every key away from English in all non-English catalogs', () => {
    for (const key of EXPECTED_KEYS) {
      const enVal = renderEntry(WATCH_FIX_CHECK_MESSAGES_EN, key, {
        pr: 20820,
        count: 3,
      });
      for (const locale of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const val = renderEntry(CATALOGS[locale], key, { pr: 20820, count: 3 });
        expect(val.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
        expect(val, `${locale}:${key}`).not.toBe(enVal);
      }
    }
  });

  it('keeps zh-TW free of simplified-only glyphs', () => {
    for (const key of EXPECTED_KEYS) {
      const rendered = renderEntry(WATCH_FIX_CHECK_MESSAGES_ZH_TW, key, {
        pr: 42,
        count: 5,
      });
      expect(rendered).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  it('handles English, Russian, and Arabic plural forms accurately', () => {
    expect(
      renderEntry(WATCH_FIX_CHECK_MESSAGES_EN, 'watchFix.checks.unchanged', {
        pr: 12,
        count: 1,
      }),
    ).toBe('PR #12 · 1 unchanged watch check');
    expect(
      renderEntry(WATCH_FIX_CHECK_MESSAGES_EN, 'watchFix.checks.unchanged', {
        pr: 12,
        count: 4,
      }),
    ).toBe('PR #12 · 4 unchanged watch checks');

    expect(
      renderEntry(WATCH_FIX_CHECK_MESSAGES_RU, 'watchFix.checks.unchanged', {
        pr: 12,
        count: 1,
      }),
    ).toContain('1 проверка');
    expect(
      renderEntry(WATCH_FIX_CHECK_MESSAGES_RU, 'watchFix.checks.unchanged', {
        pr: 12,
        count: 2,
      }),
    ).toContain('2 проверки');
    expect(
      renderEntry(WATCH_FIX_CHECK_MESSAGES_RU, 'watchFix.checks.unchanged', {
        pr: 12,
        count: 5,
      }),
    ).toContain('5 проверок');
    expect(
      renderEntry(WATCH_FIX_CHECK_MESSAGES_RU, 'watchFix.checks.unchanged', {
        pr: 12,
        count: 21,
      }),
    ).toContain('21 проверка');

    expect(
      renderEntry(WATCH_FIX_CHECK_MESSAGES_AR, 'watchFix.checks.unchanged', {
        pr: 12,
        count: 2,
      }),
    ).toContain('فحصان');
    expect(
      renderEntry(WATCH_FIX_CHECK_MESSAGES_AR, 'watchFix.checks.unchanged', {
        pr: 12,
        count: 5,
      }),
    ).toContain('5 فحوصات');
    expect(
      renderEntry(WATCH_FIX_CHECK_MESSAGES_AR, 'watchFix.checks.unchanged', {
        pr: 12,
        count: 11,
      }),
    ).toContain('11 فحصًا');
  });

  it.each(['en', 'zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as WebShellLanguage[])(
    'wires keys into live I18nProvider for %s',
    (language) => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      let resolved = '';

      function Probe() {
        const { t } = useI18n();
        resolved = t('watchFix.checks.unchanged', { pr: 99, count: 3 });
        return null;
      }

      act(() => {
        root.render(
          <I18nProvider language={language}>
            <Probe />
          </I18nProvider>,
        );
      });

      expect(resolved).toBe(
        renderEntry(CATALOGS[language], 'watchFix.checks.unchanged', {
          pr: 99,
          count: 3,
        }),
      );

      act(() => root.unmount());
      container.remove();
    },
  );
});
