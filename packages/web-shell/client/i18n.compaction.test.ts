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
    'contextUsage.viewInConversation',
  ])('translates %s without falling back to English', (key) => {
    expect(getTranslator('en')(key)).not.toBe(key);
    for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      const translated = getTranslator(language)(key);
      expect(translated).not.toBe(key);
      expect(translated).not.toBe(getTranslator('en')(key));
    }
  });

  it('uses Russian token plurals for ungrouped counts', () => {
    const t = getTranslator('ru');
    const usage = (total: string) =>
      t('contextUsage.accessibleUsage', { used: '123', total });
    expect(usage('1')).toBe('Использовано 123 из 1 токен');
    expect(usage('2')).toBe('Использовано 123 из 2 токена');
    expect(usage('5')).toBe('Использовано 123 из 5 токенов');
    expect(usage('21')).toBe('Использовано 123 из 21 токен');
    expect(usage('22')).toBe('Использовано 123 из 22 токена');
    expect(usage('25')).toBe('Использовано 123 из 25 токенов');
    expect(usage('1,024')).toBe('Использовано 123 из 1,024 токена');
  });

  it('selects Russian token plurals for compaction results', () => {
    const t = getTranslator('ru');
    expect(
      t('contextCompression.result', { from: '850', to: '421' }),
    ).toContain('421 токен');
    expect(t('contextCompression.result', { from: '850', to: '22' })).toContain(
      '22 токена',
    );
    expect(
      t('contextCompression.result', { from: '850', to: '~1.2M' }),
    ).toContain('~1.2M токенов');
  });

  it('keeps the Japanese compaction unit localized', () => {
    const result = getTranslator('ja')('contextCompression.result', {
      from: '128k',
      to: '100k',
    });
    expect(result).toContain('トークン');
    expect(result).not.toContain('tokens');
  });

  it.each(['en', 'zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const)(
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
