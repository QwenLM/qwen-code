/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';

const WEB_PREVIEW_SERVICE_KEYS = [
  'webPreview.reuse',
  'webPreview.new',
  'webPreview.services.heading',
  'webPreview.services.monitor',
  'webPreview.services.published',
  'webPreview.services.local',
] as const;

describe('web preview service catalog parity', () => {
  it('localizes preview menu and service keys in every shipped catalog', () => {
    const en = getTranslator('en');
    for (const key of WEB_PREVIEW_SERVICE_KEYS) {
      const source = en(key);
      expect(source).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ja', 'ru', 'ar'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(source);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
