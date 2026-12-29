import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';

describe('web-shell sender lineage i18n', () => {
  it('localizes the sender lineage labels in every catalog', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const;
    const withWorkspace = [
      'user.sentFrom',
      'user.sentTo',
      'user.sentFromParentWorkspace',
    ] as const;
    for (const language of locales) {
      const t = getTranslator(language);
      for (const key of withWorkspace) {
        const label = t(key, { session: 'S', workspace: 'W' });
        expect(label).not.toBe(key);
        expect(label).toContain('S');
        expect(label).toContain('W');
      }
      const parent = t('user.sentFromParent', {
        session: 'S',
        workspace: 'W',
      });
      expect(parent).not.toBe('user.sentFromParent');
      expect(parent).toContain('S');
      expect(parent).not.toContain('W');
      expect(t('user.sentFromByPerson')).not.toBe('user.sentFromByPerson');
    }
    const english = getTranslator('en');
    expect(english('user.sentFromParent', { session: 'S' })).not.toContain('W');
    const badgeEn = english('user.sentFromByPerson');
    expect(badgeEn).toBe('Sent by person');
    for (const language of locales.slice(1)) {
      expect(getTranslator(language)('user.sentFromByPerson')).not.toBe(
        badgeEn,
      );
    }
  });
});
