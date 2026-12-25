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

  it('uses spreadsheet.* or csv.* prefixes and maintains identical keys across all six locales', () => {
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
      ['JA', realMessages.SPREADSHEET_MESSAGES_JA],
    ] as const) {
      expect(Object.keys(catalog).sort(), `Locale ${label} key parity`).toEqual(
        enKeys,
      );
    }
  });

  it('resolves every key through the main i18n translator in all languages without simplified glyphs in zh-TW', () => {
    const vars = {
      address: 'B4',
      range: 'A1:AY1960',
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

  it('keeps the preview dimensions, zero matches and sheet address in every locale', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      const t = getTranslator(language);
      const dimensions = { count: 999, columns: 100 };
      const preview = t('csv.previewCount', dimensions);
      expect(preview.match(/\d+/g)).toEqual(['999', '100']);
      expect(
        t('csv.previewCount', { ...dimensions, matched: 0 }).match(/\d+/g),
      ).toEqual(['0', '999', '100']);
      expect(t('spreadsheet.previewRange', { range: 'A1:AY1960' })).toContain(
        'A1:AY1960',
      );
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

  it('row-count messages are plural-aware (R1-14)', () => {
    expect(getTranslator('en')('csv.rowCount', { count: 1 })).toBe('1 row');
    expect(getTranslator('en')('csv.rowCount', { count: 42 })).toBe('42 rows');
    expect(
      getTranslator('en')('csv.filteredRowCount', { matched: 1, total: 1 }),
    ).toBe('1 / 1 row');
    expect(getTranslator('ru')('csv.rowCount', { count: 1 })).toContain(
      'строка',
    );
    expect(getTranslator('ru')('csv.rowCount', { count: 5 })).toContain(
      'строк',
    );
    expect(getTranslator('ar')('csv.rowCount', { count: 1 })).toContain('صف');
    expect(getTranslator('ar')('csv.rowCount', { count: 3 })).toContain('صفوف');
  });
});
