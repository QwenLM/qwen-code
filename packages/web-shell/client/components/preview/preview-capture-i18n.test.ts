/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { getTranslator, loadLanguage } from '../../i18n';
import { AR_INTERACTIVE_MESSAGES } from '../../i18n/ar-interactive';
import { comparisonMessages } from './comparison-messages';

const captureKeys = [
  'previewCapture.title',
  'previewCapture.tab',
  'previewCapture.file',
  'previewCapture.crop',
  'previewCapture.apply',
  'previewCapture.mark',
  'previewCapture.box',
  'previewCapture.reset',
  'previewCapture.save',
  'previewCapture.failed',
];

it.each(['en', 'zh-CN', 'zh-TW', 'ja', 'ru', 'ar'] as const)(
  '%s provides localized capture and comparison controls',
  async (language) => {
    await loadLanguage(language);
    const t = getTranslator(language);
    const english = getTranslator('en');
    for (const key of captureKeys) {
      const text = t(key);
      expect(text.trim()).not.toBe('');
      expect(text).not.toBe(key);
      if (language !== 'en') expect(text).not.toBe(english(key));
      if (language === 'ar') expect(AR_INTERACTIVE_MESSAGES[key]).toBe(text);
    }
    const copy = comparisonMessages[language];
    expect(copy.position).not.toBe(copy.slider);
    for (const key of ['position', 'current', 'reselect'] as const) {
      expect(copy[key].trim()).not.toBe('');
      if (language !== 'en')
        expect(copy[key]).not.toBe(comparisonMessages.en[key]);
    }
  },
);
