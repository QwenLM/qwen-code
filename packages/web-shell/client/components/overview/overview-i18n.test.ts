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
import * as overviewMessages from './overview-messages';
import * as overviewStub from './overview-messages.transcript-stub';

const OVERVIEW_KEYS = Object.keys(overviewMessages.OVERVIEW_MESSAGES_EN).sort();

describe('overview-messages catalog & transcript stub parity', () => {
  it('defines matching key sets across EN, ZH, ZH_TW, RU, and AR', () => {
    expect(OVERVIEW_KEYS.length).toBeGreaterThan(0);
    for (const [, catalog] of [
      ['ZH', overviewMessages.OVERVIEW_MESSAGES_ZH],
      ['ZH_TW', overviewMessages.OVERVIEW_MESSAGES_ZH_TW],
      ['RU', overviewMessages.OVERVIEW_MESSAGES_RU],
      ['AR', overviewMessages.OVERVIEW_MESSAGES_AR],
      ['JA', overviewMessages.OVERVIEW_MESSAGES_JA],
    ] as const) {
      expect(Object.keys(catalog).sort()).toEqual(OVERVIEW_KEYS);
    }
  });

  it('keeps the transcript stub empty and registered in vite.lib.config.ts', () => {
    expect(overviewStub.OVERVIEW_MESSAGES_EN).toEqual({});
    expect(overviewStub.OVERVIEW_MESSAGES_ZH).toEqual({});
    expect(overviewStub.OVERVIEW_MESSAGES_ZH_TW).toEqual({});
    expect(overviewStub.OVERVIEW_MESSAGES_RU).toEqual({});
    expect(overviewStub.OVERVIEW_MESSAGES_AR).toEqual({});
    expect(overviewStub.OVERVIEW_MESSAGES_JA).toEqual({});

    const viteLibConfig = readFileSync(
      resolve(__dirname, '../../../vite.lib.config.ts'),
      'utf8',
    );
    expect(viteLibConfig).toContain(
      "'./client/components/overview/overview-messages.ts'",
    );
    expect(viteLibConfig).toContain(
      "'./client/components/overview/overview-messages.transcript-stub.ts'",
    );
  });

  it('resolves every key across all five shipped locales, preserves placeholders, and avoids simplified glyphs in zh-TW', () => {
    const varsA = {
      count: 3,
      name: 'Alpha',
      succeeded: 2,
      total: 3,
      failed: 1,
      details: 'Beta: 409',
      sending: 11,
      queued: 12,
      hidden: 15,
    };
    const varsB = {
      count: 7,
      name: 'Omega',
      succeeded: 5,
      total: 8,
      failed: 3,
      details: 'Gamma: 500',
      sending: 13,
      queued: 14,
      hidden: 16,
    };
    const paramNames = [
      'count',
      'name',
      'succeeded',
      'total',
      'failed',
      'details',
      'sending',
      'queued',
      'hidden',
    ] as const;

    let interpolatedKeyCount = 0;

    for (const key of OVERVIEW_KEYS) {
      const enA = getTranslator('en')(key, varsA);
      const enB = getTranslator('en')(key, varsB);
      expect(enA).not.toBe(key);

      const activeParams = paramNames.filter(
        (param) =>
          enA.includes(String(varsA[param])) &&
          enB.includes(String(varsB[param])) &&
          enA !== enB,
      );
      if (activeParams.length > 0) {
        interpolatedKeyCount += 1;
      }

      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translatedA = getTranslator(language)(key, varsA);
        const translatedB = getTranslator(language)(key, varsB);
        expect(translatedA, `${language}:${key}`).not.toBe(key);
        expect(translatedA, `${language}:${key}`).not.toBe(enA);
        for (const param of activeParams) {
          expect(translatedA, `${language}:${key}:${param}`).toContain(
            String(varsA[param]),
          );
          expect(translatedB, `${language}:${key}:${param}`).toContain(
            String(varsB[param]),
          );
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${translatedA}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }

    expect(interpolatedKeyCount).toBeGreaterThan(15);
  });
});
