/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  inboxCaseRoutingMessages,
  routingMessages,
} from './inbox-case-routing-messages';
import { inboxModelPickerMessages } from './inbox-model-picker-messages';
import { inboxModelPoolMessages } from './inbox-model-pool-messages';
import { inboxModelSummaryMessages } from './inbox-model-summary-messages';
import { inboxSettingsNavigationMessages } from './inbox-settings-navigation-messages';

const catalogs = {
  picker: inboxModelPickerMessages,
  pool: inboxModelPoolMessages,
  summary: inboxModelSummaryMessages,
  navigation: inboxSettingsNavigationMessages,
} as const;

describe('Event Inbox model messages', () => {
  it.each([
    ['ru', /\p{Script=Cyrillic}/u],
    ['ar', /\p{Script=Arabic}/u],
    ['ja', /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]/u],
  ] as const)(
    'uses the expected script for %s routing labels',
    (language, script) => {
      const label = routingMessages(language);
      for (const key of Object.keys(inboxCaseRoutingMessages) as Array<
        keyof typeof inboxCaseRoutingMessages
      >) {
        expect(label(key)).toMatch(script);
      }
    },
  );

  it.each(Object.entries(inboxCaseRoutingMessages))(
    'routing message %s covers every Web Shell language',
    (key, translations) => {
      expect(translations).toHaveLength(WEB_SHELL_LANGUAGES.length);
      for (const [index, language] of WEB_SHELL_LANGUAGES.entries()) {
        const text = translations[index]?.trim();
        expect(text, `${language}:${key}`).toBeTruthy();
        if (language !== 'en') {
          expect(text, `${language}:${key}`).not.toBe(translations[0].trim());
        }
        if (language === 'zh-TW') {
          expect(text, `${language}:${key}`).not.toMatch(
            SIMPLIFIED_ONLY_GLYPHS,
          );
        }
      }
    },
  );

  it.each(Object.entries(catalogs))(
    '%s catalog covers every Web Shell language with distinct translations',
    (_name, catalog) => {
      expect(Object.keys(catalog).sort()).toEqual(
        [...WEB_SHELL_LANGUAGES].sort(),
      );
      const english = catalog.en as Record<string, string>;
      for (const language of WEB_SHELL_LANGUAGES) {
        const localized = catalog[language] as Record<string, string>;
        expect(Object.keys(localized).sort()).toEqual(
          Object.keys(english).sort(),
        );
        for (const key of Object.keys(english)) {
          expect(localized[key]?.trim(), `${language}:${key}`).toBeTruthy();
          if (language !== 'en') {
            expect(localized[key], `${language}:${key}`).not.toBe(english[key]);
          }
          if (language === 'zh-TW') {
            expect(localized[key], `${language}:${key}`).not.toMatch(
              SIMPLIFIED_ONLY_GLYPHS,
            );
          }
        }
      }
    },
  );
});
