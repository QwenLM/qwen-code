/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { diagnosticMessages } from './components/preview/diagnostic-messages';
import { WEB_SHELL_LANGUAGES } from './i18n-language';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';

describe('preview diagnostics message parity', () => {
  it('localizes every diagnostic message and keeps zh-TW Traditional', () => {
    const en = diagnosticMessages.en;
    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      for (const language of WEB_SHELL_LANGUAGES) {
        if (language === 'en') continue;
        const translated = diagnosticMessages[language][key];
        expect(translated, `${language}.${key}`).not.toBe(en[key]);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
