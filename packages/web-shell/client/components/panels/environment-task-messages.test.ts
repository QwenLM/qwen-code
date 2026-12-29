/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  TASK_OBSERVABILITY_MESSAGES_AR,
  TASK_OBSERVABILITY_MESSAGES_EN,
  TASK_OBSERVABILITY_MESSAGES_JA,
  TASK_OBSERVABILITY_MESSAGES_RU,
  TASK_OBSERVABILITY_MESSAGES_ZH,
  TASK_OBSERVABILITY_MESSAGES_ZH_TW,
} from '../tasks/task-observability-messages';
import {
  ENVIRONMENT_TASK_MESSAGES_AR,
  ENVIRONMENT_TASK_MESSAGES_EN,
  ENVIRONMENT_TASK_MESSAGES_JA,
  ENVIRONMENT_TASK_MESSAGES_RU,
  ENVIRONMENT_TASK_MESSAGES_ZH,
  ENVIRONMENT_TASK_MESSAGES_ZH_TW,
} from './environment-task-messages';

describe('environment task catalog parity', () => {
  it('carries every key in all five shipped catalogs, preserves interpolation, and rides the transcript-stubbed catalog', () => {
    const keys = Object.keys(ENVIRONMENT_TASK_MESSAGES_EN).sort();
    expect(keys.length).toBeGreaterThan(0);
    expect(Object.keys(ENVIRONMENT_TASK_MESSAGES_ZH).sort()).toEqual(keys);
    expect(Object.keys(ENVIRONMENT_TASK_MESSAGES_ZH_TW).sort()).toEqual(keys);
    expect(Object.keys(ENVIRONMENT_TASK_MESSAGES_RU).sort()).toEqual(keys);
    expect(Object.keys(ENVIRONMENT_TASK_MESSAGES_AR).sort()).toEqual(keys);
    expect(Object.keys(ENVIRONMENT_TASK_MESSAGES_JA).sort()).toEqual(keys);
    expect(TASK_OBSERVABILITY_MESSAGES_EN).toMatchObject(
      ENVIRONMENT_TASK_MESSAGES_EN,
    );
    expect(TASK_OBSERVABILITY_MESSAGES_ZH).toMatchObject(
      ENVIRONMENT_TASK_MESSAGES_ZH,
    );
    expect(TASK_OBSERVABILITY_MESSAGES_ZH_TW).toMatchObject(
      ENVIRONMENT_TASK_MESSAGES_ZH_TW,
    );
    expect(TASK_OBSERVABILITY_MESSAGES_RU).toMatchObject(
      ENVIRONMENT_TASK_MESSAGES_RU,
    );
    expect(TASK_OBSERVABILITY_MESSAGES_AR).toMatchObject(
      ENVIRONMENT_TASK_MESSAGES_AR,
    );
    expect(TASK_OBSERVABILITY_MESSAGES_JA).toMatchObject(
      ENVIRONMENT_TASK_MESSAGES_JA,
    );

    expect(
      getTranslator('ar')('environment.taskMeta.events', { count: 1 }),
    ).toBe('حدث واحد');
    expect(
      getTranslator('ar')('environment.taskMeta.dropped', { count: 1 }),
    ).toBe('تم تجاهل سطر واحد');
    expect(
      getTranslator('ar')('environment.taskMeta.tools', { count: 1 }),
    ).toBe('أداة واحدة');
    expect(
      getTranslator('ar')('environment.taskMeta.events', { count: 2 }),
    ).toBe('حدثان');
    expect(
      getTranslator('ar')('environment.taskMeta.events', { count: 0 }),
    ).toBe('0 أحداث');
    expect(
      getTranslator('ar')('environment.taskMeta.dropped', { count: 0 }),
    ).toBe('تم تجاهل 0 سطر');
    expect(
      getTranslator('ar')('environment.taskMeta.tools', { count: 0 }),
    ).toBe('0 أدوات');

    const varsA = { running: 2, total: 7, count: 4, code: 13 };
    const varsB = { running: 3, total: 9, count: 6, code: 27 };

    for (const key of keys) {
      const enA = getTranslator('en')(key, varsA);
      expect(enA).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const a = getTranslator(language)(key, varsA);
        const b = getTranslator(language)(key, varsB);
        expect(a).not.toBe(key);
        expect(a).not.toBe(enA);
        for (const param of ['running', 'total', 'count', 'code'] as const) {
          if (!enA.includes(String(varsA[param]))) continue;
          expect(a).toContain(String(varsA[param]));
          expect(b).toContain(String(varsB[param]));
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${a}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
