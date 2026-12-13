/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator, WEB_SHELL_LANGUAGES } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as realMessages from './spreadsheet-messages';
import * as transcriptStub from './spreadsheet-messages.transcript-stub';

describe('spreadsheet and CSV preview messages', () => {
  const enKeys = Object.keys(realMessages.SPREADSHEET_MESSAGES_EN).sort();

  it('uses spreadsheet.* or csv.* prefixes and maintains exact 1-to-1 key parity across all 5 locales', () => {
    expect(enKeys.length).toBeGreaterThan(0);
    for (const key of enKeys) {
      expect(
        key.startsWith('spreadsheet.') || key.startsWith('csv.'),
        `Unexpected message key prefix: ${key}`,
      ).toBe(true);
    }

    for (const [label, catalog] of [
      ['ZH', realMessages.SPREADSHEET_MESSAGES_ZH],
      ['ZH_TW', realMessages.SPREADSHEET_MESSAGES_ZH_TW],
      ['RU', realMessages.SPREADSHEET_MESSAGES_RU],
      ['AR', realMessages.SPREADSHEET_MESSAGES_AR],
    ] as const) {
      expect(Object.keys(catalog).sort(), `Locale ${label} key parity`).toEqual(
        enKeys,
      );
    }
  });

  it('resolves every key through the main i18n translator in all languages without simplified glyphs in zh-TW', () => {
    const vars = {
      address: 'B4',
      column: 'Revenue',
      count: 42,
      matched: 5,
      total: 42,
      cells: '100,000',
      columns: '500',
      rows: '50,000',
      name: 'sales.csv',
    };

    for (const key of enKeys) {
      const enText = getTranslator('en')(key, vars);
      expect(enText).not.toBe(key);
      expect(enText.trim().length).toBeGreaterThan(0);

      for (const language of WEB_SHELL_LANGUAGES) {
        const localized = getTranslator(language)(key, vars);
        expect(localized, `${language}:${key}`).not.toBe(key);
        expect(localized.trim().length, `${language}:${key}`).toBeGreaterThan(
          0,
        );
        if (language !== 'en') {
          expect(localized, `${language}:${key} should be translated`).not.toBe(
            enText,
          );
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${localized}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('provides an empty transcript stub with identical exports', () => {
    expect(Object.keys(transcriptStub).sort()).toEqual(
      Object.keys(realMessages).sort(),
    );
    for (const value of Object.values(transcriptStub)) {
      expect(value).toEqual({});
    }
  });
});
