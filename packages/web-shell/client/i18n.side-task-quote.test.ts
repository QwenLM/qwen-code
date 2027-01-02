/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';

describe('side-task batch quote i18n', () => {
  it.each(['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const)(
    'translates the side-task quote keys in %s',
    (language) => {
      const en = getTranslator('en');
      const t = getTranslator(language);
      for (const key of [
        'sideTask.quoteToMain',
        'sideTask.quoteSource',
        'sideTask.quoteBlocked',
        'sideTask.selectQuote',
        'sideTask.removeQuoteSelection',
        'sideTask.selectedQuotes',
        'sideTask.appendSelectedQuotes',
        'sideTask.clearQuoteSelection',
        'sideTask.quoteBatchTooLong',
      ] as const) {
        const enText = en(key, { title: 'T', count: 2 });
        expect(t(key, { title: 'T', count: 2 })).toBeTruthy();
        expect(t(key, { title: 'T', count: 2 })).not.toBe(enText);
      }
    },
  );

  it('pluralizes the side-task selected quote count in English and Arabic', () => {
    expect(getTranslator('en')('sideTask.selectedQuotes', { count: 1 })).toBe(
      '1 answer selected',
    );
    expect(getTranslator('en')('sideTask.selectedQuotes', { count: 3 })).toBe(
      '3 answers selected',
    );
    expect(getTranslator('ar')('sideTask.selectedQuotes', { count: 1 })).toBe(
      'إجابة واحدة محددة',
    );
    expect(getTranslator('ar')('sideTask.selectedQuotes', { count: 2 })).toBe(
      'إجابتان محددتان',
    );
    expect(getTranslator('ar')('sideTask.selectedQuotes', { count: 3 })).toBe(
      '3 إجابات محددة',
    );
  });
});
