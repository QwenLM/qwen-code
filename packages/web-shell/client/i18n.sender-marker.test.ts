import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';

describe('web-shell sender lineage i18n', () => {
  it('localizes the sender lineage labels in every catalog', () => {
    const locales = ['zh-CN', 'zh-TW', 'ru', 'ar'] as const;
    const parameterized = [
      'user.sentFrom',
      'user.sentTo',
      'user.sentFromParent',
      'user.sentFromParentWorkspace',
    ] as const;
    for (const key of parameterized) {
      const en = getTranslator('en')(key, { session: 'S', workspace: 'W' });
      expect(en).not.toBe(key);
      expect(en).toContain('S');
      for (const language of locales) {
        const translated = getTranslator(language)(key, {
          session: 'S',
          workspace: 'W',
        });
        expect(translated).not.toBe(en);
        expect(translated).toContain('S');
      }
    }
    // The parent labels carry the workspace only in the cross-workspace form.
    expect(
      getTranslator('en')('user.sentFromParent', { session: 'S' }),
    ).not.toContain('W');
    const badgeEn = getTranslator('en')('user.sentFromByPerson');
    expect(badgeEn).toBe('Sent by person');
    for (const language of locales) {
      expect(getTranslator(language)('user.sentFromByPerson')).not.toBe(
        badgeEn,
      );
    }
  });
});
