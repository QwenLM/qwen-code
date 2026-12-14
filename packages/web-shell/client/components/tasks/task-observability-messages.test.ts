/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator, WEB_SHELL_LANGUAGES } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import * as realMessages from './task-observability-messages';
import * as stubMessages from './task-observability-messages.transcript-stub';

const SAMPLE_VARS: Record<string, string | number> = {
  delta: '250 ms',
  duration: '2m 10s',
  target: '/tmp/watch.log',
  matched: 2,
  total: 10,
  count: 12,
  max: 100,
  remaining: '45s',
};

describe('task-observability-messages catalog parity', () => {
  it('defines every key across all five locales with non-empty translations', () => {
    const enKeys = Object.keys(
      realMessages.TASK_OBSERVABILITY_MESSAGES_EN,
    ).sort();
    expect(enKeys.length).toBeGreaterThan(20);

    const packs = [
      ['EN', realMessages.TASK_OBSERVABILITY_MESSAGES_EN],
      ['ZH', realMessages.TASK_OBSERVABILITY_MESSAGES_ZH],
      ['ZH_TW', realMessages.TASK_OBSERVABILITY_MESSAGES_ZH_TW],
      ['RU', realMessages.TASK_OBSERVABILITY_MESSAGES_RU],
      ['AR', realMessages.TASK_OBSERVABILITY_MESSAGES_AR],
    ] as const;

    for (const [name, pack] of packs) {
      expect(Object.keys(pack).sort(), `${name} key parity`).toEqual(enKeys);
    }

    for (const lang of WEB_SHELL_LANGUAGES) {
      const t = getTranslator(lang);
      for (const key of enKeys) {
        const rendered = t(key, SAMPLE_VARS);
        expect(rendered, `${lang}:${key}`).not.toBe(key);
        expect(rendered.trim().length, `${lang}:${key}`).toBeGreaterThan(0);
      }
    }
  });

  it('keeps zh-TW free of Simplified-only glyphs and keeps transcript stub empty', () => {
    for (const [key, entry] of Object.entries(
      realMessages.TASK_OBSERVABILITY_MESSAGES_ZH_TW,
    )) {
      const rendered = typeof entry === 'function' ? entry(SAMPLE_VARS) : entry;
      expect(
        SIMPLIFIED_ONLY_GLYPHS.test(rendered),
        `Simplified glyph found in zh-TW key ${key}: ${rendered}`,
      ).toBe(false);
    }

    expect(Object.keys(stubMessages).sort()).toEqual(
      Object.keys(realMessages).sort(),
    );
    for (const value of Object.values(stubMessages)) {
      expect(value).toEqual({});
    }
  });
});
