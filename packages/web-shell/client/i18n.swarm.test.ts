/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import { SWARM_PANEL_MESSAGES_EN } from './components/swarm/swarm-messages';

describe('swarm panel i18n catalog parity', () => {
  it('localizes every swarm.* key across all shipped Web Shell locales', () => {
    const keys = [
      ...Object.keys(SWARM_PANEL_MESSAGES_EN),
      'settings.label.experimental.swarm',
      'settings.description.experimental.swarm',
    ];
    expect(keys.length).toBeGreaterThan(50);
    const vars = {
      done: 4,
      total: 7,
      count: 3,
      seq: 8,
      targets: '@qa',
      duration: '2m 15s',
      cursor: 5,
      title: 'Search API',
    };
    for (const key of keys) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ja', 'ru', 'ar'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
