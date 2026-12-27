/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';

const CHANNEL_HEALTH_KEYS = [
  'channels.health.all',
  'channels.health.filter',
  'channels.health.inbound',
  'channels.health.outbound',
  'channels.health.poll',
  'channels.health.none',
  'channels.health.noneTruncated',
  'channels.startsWithServe',
  'channels.startsWithServe.description',
  'channels.action.startWithServeNamed',
  'channels.action.restartNamed',
] as const;

const CHANNEL_HEALTH_VARS: Partial<
  Record<(typeof CHANNEL_HEALTH_KEYS)[number], { name: string }>
> = {
  'channels.action.startWithServeNamed': { name: 'bot' },
  'channels.action.restartNamed': { name: 'bot' },
};

describe('channel health catalog parity', () => {
  it('carries all channel health and startup keys in every shipped catalog', () => {
    for (const key of CHANNEL_HEALTH_KEYS) {
      const vars = CHANNEL_HEALTH_VARS[key];
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      if (vars) expect(en).toContain('bot');
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (vars) expect(translated).toContain('bot');
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
