/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  ENVIRONMENT_TASK_MESSAGES_AR,
  ENVIRONMENT_TASK_MESSAGES_EN,
  ENVIRONMENT_TASK_MESSAGES_RU,
  ENVIRONMENT_TASK_MESSAGES_ZH,
  ENVIRONMENT_TASK_MESSAGES_ZH_TW,
} from './environment-task-messages';
import * as transcriptStub from './environment-task-messages.transcript-stub';

const CONFIG_PATH = resolve(import.meta.dirname, '../../../vite.lib.config.ts');
const MODULE = './client/components/panels/environment-task-messages.ts';
const STUB =
  './client/components/panels/environment-task-messages.transcript-stub.ts';

function transcriptStubPairs(): string[][] {
  const source = readFileSync(CONFIG_PATH, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const start = source.indexOf('const TRANSCRIPT_STUBS = new Map(');
  if (start < 0) throw new Error('TRANSCRIPT_STUBS map not found');
  const end = source.indexOf('\n);', start);
  if (end < 0) throw new Error('TRANSCRIPT_STUBS map is not closed');
  const pairs: string[][] = [];
  for (const match of source
    .slice(start, end)
    .matchAll(/\[\s*'([^']+)',\s*'([^']+)',\s*\]/g)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

describe('environment task catalog parity', () => {
  it('carries every key in all five shipped catalogs, preserves interpolation, and keeps the transcript stub empty', () => {
    const keys = Object.keys(ENVIRONMENT_TASK_MESSAGES_EN).sort();
    expect(keys.length).toBeGreaterThan(0);
    expect(Object.keys(ENVIRONMENT_TASK_MESSAGES_ZH).sort()).toEqual(keys);
    expect(Object.keys(ENVIRONMENT_TASK_MESSAGES_ZH_TW).sort()).toEqual(keys);
    expect(Object.keys(ENVIRONMENT_TASK_MESSAGES_RU).sort()).toEqual(keys);
    expect(Object.keys(ENVIRONMENT_TASK_MESSAGES_AR).sort()).toEqual(keys);

    expect(transcriptStub.ENVIRONMENT_TASK_MESSAGES_EN).toEqual({});
    expect(transcriptStub.ENVIRONMENT_TASK_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.ENVIRONMENT_TASK_MESSAGES_ZH_TW).toEqual({});
    expect(transcriptStub.ENVIRONMENT_TASK_MESSAGES_RU).toEqual({});
    expect(transcriptStub.ENVIRONMENT_TASK_MESSAGES_AR).toEqual({});
    expect(Object.keys(transcriptStub).sort()).toEqual(
      Object.keys({
        ENVIRONMENT_TASK_MESSAGES_AR,
        ENVIRONMENT_TASK_MESSAGES_EN,
        ENVIRONMENT_TASK_MESSAGES_RU,
        ENVIRONMENT_TASK_MESSAGES_ZH,
        ENVIRONMENT_TASK_MESSAGES_ZH_TW,
      }).sort(),
    );
    expect(transcriptStubPairs()).toContainEqual([MODULE, STUB]);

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
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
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
