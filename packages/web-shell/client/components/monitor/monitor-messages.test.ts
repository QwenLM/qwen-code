/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as monitorReal from './monitor-messages';
import * as monitorStub from './monitor-messages.transcript-stub';

describe('monitor and sub-session fleet i18n catalog parity', () => {
  it('defines every key directly in all five locale packs', () => {
    const enKeys = Object.keys(monitorReal.MONITOR_MESSAGES_EN).sort();
    expect(enKeys.length).toBeGreaterThan(20);
    for (const [name, pack] of [
      ['ZH', monitorReal.MONITOR_MESSAGES_ZH],
      ['ZH_TW', monitorReal.MONITOR_MESSAGES_ZH_TW],
      ['RU', monitorReal.MONITOR_MESSAGES_RU],
      ['AR', monitorReal.MONITOR_MESSAGES_AR],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
  });

  it('keeps one empty transcript stub per real catalog export', () => {
    expect(Object.keys(monitorStub).sort()).toEqual(
      Object.keys(monitorReal).sort(),
    );
    for (const value of Object.values(monitorStub)) {
      expect(value).toEqual({});
    }
  });

  it('translates every key away from English and keeps zh-TW free of simplified-only glyphs', () => {
    const vars = {
      count: 4,
      max: 6,
      name: 'Slice 4',
      id: 'abcd1234',
      active: 3,
      attention: 2,
      total: 5,
      completed: 2,
      running: 1,
      waiting: 1,
      failed: 1,
    };
    for (const key of Object.keys(monitorReal.MONITOR_MESSAGES_EN)) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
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
