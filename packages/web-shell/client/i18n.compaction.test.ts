/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';

describe('web-shell context compaction translations', () => {
  it.each([
    'settings.label.context.autoCompactThreshold',
    'settings.description.context.autoCompactThreshold',
    'contextUsage.compactionSettings',
    'contextUsage.viewInConversation',
  ])('translates %s without falling back to English', (key) => {
    expect(getTranslator('en')(key)).not.toBe(key);
    for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
      const translated = getTranslator(language)(key);
      expect(translated).not.toBe(key);
      expect(translated).not.toBe(getTranslator('en')(key));
    }
  });

  it.each(['en', 'zh-CN', 'zh-TW', 'ru', 'ar'] as const)(
    'keeps usage counts and threshold units in %s',
    (language) => {
      const t = getTranslator(language);
      const english = getTranslator('en');
      const counts = { used: '123', total: '987' };
      const usage = t('contextUsage.accessibleUsage', counts);
      expect(usage).toContain(counts.used);
      expect(usage).toContain(counts.total);
      if (language !== 'en') {
        expect(usage).not.toBe(english('contextUsage.accessibleUsage', counts));
      }
      const description = t(
        'settings.description.context.autoCompactThreshold',
      );
      expect(description).toContain('0.01');
      expect(description).toMatch(/[(（]1[)）]/);
      expect(description).toContain('0.85');
      const bounds = { min: '20', max: '90' };
      const invalid = t('settings.autoCompactThreshold.invalid', bounds);
      expect(invalid).toContain(bounds.min);
      expect(invalid).toContain(bounds.max);
      if (language !== 'en') {
        expect(invalid).not.toBe(
          english('settings.autoCompactThreshold.invalid', bounds),
        );
      }
    },
  );
});
