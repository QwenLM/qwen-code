/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import type { WebShellLanguage } from '../../i18n-language';
import type { AutofixPrCommandAction } from './autofix-pr-command';
import { autofixPrCommandMessages } from './autofix-pr-command-i18n';

const LANGUAGES: readonly WebShellLanguage[] = [
  'en',
  'zh-CN',
  'zh-TW',
  'ru',
  'ar',
  'ja',
];

describe('autofix-pr-command-i18n', () => {
  it('ships all five locales with the same action keys and neutral wording', () => {
    const en = autofixPrCommandMessages.en;
    expect(en).toEqual({
      actions: {
        start: 'Watch and fix',
        resume: 'Resume watch',
        stop: 'Stop watch',
        status: 'Check watch status',
      },
      showRaw: 'Show original command',
      hideRaw: 'Hide original command',
    });
    for (const language of LANGUAGES) {
      const pack = autofixPrCommandMessages[language];
      expect(Object.keys(pack.actions).sort()).toEqual(
        Object.keys(en.actions).sort(),
      );
      expect(pack.showRaw.length).toBeGreaterThan(0);
      expect(pack.hideRaw.length).toBeGreaterThan(0);
      if (language === 'en') continue;
      for (const action of Object.keys(
        en.actions,
      ) as AutofixPrCommandAction[]) {
        expect(pack.actions[action].length).toBeGreaterThan(0);
        expect(pack.actions[action]).not.toBe(en.actions[action]);
      }
      expect(pack.showRaw).not.toBe(en.showRaw);
      expect(pack.hideRaw).not.toBe(en.hideRaw);
    }
  });

  it('keeps zh-TW free of Simplified-only glyphs', () => {
    const pack = autofixPrCommandMessages['zh-TW'];
    expect(JSON.stringify(pack).match(SIMPLIFIED_ONLY_GLYPHS)).toBeNull();
  });
});
