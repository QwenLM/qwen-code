/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { WEB_SHELL_LANGUAGES, getTranslator } from './i18n';
import type { WebShellLanguage } from './i18n';

describe('channel platform picker i18n', () => {
  it('defines the generic-webhook platform name for every language', async () => {
    const key = 'channels.platform.name.generic-webhook';
    const en = getTranslator('en')(key);
    expect(en).not.toBe(key);
    const translatedLanguages: WebShellLanguage[] = ['zh-CN', 'zh-TW', 'ja'];
    for (const language of WEB_SHELL_LANGUAGES) {
      const value = getTranslator(language)(key);
      expect(value).not.toBe(key);
      if (translatedLanguages.includes(language)) {
        expect(value).not.toBe(en);
      }
    }
    const { lazyCatalogs } =
      await vi.importActual<typeof import('./i18n-catalogs.js')>(
        './i18n-catalogs.js',
      );
    for (const language of WEB_SHELL_LANGUAGES) {
      if (language === 'en') continue;
      const catalog = await lazyCatalogs.get(language)?.();
      expect(catalog && Object.hasOwn(catalog, key)).toBe(true);
    }
  });

  it('owns the picker message keys in every non-English lazy catalog', async () => {
    const keys = [
      'channels.availablePlatforms',
      'channels.availablePlatforms.description',
      'channels.platform.configureNamed',
      'channels.platform.add',
      'channels.platform.name.dingtalk',
      'channels.platform.name.feishu',
      'channels.platform.name.wecom',
      'channels.platform.name.generic-webhook',
      'channels.method.title',
      'channels.method.description',
      'channels.method.applicationBot',
      'channels.method.applicationBot.description',
      'channels.method.intelligentBot',
      'channels.method.intelligentBot.description',
      'channels.method.webhook',
      'channels.method.webhook.description',
    ];
    const { lazyCatalogs } =
      await vi.importActual<typeof import('./i18n-catalogs.js')>(
        './i18n-catalogs.js',
      );
    for (const language of WEB_SHELL_LANGUAGES) {
      if (language === 'en') continue;
      const catalog = await lazyCatalogs.get(language)?.();
      for (const key of keys) {
        expect(
          catalog && Object.hasOwn(catalog, key),
          `${language}: ${key}`,
        ).toBe(true);
      }
    }
  });
});
